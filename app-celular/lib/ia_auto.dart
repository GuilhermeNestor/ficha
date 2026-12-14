import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'banco.dart';
import 'ia_api.dart';
import 'ia_nucleo.dart';

// Personal IA automático.
//
// Fluxo: o app envia ao servidor o histórico por treino (sem nome,
// nascimento, saúde, fotos ou sensor), só o que mudou. Uma vez por semana
// o servidor calcula os números e analisa sozinho, guarda o resultado numa caixa
// de entrada e avisa por Telegram. O app busca a caixa ao abrir e mostra
// os cards Aceitar/Ignorar. A IA só sugere: a ficha só muda no seu toque.

class ServicoAutomatico {
  ServicoAutomatico._();

  static const _intervaloEnvio = Duration(minutes: 20);
  static const _intervaloCaixa = Duration(minutes: 10);
  static DateTime? _ultimoEnvio;
  static DateTime? _ultimaCaixa;
  static bool _ocupado = false;

  /// "https://api.exemplo.com/avaliar" -> "https://api.exemplo.com".
  static String? baseDaUrl(String url) {
    final u = url.trim();
    if (validarUrlIA(u) != null) return null;
    final uri = Uri.parse(u);
    var caminho = uri.path.replaceAll(RegExp(r'/+$'), '');
    if (caminho.endsWith('/avaliar')) {
      caminho = caminho.substring(0, caminho.length - '/avaliar'.length);
    }
    final porta = uri.hasPort ? ':${uri.port}' : '';
    return '${uri.scheme}://${uri.host}$porta$caminho';
  }

  /// Hermes configurado (provedor http com URL válida). Basta isso para
  /// enviar o histórico e conversar: o chat precisa dos treinos mesmo com a
  /// revisão semanal desligada.
  static Future<bool> conectado() async {
    final b = Banco.instancia;
    if ((await b.ajuste('ia_provedor')) != 'http') return false;
    final url = await b.ajuste('ia_url');
    return url != null && baseDaUrl(url) != null;
  }

  /// Revisão semanal automática ligada (escolha explícita do usuário).
  static Future<bool> ativo() async {
    if (!await conectado()) return false;
    return (await Banco.instancia.ajuste('ia_auto')) != '0';
  }

  /// Até que dia o servidor tem os treinos, ou null se tudo foi enviado.
  /// O chat usa para avisar que a resposta pode estar desatualizada.
  static Future<String?> dadosDesatualizadosAte() async {
    final b = Banco.instancia;
    if ((await b.ajuste('ia_auto_pendente')) != '1') return null;
    return await b.ajuste('ia_auto_dados_ate') ?? 'nenhum treino enviado';
  }

  /// Marca que há dados novos a enviar. Fica salvo no SQLite: se o app
  /// fechar ou faltar internet, o envio continua pendente na próxima abertura.
  static Future<void> marcarPendente() =>
      Banco.instancia.definirAjuste('ia_auto_pendente', '1');

  static const tamanhoLote = 50;

