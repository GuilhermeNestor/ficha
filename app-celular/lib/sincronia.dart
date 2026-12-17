import 'dart:convert';
import 'dart:math';

import 'banco.dart' show Json;
import 'hash_canonico.dart';

// Motor da sincronização com o servidor do Personal IA (contrato da Fase 3a).
//
// Puro Dart: o transporte HTTP e o repositório (SQLite) são injetados, então tudo aqui é testado com um
// servidor falso. Regras:
//  - só se marca como enviado o que veio em `confirmados`; `rejeitados` e `conflitos` ficam pendentes;
//  - reenviar é seguro (o servidor é idempotente por registro) e o envio é retomável: cai a rede no meio do
//    lote e o que não foi confirmado simplesmente vai de novo;
//  - ficha com a mesma revisão e conteúdo diferente NUNCA é sobrescrita: vira conflito e só o usuário decide;
//  - /historico/estado + hash canônico (igual ao do servidor) reconcilia restauração/reinstalação: reenvia só
//    o que diverge;
//  - config com `baseRevisao`: 409 = o servidor tem outra; o app adota a efetiva.
// Nunca chama IA.

class RespostaApi {
  const RespostaApi(this.status, this.corpo);
  final int status;
  final dynamic corpo;
  bool get ok => status >= 200 && status < 300;
}

class ErroRede implements Exception {
  ErroRede(this.mensagem, {this.semConexao = false});
  final String mensagem;
  final bool semConexao; // sem rota até o servidor (VPN/Wi-Fi), diferente de erro HTTP
  @override
  String toString() => mensagem;
}

class ErroAcesso extends ErroRede {
  ErroAcesso() : super('Acesso negado pelo servidor. Confira o token.');
}

abstract class Transporte {
  /// Devolve a resposta de QUALQUER status HTTP (o motor decide); lança [ErroRede] só se não houve resposta.
  Future<RespostaApi> chamar(String metodo, String caminho, Object? corpo);
}

abstract class RepositorioSync {
  Future<String?> ajuste(String chave);
  Future<void> definirAjuste(String chave, String? valor);

  /// {sessoes, versoes, sugestoes, resto, marcas} (Banco.prepararEnvioHistorico).
  Future<Json> prepararEnvio();
  Future<void> marcarEnviado(Map<String, String> marcas);
  Future<void> esquecerEnvios();

  /// Hash canônico de cada registro local, por tipo (sessoes|versoes|medidas|sugestoes) -> id -> hash completo.
  Future<Map<String, Map<String, String>>> hashesLocais();

  /// Apaga a marca de "enviado" destas chaves (`sessao:ID`, `versao:ID`, ...): irão no próximo envio.
  Future<void> invalidar(List<String> chaves);

  Future<void> guardarConflitos(List<Json> conflitos);
  Future<void> guardarRejeitados(List<Json> rejeitados);

  /// {"fichaId:desde": "usar_enviado"|"manter_servidor"} decididos pelo usuário e ainda não confirmados.
  Future<Map<String, String>> decisoesDeConflito();
  Future<void> conflitoResolvido(String id);

  /// Quantos registros de cada tipo o app já deu como enviados (confronto rápido com os marcadores do servidor).
  Future<Map<String, int>> enviadosPorTipo();

  Future<int?> ultimoTreinoMs();
  Future<int> totalSessoes();
}

class ResultadoSync {
  ResultadoSync({
    this.enviou = false, this.tudoConfirmado = true, this.rejeitados = 0, this.conflitos = 0,
    this.reenviarPorDivergencia = 0, this.servidorNovo = false,
  });
  bool enviou;
  bool tudoConfirmado;
  int rejeitados;
  int conflitos;
  int reenviarPorDivergencia;
  bool servidorNovo;
}

/// Consentimentos independentes (histórico, medidas, restrições, avaliação semanal).
const consentimentosChaves = ['historico', 'medidas', 'restricoes', 'avaliacaoSemanal'];

class Sincronizador {
  Sincronizador({required this.api, required this.repo, DateTime Function()? agora})
      : agora = agora ?? DateTime.now;

  final Transporte api;
  final RepositorioSync repo;
  final DateTime Function() agora;

  static const tamanhoLote = 50;
  static const reconciliarACada = Duration(hours: 12);

  // ---- consentimentos guardados nos ajustes do app ----
  Future<Map<String, bool>> consentimentos() async => {
        'historico': (await repo.ajuste('ia_consent_historico')) == '1',
        'medidas': (await repo.ajuste('ia_compartilhar_medidas')) == '1',
        'restricoes': (await repo.ajuste('ia_consent_restricoes')) == '1',
        'avaliacaoSemanal': (await repo.ajuste('ia_auto')) == '1',
      };