  /// Envia ao servidor só o que mudou desde o último envio (histórico por
  /// treino, versões da ficha, planos, medidas autorizadas e perfil sem dado
  /// pessoal). O servidor grava pelo ID, então reenviar não duplica, e um
  /// treino sincronizado com atraso cai na semana certa pela data dele.
  /// Nunca lança: o app não depende disso. Devolve true se enviou algo.
  static Future<bool> sincronizar({bool forcar = false}) async {
    try {
      if (!await conectado()) return false;
      final b = Banco.instancia;
      final pendente = (await b.ajuste('ia_auto_pendente')) == '1';
      final agora = DateTime.now();
      if (!forcar &&
          !pendente &&
          _ultimoEnvio != null &&
          agora.difference(_ultimoEnvio!) < _intervaloEnvio) {
        return false;
      }

      // 1) O servidor é o mesmo de antes? Servidor novo, restaurado ou
      //    esvaziado não tem o histórico: manda tudo de novo (histórico antigo
      //    incluído). Se o PC estiver desligado, isto falha e fica pendente.
      try {
        final est = await _chamar('GET', '/historico/estado', null);
        final id = est is Map ? est['servidorId'] : null;
        if (id is String && id != await b.ajuste('ia_servidor_id')) {
          await b.esquecerEnvios();
          await b.definirAjuste('ia_servidor_id', id);
        }
      } catch (_) {
        await b.definirAjuste('ia_auto_pendente', '1');
        return false;
      }

      final plano = await b.prepararEnvioHistorico();
      final sessoes = (plano['sessoes'] as List).cast<Json>();
      final versoes = (plano['versoes'] as List).cast<Json>();
      final sugestoes = (plano['sugestoes'] as List).cast<Json>();
      final resto = plano['resto'] as Json?;
      final marcas = (plano['marcas'] as Map).cast<String, String>();

      // Lotes pequenos: sessões, versões da ficha e sugestões repartidas;
      // o "resto" (fichas ativas, planos, medidas, perfil) vai no último.
      final n = max(max((sessoes.length / tamanhoLote).ceil(),
              (versoes.length / 100).ceil()),
          max((sugestoes.length / 100).ceil(), 1));
      List<Json> fatia(List<Json> l, int i, int tam) =>
          i * tam >= l.length ? <Json>[] : l.sublist(i * tam, min((i + 1) * tam, l.length));
      final temAlgo = sessoes.isNotEmpty || versoes.isNotEmpty || sugestoes.isNotEmpty || resto != null;
      if (!temAlgo) {
        _ultimoEnvio = agora;
        await _fecharEnvio(b);
        return false;
      }

      var enviouAlgo = false;
      var tudoConfirmado = true;
      try {
        for (var i = 0; i < n; i++) {
          final ultimo = i == n - 1;
          final ss = fatia(sessoes, i, tamanhoLote);
          final vv = fatia(versoes, i, 100);
          final gg = fatia(sugestoes, i, 100);
          final corpo = <String, Object?>{
            'versao': 1,
            'sessoes': ss,
            'fichasVersoes': vv,
            'sugestoes': gg,
            if (ultimo && resto != null) ...resto,
          };
          final r = await _chamar('PUT', '/historico', corpo);
          // Confirmação por registro: só marca como enviado o que o servidor
          // disse que gravou. O que faltar continua pendente.
          final c = r is Map && r['confirmados'] is Map ? r['confirmados'] as Map : const {};
          Set<String> conf(String k) => {for (final x in (c[k] as List? ?? const [])) '$x'};
          final cs = conf('sessoes'), cv = conf('versoes'), cg = conf('sugestoes');
          final ok = <String, String>{};
          for (final x in ss) {
            final k = 'sessao:${x['id']}';
            if (cs.contains('${x['id']}')) { ok[k] = marcas[k]!; } else { tudoConfirmado = false; }
          }
          for (final x in vv) {
            final id = '${x['fichaId']}:${x['desde']}';
            final k = 'versao:$id';
            if (cv.contains(id)) { ok[k] = marcas[k]!; } else { tudoConfirmado = false; }
          }
          for (final x in gg) {
            final k = 'sugestao:${x['id']}';
            if (cg.contains('${x['id']}')) { ok[k] = marcas[k]!; } else { tudoConfirmado = false; }
          }
          if (ultimo && resto != null) {
            if (c['resto'] == true) { ok['resto'] = marcas['resto']!; } else { tudoConfirmado = false; }
          }
          await b.marcarEnviado(ok);
          enviouAlgo = true;
          final prox = r is Map ? r['proximaAnalise'] : null;
          if (prox is String) await b.definirAjuste('ia_auto_proxima', prox);
        }
      } catch (_) {
        await b.definirAjuste('ia_auto_pendente', '1'); // continua de onde parou
        return enviouAlgo;
      }
      if (!tudoConfirmado) {
        await b.definirAjuste('ia_auto_pendente', '1');
        return enviouAlgo;
      }
      _ultimoEnvio = agora;
      if (enviouAlgo) {
        await b.definirAjuste('ia_auto_ultimo_envio', '${agora.millisecondsSinceEpoch}');
      }
      await _fecharEnvio(b);
      return enviouAlgo;
    } catch (_) {
      return false;
    }
  }

  static Future<void> _fecharEnvio(Banco b) async {
    final ult = await b.ultimoTreinoMs();
    if (ult != null) {
      final d = DateTime.fromMillisecondsSinceEpoch(ult);
      await b.definirAjuste('ia_auto_dados_ate',
          '${d.year.toString().padLeft(4, '0')}-${d.month.toString().padLeft(2, '0')}-${d.day.toString().padLeft(2, '0')}');
    }
    await b.definirAjuste('ia_auto_pendente', '0');
  }

  /// O que a Home mostra: próxima análise, até quando os dados foram
  /// sincronizados e a última avaliação semanal pronta.
  static Future<Json> statusHome() async {
    final b = Banco.instancia;
    final ligado = await ativo();
    final ultimoEnvio = int.tryParse(await b.ajuste('ia_auto_ultimo_envio') ?? '');
    Json? ultima;
    for (final a in await b.listarAvaliacoes()) {
      if (a['tipo'] == tipoSemanal && a['estado'] == 'concluida') {
        ultima = a;
        break;
      }
    }
    final visto = await b.ajuste('ia_auto_visto');
    return {
      'ligado': ligado,
      'envioPendente': (await b.ajuste('ia_auto_pendente')) == '1',
      'ultimoEnvio': ultimoEnvio,
      'dadosAte': await b.ajuste('ia_auto_dados_ate'),
      'proximaAnalise': await b.ajuste('ia_auto_proxima'),
      'avaliacaoId': ultima?['id'],
      'avaliacaoCriada': ultima?['criado'],
      'avaliacaoDadosAte': ultima == null
          ? null
          : (ultima['pedido'] as Map)['ultimoTreino'],
      'avaliacaoNova': ultima != null && ultima['id'] != visto,
    };
  }

  /// Registra que o usuário abriu a avaliação (some o selo "nova").
  static Future<void> marcarVista(String avaliacaoId) =>
      Banco.instancia.definirAjuste('ia_auto_visto', avaliacaoId);

  /// Busca análises prontas e cria as avaliações no banco. Devolve quantas
  /// são novas. Nunca lança.
  static Future<int> buscarCaixa({bool forcar = false}) async {
    try {
      if (!await conectado()) return 0;
      final agora = DateTime.now();
      if (!forcar &&
          _ultimaCaixa != null &&
          agora.difference(_ultimaCaixa!) < _intervaloCaixa) {
        return 0;
      }
      _ultimaCaixa = agora;
      final r = await _chamar('GET', '/caixa', null);
      final itens = (r is Map ? r['itens'] : null) as List? ?? const [];
      final lidos = <String>[];
      var novos = 0;
      for (final bruto in itens) {
        if (bruto is! Map) continue;
        final id = bruto['id'];
        if (id is! String) continue;
        try {
          if (await importarItem(Json.from(bruto))) novos++;
          lidos.add(id); // só marca lido o que entrou (ou já existia)
        } catch (_) {
          // Item inválido fica na caixa; não trava os demais.
        }
      }
      if (lidos.isNotEmpty) {
        try {
          await _chamar('POST', '/caixa/lido', {'ids': lidos});
        } catch (_) {
          // Sem problema: importar de novo é idempotente.
        }
      }
      return novos;
    } catch (_) {
      return 0;
    }
  }

  /// Transforma um item da caixa em avaliação concluída com sugestões.
  /// Valida a resposta contra o pedido (mesma barreira do botão). Importar
  /// duas vezes não duplica. Devolve true se criou agora.
  static Future<bool> importarItem(Json item) async {
    final b = Banco.instancia;
    final id = item['id'] as String;
    final existente = await b.obterAvaliacao(id);
    if (existente != null && existente['estado'] == 'concluida') return false;

    final pedido = Json.from(item['pedido'] as Map);
    if (pedido['avaliacaoId'] != id) {
      throw ErroIA('Item da caixa com id diferente do pedido.');
    }
    final valida = ValidacaoIA.validarResposta(item['resposta'], pedido);
    final tipo = pedido['tipo'] as String;
    final fichaId = (pedido['fichaEmAnalise'] as Map?)?['id'] as String?;
    return b.importarAvaliacaoConcluida(
      id: id,
      tipo: tipo,
      fichaId: fichaId,
      pedido: pedido,
      resposta: valida,
    );
  }

  /// Pede ao servidor uma análise agora (teste). O resultado chega pela caixa.
  static Future<void> analisarAgora() async {
    if (!await conectado()) throw ErroIA('Configure o Hermes (URL do servidor) primeiro.');
    await sincronizar(forcar: true);
    await _chamar('POST', '/automatico/rodar-agora', <String, Object?>{});
  }