  Future<void> _adotarConsentimentos(Object? c) async {
    if (c is! Map) return;
    final local = await consentimentos();
    const chaves = {
      'historico': 'ia_consent_historico', 'medidas': 'ia_compartilhar_medidas',
      'restricoes': 'ia_consent_restricoes', 'avaliacaoSemanal': 'ia_auto',
    };
    for (final e in chaves.entries) {
      if (c[e.key] == false && local[e.key] == true) await repo.definirAjuste(e.value, '0');
    }
  }

  RespostaApi _exigir(RespostaApi r, {Set<int> aceitos = const {}}) {
    if (r.ok || aceitos.contains(r.status)) return r;
    if (r.status == 401 || r.status == 403) throw ErroAcesso();
    if (r.status == 429) throw ErroRede('Aguarde um pouco antes de pedir de novo.');
    throw ErroRede('O servidor recusou o pedido (${r.status}).');
  }

  // ---------------------------------------------------------------------------
  // Histórico
  // ---------------------------------------------------------------------------

  /// Envia o que mudou. Lança [ErroRede] se o servidor não puder ser consultado; nesse caso nada foi marcado
  /// como enviado além do que já tinha sido confirmado antes da falha.
  Future<ResultadoSync> sincronizarHistorico({bool forcar = false}) async {
    final res = ResultadoSync();
    if (await repo.ajuste('ia_consent_historico') == null) {
      throw ErroRede('Confirme as permissões em Personal → Ajustes.');
    }
    if ((await repo.ajuste('ia_config_pendente') == '1' || await repo.ajuste('ia_config_revisao') == null) && !await sincronizarConfig()) {
      throw ErroRede('Confira as permissões em Personal → Ajustes.');
    }
    final cons = await consentimentos();
    if (!cons['historico']!) {
      // Sem consentimento: nada de treino sai do aparelho. Só os consentimentos vão (para o servidor apagar).
      if ((await repo.ajuste('ia_revogacao_confirmada')) != '1') await sincronizarConfig(forcarEnvio: true);
      return res;
    }

    await _reconciliar(res, forcar: forcar);

    final plano = await repo.prepararEnvio();
    final sessoes = (plano['sessoes'] as List).cast<Json>();
    final versoes = (plano['versoes'] as List).cast<Json>();
    final sugestoes = (plano['sugestoes'] as List).cast<Json>();
    final resto = plano['resto'] as Json?;
    final marcas = (plano['marcas'] as Map).cast<String, String>();
    final decisoes = await repo.decisoesDeConflito();
    if (sessoes.isEmpty && versoes.isEmpty && sugestoes.isEmpty && resto == null && decisoes.isEmpty) {
      await _fechar();
      return res;
    }

    final n = max(max((sessoes.length / tamanhoLote).ceil(), (versoes.length / 100).ceil()),
        max((sugestoes.length / 100).ceil(), 1));
    List<Json> fatia(List<Json> l, int i, int tam) =>
        i * tam >= l.length ? <Json>[] : l.sublist(i * tam, min((i + 1) * tam, l.length));

    final declarado = {'sessoes': await repo.totalSessoes(), 'ultimoTreinoMs': await repo.ultimoTreinoMs()};
    final fila = <(List<Json>, List<Json>, List<Json>, bool)>[
      for (var i = 0; i < n; i++)
        (fatia(sessoes, i, tamanhoLote), fatia(versoes, i, 100), fatia(sugestoes, i, 100), i == n - 1),
    ];
    while (fila.isNotEmpty) {
      final (ss, vv, gg, ultimo) = fila.removeAt(0);
      final atuais = await consentimentos();
      if (cons.keys.any((k) => cons[k] != atuais[k])) throw ErroRede('Permissões alteradas. Sincronize de novo.');
      final corpo = <String, Object?>{
        'versao': 1,
        'sessoes': ss,
        'fichasVersoes': vv,
        'sugestoes': gg,

        if (decisoes.isNotEmpty && vv.isNotEmpty) 'resolverConflitos': decisoes,
        if (ultimo) 'declarado': declarado,
        if (ultimo && resto != null) ...resto,
      };
      final resposta = utf8.encode(jsonEncode(corpo)).length > 512 * 1024
          ? const RespostaApi(413, null) : await api.chamar('PUT', '/historico', corpo);
      if (resposta.status == 413) {
        final nItens = ss.length + vv.length + gg.length;
        if (ultimo && nItens > 0) {
          fila.insert(0, (<Json>[], <Json>[], <Json>[], true));
          fila.insert(0, (ss, vv, gg, false));
        } else if (nItens > 1) {
          final a = min(ss.length, nItens ~/ 2);
          final b = min(vv.length, nItens ~/ 2 - a);
          final d = nItens ~/ 2 - a - b;
          fila.insert(0, (ss.sublist(a), vv.sublist(b), gg.sublist(d), ultimo));
          fila.insert(0, (ss.take(a).toList(), vv.take(b).toList(), gg.take(d).toList(), false));
        } else {
          throw ErroRede('Registro ou conjunto de medidas maior que o limite. Envio pendente.');
        }
        continue;
      }
      final r = _exigir(resposta);
      final c = r.corpo is Map ? r.corpo as Map : const {};
      final conf = c['confirmados'] is Map ? c['confirmados'] as Map : const {};
      Set<String> set(String k) => {for (final x in (conf[k] as List? ?? const [])) '$x'};
      final cs = set('sessoes'), cv = set('versoes'), cg = set('sugestoes');
      final ok = <String, String>{};
      for (final x in ss) {
        final k = 'sessao:${x['id']}';
        if (cs.contains('${x['id']}')) {
          ok[k] = marcas[k]!;
        } else {
          res.tudoConfirmado = false;
        }
      }
      for (final x in vv) {
        final id = '${x['fichaId']}:${x['desde']}';
        final k = 'versao:$id';
        if (cv.contains(id)) {
          ok[k] = marcas[k]!;
          if (decisoes.containsKey(id)) await repo.conflitoResolvido(id);
        } else {
          res.tudoConfirmado = false;
        }
      }
      for (final x in gg) {
        final k = 'sugestao:${x['id']}';
        if (cg.contains('${x['id']}')) {
          ok[k] = marcas[k]!;
        } else {
          res.tudoConfirmado = false;
        }
      }
      if (ultimo && resto != null) {
        // "resto" só é confirmado se o servidor aceitou o histórico (consentimento) e não rejeitou planos/medidas.
        final rejR = c['rejeitados'] is Map ? c['rejeitados'] as Map : const {};
        final semRejeicao = ((rejR['planos'] as List?) ?? const []).isEmpty && ((rejR['medidas'] as List?) ?? const []).isEmpty;
        if (conf['resto'] == true && semRejeicao) {
          ok['resto'] = marcas['resto']!;
        } else {
          res.tudoConfirmado = false;
        }
      }
      await repo.marcarEnviado(ok);
      res.enviou = true;

      final rej = <Json>[];
      if (c['rejeitados'] is Map) {
        (c['rejeitados'] as Map).forEach((tipo, lista) {
          for (final x in (lista as List? ?? const [])) {
            if (x is Map) rej.add({'tipo': '$tipo', 'id': '${x['id']}', 'motivo': '${x['motivo']}'});
          }
        });
      }
      if (rej.isNotEmpty) {
        await repo.guardarRejeitados(rej);
        res.rejeitados += rej.length;
        res.tudoConfirmado = false;
      }
      final conflitos = [for (final x in (c['conflitos'] as List? ?? const [])) if (x is Map) Json.from(x)];
      if (conflitos.isNotEmpty) {
        await repo.guardarConflitos(conflitos);
        res.conflitos += conflitos.length;
        res.tudoConfirmado = false;
      }
      final prox = c['proximaAnalise'];
      if (prox is String) await repo.definirAjuste('ia_auto_proxima', prox);
      if (c['consentimentos'] is Map) await repo.definirAjuste('ia_servidor_consent_ok', '1');
    }
    if (res.tudoConfirmado) {
      await _fechar();
    } else {
      await repo.definirAjuste('ia_auto_pendente', '1');
    }
    return res;
  }

  Future<void> _fechar() async {
    final ult = await repo.ultimoTreinoMs();
    if (ult != null) {
      final d = DateTime.fromMillisecondsSinceEpoch(ult);
      await repo.definirAjuste('ia_auto_dados_ate',
          '${d.year.toString().padLeft(4, '0')}-${d.month.toString().padLeft(2, '0')}-${d.day.toString().padLeft(2, '0')}');
    }
    await repo.definirAjuste('ia_auto_ultimo_envio', '${agora().millisecondsSinceEpoch}');
    await repo.definirAjuste('ia_auto_pendente', '0');
  }

  // ---------------------------------------------------------------------------
  // Reconciliação (servidor novo/restaurado ou registros divergentes)
  // ---------------------------------------------------------------------------

  Future<void> _reconciliar(ResultadoSync res, {required bool forcar}) async {
    final est = _exigir(await api.chamar('GET', '/historico/estado', null)).corpo;
    if (est is! Map) return;
    final id = est['servidorId'];
    if (id is String && id != await repo.ajuste('ia_servidor_id')) {
      // Servidor novo, restaurado ou esvaziado: manda tudo de novo.
      await repo.esquecerEnvios();
      await repo.definirAjuste('ia_servidor_id', id);
      await repo.definirAjuste('ia_reconciliado_em', '${agora().millisecondsSinceEpoch}');
      res.servidorNovo = true;
      return;
    }
    // O servidor tem o mesmo número de registros que o app enviou? Senão (ou de tempos em tempos), compara um a um.
    final locais = await repo.hashesLocais();
    final ultima = int.tryParse(await repo.ajuste('ia_reconciliado_em') ?? '') ?? 0;
    final vencida = agora().millisecondsSinceEpoch - ultima > reconciliarACada.inMilliseconds;
    var diferente = forcar || vencida;
    final marc = est['marcadores'] is Map ? est['marcadores'] as Map : const {};
    final enviados = await repo.enviadosPorTipo();
    for (final tipo in ['sessoes', 'versoes', 'medidas', 'sugestoes']) {
      final m = marc[tipo];
      final n = m is Map && m['n'] is int ? m['n'] as int : 0;
      if (n != (enviados[tipo] ?? 0)) diferente = true;
    }
    if (!diferente) return;

    final ids = <String, List<dynamic>>{};
    var inicio = 0;
    while (true) {
      final caminho = '/historico/estado?detalhe=1${inicio == 0 ? '' : '&inicio=$inicio'}';
      final det = _exigir(await api.chamar('GET', caminho, null)).corpo;
      if (det is! Map || det['ids'] is! Map) throw ErroRede('Estado inválido.');
      (det['ids'] as Map).forEach((k, v) {
        (ids['$k'] ??= []).addAll(v as List);
      });
      final prox = det['proximo'];
      if (prox == null) break;
      if (prox is! int || prox <= inicio) throw ErroRede('Página de sincronização inválida.');
      inicio = prox;
    }
    final prefixo = {'sessoes': 'sessao', 'versoes': 'versao', 'medidas': 'medida', 'sugestoes': 'sugestao'};
    final inv = <String>[];
    for (final tipo in prefixo.keys) {
      final noServidor = {
        for (final x in (ids[tipo] ?? const [])) if (x is Map) '${x['id']}': '${x['hash']}',
      };
      final mantidos = {for (final x in ids[tipo] ?? const []) if (x is Map && x['mantido'] != null) '${x['id']}': x['mantido']};
      (locais[tipo] ?? const {}).forEach((idLocal, hashLocal) {
        final h = noServidor[idLocal];
        final falta = h == null;
        final difere = h != null && !hashLocal.startsWith(h) && mantidos[idLocal] != hashLocal;
        if (falta || difere) inv.add('${prefixo[tipo]}:$idLocal');
      });
    }
    if (inv.isNotEmpty) await repo.invalidar(inv);
    res.reenviarPorDivergencia = inv.length;
    await repo.definirAjuste('ia_reconciliado_em', '${agora().millisecondsSinceEpoch}');
  }