  /// Estado para a tela de ajustes: próxima análise e último envio.
  static Future<Json> estado() async {
    final b = Banco.instancia;
    final ultimo = int.tryParse(await b.ajuste('ia_auto_ultimo_envio') ?? '');
    String? proxima;
    try {
      final r = await _chamar('GET', '/uso', null);
      proxima = r is Map ? r['proximaAnalise'] as String? : null;
    } catch (_) {}
    return {'ultimoEnvio': ultimo, 'proximaAnalise': proxima};
  }

  /// Mantém o servidor igual ao interruptor do celular: ligar/desligar a
  /// revisão semanal vale também para os próximos disparos de lá. Fica
  /// pendente (ajuste `ia_revisao_enviada` diferente do desejado) até o
  /// servidor confirmar; é tentado de novo a cada abertura do app.
  /// Roda mesmo com a revisão desligada. Nunca lança.
  static Future<bool> sincronizarConfig() async {
    try {
      final b = Banco.instancia;
      if ((await b.ajuste('ia_provedor')) != 'http') return false;
      final url = await b.ajuste('ia_url');
      if (url == null || baseDaUrl(url) == null) return false;
      final desejado = (await b.ajuste('ia_auto')) != '0';
      if ((await b.ajuste('ia_revisao_enviada')) == (desejado ? '1' : '0') &&
          (await b.ajuste('ia_revisao_servidor')) == url) {
        return true;
      }
      final r = await _chamar('PUT', '/automatico/config', {'revisaoAtiva': desejado});
      if (r is Map && r['revisaoAtiva'] == desejado) {
        await b.definirAjuste('ia_revisao_enviada', desejado ? '1' : '0');
        await b.definirAjuste('ia_revisao_servidor', url);
        return true;
      }
    } catch (_) {}
    return false;
  }

  /// Rotina chamada ao abrir/voltar ao app. Devolve quantas análises novas.
  static Future<int> ciclo() async {
    if (_ocupado) return 0;
    _ocupado = true;
    try {
      await sincronizarConfig();
      final novas = await buscarCaixa();
      await sincronizar();
      return novas;
    } finally {
      _ocupado = false;
    }
  }

  /// Chamada autenticada ao servidor do usuário (chat da aba Personal).
  static Future<dynamic> chamar(String metodo, String caminho, Object? corpo) =>
      _chamar(metodo, caminho, corpo);

  static Future<dynamic> _chamar(String metodo, String caminho, Object? corpo) async {
    final b = Banco.instancia;
    final url = await b.ajuste('ia_url') ?? '';
    final base = baseDaUrl(url);
    if (base == null) throw ErroIA('Configure a URL da API.');
    final token = await b.ajuste('ia_token');

    final cliente = HttpClient()..connectionTimeout = const Duration(seconds: 15);
    try {
      final req = await cliente.openUrl(metodo, Uri.parse('$base$caminho'));
      if (corpo != null) req.headers.contentType = ContentType.json;
      if (token != null && token.isNotEmpty) {
        req.headers.set('Authorization', 'Bearer $token');
      }
      if (corpo != null) req.write(jsonEncode(corpo));

      final resp = await req.close().timeout(const Duration(seconds: 30));
      final bytes = <int>[];
      await for (final parte in resp) {
        bytes.addAll(parte);
        if (bytes.length > 4 * 1024 * 1024) {
          throw ErroIA('Resposta grande demais do servidor.');
        }
      }
      if (resp.statusCode == 401 || resp.statusCode == 403) {
        throw ErroIA('Acesso negado pelo servidor. Confira o token.');
      }
      if (resp.statusCode == 429) {
        throw ErroIA('Aguarde um pouco antes de pedir de novo.');
      }
      if (resp.statusCode >= 300) {
        throw ErroIA('O servidor recusou o pedido (${resp.statusCode}).');
      }
      if (bytes.isEmpty) return null;
      return jsonDecode(utf8.decode(bytes));
    } on SocketException {
      throw ErroIA('Sem conexão com o servidor.');
    } on TimeoutException {
      throw ErroIA('O servidor demorou demais para responder.');
    } on HandshakeException {
      throw ErroIA('Falha de segurança na conexão (certificado).');
    } on FormatException {
      throw ErroIA('O servidor respondeu algo que não é JSON.');
    } finally {
      cliente.close(force: true);
    }
  }
}