  // ---------------------------------------------------------------------------
  // Configuração versionada
  // ---------------------------------------------------------------------------

  /// Envia a config do app (revisão semanal + consentimentos). 409 -> adota a efetiva do servidor.
  /// Devolve true se o servidor ficou igual ao app.
  Future<bool> sincronizarConfig({bool forcarEnvio = false}) async {
    if (await repo.ajuste('ia_consent_historico') == null) return false;
    final pendente = (await repo.ajuste('ia_config_pendente')) == '1';
    if (!pendente && !forcarEnvio && (await repo.ajuste('ia_config_revisao')) != null) return true;
    final cons = await consentimentos();
    final base = int.tryParse(await repo.ajuste('ia_config_revisao') ?? '');
    final corpo = <String, Object?>{
      'revisaoAtiva': cons['avaliacaoSemanal'],
      'consentimentos': cons,
      'baseRevisao': base ?? 0,
    };
    final r = _exigir(await api.chamar('PUT', '/automatico/config', corpo), aceitos: {409});
    final c = r.corpo is Map ? r.corpo as Map : const {};
    if (c['revisao'] is int) await repo.definirAjuste('ia_config_revisao', '${c['revisao']}');
    if (r.status == 409) {
      // Outro aparelho/servidor decidiu antes: vale a configuração efetiva do servidor.
      await _adotarConsentimentos(c['consentimentos']);
      final precisaRevogar = c['consentimentos'] is Map &&
          cons.keys.any((k) => cons[k] == false && c['consentimentos'][k] == true);
      await repo.definirAjuste('ia_config_pendente', precisaRevogar ? '1' : '0');
      await repo.definirAjuste('ia_config_conflito', '1');
      return false;
    }
    await repo.definirAjuste('ia_config_pendente', '0');
    final url = await repo.ajuste('ia_url');
    if (url != null) await repo.definirAjuste('ia_revisao_servidor', url);
    await repo.definirAjuste('ia_revogacao_confirmada', cons['historico'] == false ? '1' : '0');
    await repo.definirAjuste('ia_config_conflito', null);
    if (c['proximaAnalise'] is String) await repo.definirAjuste('ia_auto_proxima', c['proximaAnalise'] as String);
    return true;
  }

  /// O usuário mexeu em consentimento/revisão: fica pendente até o servidor confirmar.
  Future<void> marcarConfigPendente() => repo.definirAjuste('ia_config_pendente', '1');

  // ---------------------------------------------------------------------------
  // Status
  // ---------------------------------------------------------------------------

  Future<StatusServidor> status() async {
    final r = _exigir(await api.chamar('GET', '/status', null));
    final s = StatusServidor.deJson(r.corpo);
    // Se o servidor tem uma configuração mais nova e o app não tem mudança pendente, adota.
    final c = r.corpo is Map && (r.corpo as Map)['config'] is Map ? (r.corpo as Map)['config'] as Map : null;
    final local = int.tryParse(await repo.ajuste('ia_config_revisao') ?? '') ?? -1;
    if (await repo.ajuste('ia_consent_historico') != null && c != null && c['revisao'] is int && (c['revisao'] as int) > local && (await repo.ajuste('ia_config_pendente')) != '1') {
      await _adotarConsentimentos(c['consentimentos']);
      await repo.definirAjuste('ia_config_revisao', '${c['revisao']}');
    }
    if (s.proximaAvaliacaoEm != null) await repo.definirAjuste('ia_auto_proxima', s.proximaAvaliacaoEm);
    return s;
  }
}

/// O que o indicador do app mostra a partir de GET /status.
class StatusServidor {
  StatusServidor({
    required this.hermes, this.hermesVerificadoEm, this.ultimoEnvioConfirmado, this.proximaAvaliacaoEm,
    this.pendencias = const [], this.servidorId, this.usoMesTokens,
  });

  final String hermes; // configurado | demo | indisponivel | verificado
  final int? hermesVerificadoEm;
  final int? ultimoEnvioConfirmado;
  final String? proximaAvaliacaoEm;
  final List<Json> pendencias;
  final String? servidorId;
  final int? usoMesTokens;

  bool temPendencia(String tipo) => pendencias.any((p) => p['tipo'] == tipo);

  factory StatusServidor.deJson(Object? j) {
    if (j is! Map) throw ErroRede('O servidor respondeu algo inesperado.');
    final h = j['hermes'] is Map ? j['hermes'] as Map : const {};
    final prox = j['proximaAvaliacao'];
    final uso = j['usoMes'];
    return StatusServidor(
      hermes: h['estado'] is String ? h['estado'] as String : 'indisponivel',
      hermesVerificadoEm: h['verificadoEm'] is int ? h['verificadoEm'] as int : null,
      ultimoEnvioConfirmado: j['ultimoEnvioConfirmado'] is int ? j['ultimoEnvioConfirmado'] as int : null,
      proximaAvaliacaoEm: prox is Map && prox['em'] is String ? prox['em'] as String : (j['proximaAnalise'] is String ? j['proximaAnalise'] as String : null),
      pendencias: [for (final p in (j['pendencias'] as List? ?? const [])) if (p is Map) Json.from(p)],
      servidorId: j['servidorId'] as String?,
      usoMesTokens: uso is Map && uso['tokens'] is int ? uso['tokens'] as int : null,
    );
  }
}

/// Hashes locais no formato do servidor, a partir dos mesmos Json que o Banco envia. Usado pelo repositório.
Map<String, Map<String, String>> hashesDosRegistros({
  required List<Json> sessoes, required List<Json> versoes, required List<Json> medidas, required List<Json> sugestoes,
}) =>
    {
      'sessoes': {for (final s in sessoes) '${s['id']}': hashSessaoEnviada(s)},
      'versoes': {for (final v in versoes) '${v['fichaId']}:${v['desde']}': hashVersaoFicha(v['ficha'])},
      'medidas': {for (final m in medidas) '${m['id']}': hashMedida(m)},
      'sugestoes': {for (final g in sugestoes) '${g['id']}': hashSugestao(g)},
    };
