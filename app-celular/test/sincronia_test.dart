import 'package:ficha_treino/banco.dart' show Json;
import 'package:ficha_treino/hash_canonico.dart';
import 'package:ficha_treino/ia_chat.dart';
import 'package:ficha_treino/sincronia.dart';
import 'package:flutter_test/flutter_test.dart';

/// Repositório em memória (o motor não conhece o SQLite).
class RepoFalso implements RepositorioSync {
  final Map<String, String> aj = {};
  final List<Json> sessoes = [];
  final List<Json> versoes = []; // {fichaId, desde, ficha}
  final Map<String, String> enviados = {}; // chave -> marca
  final Map<String, Json> conflitos = {};
  final Map<String, String> decisoes = {};
  final List<Json> rejeitados = [];

  Json sessao(String id, {int inicio = 1000, int carga = 20}) => {
        'id': id, 'fichaId': 'fa', 'inicio': inicio, 'fim': inicio + 600, 'duracaoMs': 600,
        'cargas': [{'exercicioId': 'e1', 'ultimaCarga': carga}], 'seriesRealizadas': [],
      };

  @override
  Future<String?> ajuste(String c) async => aj[c];
  @override
  Future<void> definirAjuste(String c, String? v) async {
    if (v == null || v.isEmpty) {
      aj.remove(c);
    } else {
      aj[c] = v;
    }
  }

  @override
  Future<Json> prepararEnvio() async {
    final marcas = <String, String>{};
    final ss = <Json>[];
    for (final s in sessoes) {
      final k = 'sessao:${s['id']}';
      final h = hashSessaoEnviada(s);
      marcas[k] = h;
      if (enviados[k] != h) ss.add(s);
    }
    final vv = <Json>[];
    for (final v in versoes) {
      final k = 'versao:${v['fichaId']}:${v['desde']}';
      final h = hashVersaoFicha(v['ficha']);
      marcas[k] = h;
      if (enviados[k] != h) vv.add(v);
    }
    return {'sessoes': ss, 'versoes': vv, 'sugestoes': <Json>[], 'resto': null, 'marcas': marcas};
  }

  @override
  Future<void> marcarEnviado(Map<String, String> m) async => enviados.addAll(m);
  @override
  Future<void> esquecerEnvios() async => enviados.clear();
  @override
  Future<Map<String, Map<String, String>>> hashesLocais() async => {
        'sessoes': {for (final s in sessoes) '${s['id']}': hashSessaoEnviada(s)},
        'versoes': {for (final v in versoes) '${v['fichaId']}:${v['desde']}': hashVersaoFicha(v['ficha'])},
        'medidas': {},
        'sugestoes': {},
      };
  @override
  Future<void> invalidar(List<String> chaves) async => chaves.forEach(enviados.remove);
  @override
  Future<void> guardarConflitos(List<Json> c) async {
    for (final x in c) {
      conflitos['${x['id']}'] = x;
    }
  }

  @override
  Future<void> guardarRejeitados(List<Json> r) async => rejeitados.addAll(r);
  @override
  Future<Map<String, String>> decisoesDeConflito() async => Map.of(decisoes);
  @override
  Future<void> conflitoResolvido(String id) async {
    conflitos.remove(id);
    decisoes.remove(id);
  }

  @override
  Future<Map<String, int>> enviadosPorTipo() async => {
        'sessoes': enviados.keys.where((k) => k.startsWith('sessao:')).length,
        'versoes': enviados.keys.where((k) => k.startsWith('versao:')).length,
        'sugestoes': 0,
        'medidas': 0,
      };
  @override
  Future<int?> ultimoTreinoMs() async => sessoes.isEmpty ? null : sessoes.map((s) => s['inicio'] as int).reduce((a, b) => a > b ? a : b);
  @override
  Future<int> totalSessoes() async => sessoes.length;
}

/// Servidor falso que segue o contrato da Fase 3a.
class ServidorFalso implements Transporte {
  String servidorId = 'srv-1';
  final Map<String, String> sessoes = {}; // id -> hash completo
  final Map<String, String> versoes = {};
  int? limiteConfirmar; // confirma só as N primeiras sessões de cada PUT
  int? falharNoPut; // número (1-based) do PUT que cai sem resposta
  int puts = 0;
  final List<Json> corpos = [];
  final List<String> chamadas = [];
  int configRevisao = 0;
  bool configAtiva = true;
  Json consentimentos = {'historico': true, 'medidas': true, 'restricoes': false, 'avaliacaoSemanal': true};
  final List<Json> chat = [];

  @override
  Future<RespostaApi> chamar(String metodo, String caminho, Object? corpo) async {
    chamadas.add('$metodo $caminho');
    final uri = Uri.parse(caminho);
    switch ('$metodo ${uri.path}') {
      case 'GET /historico/estado':
        final det = uri.queryParameters['detalhe'] == '1';
        return RespostaApi(200, {
          'servidorId': servidorId,
          'marcadores': {
            'sessoes': {'n': sessoes.length}, 'versoes': {'n': versoes.length},
            'medidas': {'n': 0}, 'sugestoes': {'n': 0},
          },
          if (det)
            'ids': {
              'sessoes': [for (final e in sessoes.entries) {'id': e.key, 'hash16': e.value.substring(0, 16), 'hash': e.value.substring(0, 16)}],
              'versoes': [for (final e in versoes.entries) {'id': e.key, 'hash16': e.value.substring(0, 16), 'hash': e.value.substring(0, 16)}],
              'medidas': [], 'sugestoes': [],
            },
        });
      case 'PUT /historico':
        puts++;
        if (falharNoPut == puts) throw ErroRede('caiu', semConexao: true);
        final c = (corpo as Map).cast<String, dynamic>();
        corpos.add(Json.from(c));
        final confS = <String>[], confV = <String>[];
        final conflitos = <Json>[];
        final resolver = (c['resolverConflitos'] as Map?)?.cast<String, dynamic>() ?? const {};
        var n = 0;
        for (final s in (c['sessoes'] as List).cast<Map>()) {
          if (limiteConfirmar != null && n >= limiteConfirmar!) break;
          sessoes['${s['id']}'] = hashSessaoEnviada(Json.from(s));
          confS.add('${s['id']}');
          n++;
        }
        for (final v in (c['fichasVersoes'] as List).cast<Map>()) {
          final id = '${v['fichaId']}:${v['desde']}';
          final h = hashVersaoFicha(v['ficha']);
          final ex = versoes[id];
          if (ex != null && ex != h) {
            final dec = resolver[id];
            if (dec == null) {
              conflitos.add({
                'tipo': 'versao', 'id': id, 'hashServidor': ex, 'hashEnviado': h,
                'decisoes': ['usar_enviado', 'manter_servidor'],
              });
              continue;
            }
            if (dec == 'usar_enviado') versoes[id] = h;
          } else {
            versoes[id] = h;
          }
          confV.add(id);
        }
        return RespostaApi(200, {
          'confirmados': {'sessoes': confS, 'versoes': confV, 'sugestoes': [], 'resto': false},
          'rejeitados': {'sessoes': [], 'versoes': [], 'sugestoes': [], 'planos': [], 'medidas': []},
          'conflitos': conflitos,
          'servidorId': servidorId,
        });
      case 'PUT /automatico/config':
        final c = (corpo as Map).cast<String, dynamic>();
        final base = c['baseRevisao'] as int?;
        if (base != null && base != configRevisao) {
          return RespostaApi(409, {
            'conflito': true, 'revisao': configRevisao, 'revisaoAtiva': configAtiva, 'consentimentos': consentimentos,
          });
        }
        configRevisao++;
        configAtiva = c['revisaoAtiva'] as bool;
        consentimentos = Json.from(c['consentimentos'] as Map);
        return RespostaApi(200, {'revisao': configRevisao, 'revisaoAtiva': configAtiva, 'consentimentos': consentimentos});
      case 'GET /status':
        return RespostaApi(200, {
          'ok': true, 'servidorId': servidorId, 'hermes': {'estado': 'configurado'},
          'proximaAvaliacao': {'em': '2026-12-20T09:00:00Z'},
          'ultimoEnvioConfirmado': 1700000000000, 'pendencias': [],
        });
      case 'GET /chat':
        final q = uri.queryParameters;
        if (q.containsKey('id')) {
          final m = chat.where((x) => x['id'] == q['id']).toList();
          return m.isEmpty ? const RespostaApi(404, {}) : RespostaApi(200, {'mensagens': m, 'pendente': m.first['estado'] == 'processando'});
        }
        final lim = int.parse(q['limite'] ?? '50');
        List<Json> sel;
        if (q.containsKey('antes')) {
          sel = chat.where((x) => (x['seq'] as int) < int.parse(q['antes']!)).toList();
          sel = sel.sublist(sel.length > lim ? sel.length - lim : 0);
        } else if (q.containsKey('apos')) {
          sel = chat.where((x) => (x['seq'] as int) > int.parse(q['apos']!)).take(lim).toList();
        } else {
          sel = chat.sublist(chat.length > lim ? chat.length - lim : 0);
        }
        final menor = sel.isEmpty ? 0 : sel.first['seq'] as int;
        return RespostaApi(200, {
          'mensagens': sel, 'maisAntigas': chat.any((x) => (x['seq'] as int) < menor), 'maisNovas': false,
          'pendentes': [for (final x in chat) if (x['estado'] == 'processando') x['id']], 'agente': 'hermes',
        });
      case 'POST /chat':
        final c = (corpo as Map);
        final id = '${c['id']}_r';
        chat.add({'seq': chat.length + 1, 'id': c['id'], 'papel': 'usuario', 'texto': c['mensagem'], 'estado': 'pronta', 'criadoEm': 1});
        chat.add({'seq': chat.length + 1, 'id': id, 'papel': 'assistente', 'texto': '', 'estado': 'processando', 'criadoEm': 1});
        return RespostaApi(202, {'id': id});
    }
    return const RespostaApi(404, {});
  }
}

void main() {
  late RepoFalso repo;
  late ServidorFalso srv;
  late Sincronizador sync;
  var agora = DateTime(2026, 12, 1, 12);

  setUp(() {
    repo = RepoFalso();
    repo.aj.addAll({'ia_consent_historico':'1', 'ia_compartilhar_medidas':'1', 'ia_auto':'1'});
    srv = ServidorFalso();
    agora = DateTime(2026, 12, 1, 12);
    sync = Sincronizador(api: srv, repo: repo, agora: () => agora);
  });

  group('histórico', () {
    test('instalação sem decisão não envia nem apaga o histórico remoto', () async {
      repo.aj.clear();
      await expectLater(sync.sincronizarHistorico(), throwsA(isA<ErroRede>()));
      expect(srv.puts, 0);
      expect(srv.configRevisao, 0);
    });

    test('envio completo: confirma tudo e fecha o pendente', () async {
      repo.sessoes.addAll([repo.sessao('a'), repo.sessao('b', inicio: 2000)]);
      repo.aj['ia_auto_pendente'] = '1';
      final r = await sync.sincronizarHistorico();
      expect(r.tudoConfirmado, isTrue);
      expect(srv.sessoes.keys, containsAll(['a', 'b']));
      expect(repo.enviados.keys, containsAll(['sessao:a', 'sessao:b']));
      expect(repo.aj['ia_auto_pendente'], '0');
      expect(repo.aj['ia_auto_ultimo_envio'], '${agora.millisecondsSinceEpoch}');
      final c = srv.corpos.last;
      expect(c['declarado'], {'sessoes': 2, 'ultimoTreinoMs': 2000});
      expect(c.containsKey('consentimentos'), isFalse);
    });

    test('confirmação parcial: só o confirmado é marcado, o resto fica pendente e vai depois', () async {
      repo.sessoes.addAll([repo.sessao('a'), repo.sessao('b', inicio: 2000), repo.sessao('c', inicio: 3000)]);
      srv.limiteConfirmar = 1;
      final r = await sync.sincronizarHistorico();
      expect(r.tudoConfirmado, isFalse);
      expect(repo.enviados.keys.where((k) => k.startsWith('sessao:')), ['sessao:a']);
      expect(repo.aj['ia_auto_pendente'], '1');
      expect(repo.aj['ia_auto_ultimo_envio'], isNull, reason: 'só marca último envio quando tudo confirmou');
      srv.limiteConfirmar = null;
      final r2 = await sync.sincronizarHistorico();
      expect(r2.tudoConfirmado, isTrue);
      expect(srv.sessoes.keys.toSet(), {'a', 'b', 'c'});
      // o segundo envio não repete o que já estava confirmado
      expect((srv.corpos.last['sessoes'] as List).map((s) => (s as Map)['id']), ['b', 'c']);
    });

    test('envio interrompido no meio: lote 1 confirmado fica marcado, lote 2 é refeito', () async {
      repo.sessoes.addAll([for (var i = 0; i < 70; i++) repo.sessao('s$i', inicio: 1000 + i)]);
      srv.falharNoPut = 2;
      await expectLater(sync.sincronizarHistorico(), throwsA(isA<ErroRede>()));
      expect(repo.enviados.keys.where((k) => k.startsWith('sessao:')).length, Sincronizador.tamanhoLote);
      expect(srv.sessoes.length, Sincronizador.tamanhoLote);
      final r = await sync.sincronizarHistorico();
      expect(r.tudoConfirmado, isTrue);
      expect(srv.sessoes.length, 70);
      expect((srv.corpos.last['sessoes'] as List).length, 70 - Sincronizador.tamanhoLote);
    });

    test('servidor novo (id diferente): esquece os envios e manda tudo', () async {
      repo.sessoes.add(repo.sessao('a'));
      await sync.sincronizarHistorico();
      srv.sessoes.clear();
      srv.servidorId = 'srv-2';
      final r = await sync.sincronizarHistorico();
      expect(r.servidorNovo, isTrue);
      expect(srv.sessoes.keys, ['a']);
    });

    test('registro apagado/alterado no servidor é reenviado; o que bate não é', () async {
      repo.sessoes.addAll([repo.sessao('a'), repo.sessao('b', inicio: 2000)]);
      await sync.sincronizarHistorico();
      srv.sessoes['a'] = 'f' * 64; // divergiu no servidor
      srv.sessoes.remove('b'); // sumiu
      repo.sessoes.add(repo.sessao('c', inicio: 3000));
      final r = await sync.sincronizarHistorico(forcar: true);
      expect(r.reenviarPorDivergencia, 3, reason: 'a divergiu, b sumiu, c nunca foi enviado');
      expect((srv.corpos.last['sessoes'] as List).map((s) => (s as Map)['id']).toSet(), {'a', 'b', 'c'});
      expect(srv.sessoes.keys.toSet(), {'a', 'b', 'c'});
      expect(srv.sessoes['a'], hashSessaoEnviada(repo.sessoes[0]));
    });

    test('divergência: reenvia só o registro que diverge', () async {
      repo.sessoes.addAll([repo.sessao('a'), repo.sessao('b', inicio: 2000), repo.sessao('c', inicio: 3000)]);
      await sync.sincronizarHistorico();
      srv.sessoes['b'] = '0' * 64;
      final r = await sync.sincronizarHistorico(forcar: true);
      expect(r.reenviarPorDivergencia, 1);
      expect((srv.corpos.last['sessoes'] as List).map((s) => (s as Map)['id']), ['b']);
    });

    test('sem consentimento de histórico: nenhum treino sai do aparelho', () async {
      repo.sessoes.add(repo.sessao('a'));
      repo.aj['ia_consent_historico'] = '0';
      await sync.sincronizarHistorico();
      expect(srv.puts, 0);
      expect(srv.sessoes, isEmpty);
      expect(srv.consentimentos['historico'], isFalse, reason: 'o servidor é avisado para apagar');
    });
  });

  group('conflito de ficha', () {
    Json ficha(int series) => {'id': 'fa', 'nome': 'A', 'exercicios': [{'id': 'e1', 'series': series}]};

    test('mesma revisão com conteúdo diferente: não sobrescreve e fica para o usuário decidir', () async {
      srv.versoes['fa:100'] = hashVersaoFicha(ficha(3));
      repo.versoes.add({'fichaId': 'fa', 'desde': 100, 'ficha': ficha(4)});
      final r = await sync.sincronizarHistorico();
      expect(r.conflitos, 1);
      expect(r.tudoConfirmado, isFalse);
      expect(srv.versoes['fa:100'], hashVersaoFicha(ficha(3)), reason: 'servidor intacto');
      expect(repo.conflitos.keys, ['fa:100']);
      expect(repo.enviados.containsKey('versao:fa:100'), isFalse);
      expect(repo.aj['ia_auto_pendente'], '1');
    });

    test('usuário escolhe "usar_enviado": vai resolverConflitos e o conflito fecha', () async {
      srv.versoes['fa:100'] = hashVersaoFicha(ficha(3));
      repo.versoes.add({'fichaId': 'fa', 'desde': 100, 'ficha': ficha(4)});
      await sync.sincronizarHistorico();
      repo.decisoes['fa:100'] = 'usar_enviado';
      final r = await sync.sincronizarHistorico();
      expect(srv.corpos.last['resolverConflitos'], {'fa:100': 'usar_enviado'});
      expect(srv.versoes['fa:100'], hashVersaoFicha(ficha(4)));
      expect(repo.conflitos, isEmpty);
      expect(r.tudoConfirmado, isTrue);
    });

    test('usuário escolhe "manter_servidor": servidor fica como estava, conflito fecha', () async {
      srv.versoes['fa:100'] = hashVersaoFicha(ficha(3));
      repo.versoes.add({'fichaId': 'fa', 'desde': 100, 'ficha': ficha(4)});
      await sync.sincronizarHistorico();
      repo.decisoes['fa:100'] = 'manter_servidor';
      await sync.sincronizarHistorico();
      expect(srv.versoes['fa:100'], hashVersaoFicha(ficha(3)));
      expect(repo.conflitos, isEmpty);
    });
  });

  group('config', () {
    test('primeiro envio guarda a revisão; mudança manda baseRevisao', () async {
      repo.aj['ia_config_pendente'] = '1';
      expect(await sync.sincronizarConfig(), isTrue);
      expect(repo.aj['ia_config_revisao'], '1');
      repo.aj['ia_auto'] = '0';
      await sync.marcarConfigPendente();
      expect(await sync.sincronizarConfig(), isTrue);
      expect(srv.configRevisao, 2);
      expect(srv.configAtiva, isFalse);
    });

    test('409: adota a configuração efetiva do servidor e não perde nada em silêncio', () async {
      repo.aj['ia_config_pendente'] = '1';
      await sync.sincronizarConfig();
      // outro aparelho mudou o servidor
      srv.configRevisao = 5;
      srv.configAtiva = false;
      srv.consentimentos = {'historico': true, 'medidas': false, 'restricoes': true, 'avaliacaoSemanal': false};
      repo.aj['ia_auto'] = '1';
      await sync.marcarConfigPendente();
      expect(await sync.sincronizarConfig(), isFalse);
      expect(repo.aj['ia_config_revisao'], '5');
      expect(repo.aj['ia_auto'], '0');
      expect(repo.aj['ia_compartilhar_medidas'], '0');
      expect(repo.aj['ia_consent_restricoes'], '0');
      expect(repo.aj['ia_config_conflito'], '1');
      expect(repo.aj['ia_config_pendente'], '1');
    });
  });

  test('GET /status não envia nada e devolve o estado do Hermes e da próxima avaliação', () async {
    final s = await sync.status();
    expect(s.hermes, 'configurado');
    expect(s.proximaAvaliacaoEm, '2026-12-20T09:00:00Z');
    expect(s.ultimoEnvioConfirmado, 1700000000000);
    expect(srv.chamadas, ['GET /status']);
  });

  test('401 vira ErroAcesso e 5xx vira ErroRede com mensagem', () async {
    final t = _Fixo(const RespostaApi(401, {}));
    await expectLater(Sincronizador(api: t, repo: repo).status(), throwsA(isA<ErroAcesso>()));
    final t2 = _Fixo(const RespostaApi(500, {}));
    await expectLater(Sincronizador(api: t2, repo: repo).status(), throwsA(isA<ErroRede>()));
  });

  group('chat', () {
    test('abre nas recentes, carrega antigas com "antes", sem duplicar', () async {
      for (var i = 1; i <= 120; i++) {
        srv.chat.add({'seq': i, 'id': 'm$i', 'papel': 'usuario', 'texto': 't$i', 'estado': 'pronta', 'criadoEm': i});
      }
      final c = ClienteChat(srv);
      final p1 = await c.recentes();
      expect(p1.mensagens.length, 50);
      expect(p1.mensagens.last['seq'], 120);
      expect(p1.maisAntigas, isTrue);
      final p2 = await c.antigas(p1.mensagens.first['seq'] as int);
      expect(p2.mensagens.last['seq'], 70);
      expect(p2.mensagens.first['seq'], 21);
      final p3 = await c.antigas(21);
      expect(p3.maisAntigas, isFalse);
      expect(p3.mensagens.length, 20);
      expect(srv.chamadas, contains('GET /chat?antes=71&limite=50'));
    });

    test('acompanha a resposta por id até pronta; 404 vira desconhecida', () async {
      final c = ClienteChat(srv);
      final id = await c.enviar('msg_1', 'olá');
      expect(id, 'msg_1_r');
      expect((await c.resposta(id))!['estado'], 'processando');
      srv.chat.last['estado'] = 'pronta';
      srv.chat.last['texto'] = 'resposta';
      expect((await c.resposta(id))!['texto'], 'resposta');
      expect(await c.resposta('nao_existe'), isNull);
    });

    test('texto puro, sem controle e no máximo 8000 caracteres', () {
      expect(ClienteChat.limpar('a\u0000b\u0007c\nd'), 'abc\nd');
      expect(ClienteChat.limpar('x' * 9000).length, 8000);
      expect(ClienteChat.limpar('<b>oi</b> [x](http://a.com)'), '<b>oi</b> [x](http://a.com)', reason: 'sem interpretar HTML/markdown');
    });

    test('envio recusado: 429, 422 e acesso negado viram erro legível', () async {
      await expectLater(ClienteChat(_Fixo(const RespostaApi(429, {}))).enviar('i', 'oi'), throwsA(isA<ErroRede>()));
      await expectLater(ClienteChat(_Fixo(const RespostaApi(422, {}))).enviar('i', 'oi'), throwsA(isA<ErroRede>()));
      await expectLater(ClienteChat(_Fixo(const RespostaApi(401, {}))).enviar('i', 'oi'), throwsA(isA<ErroAcesso>()));
    });
  });
}

class _Fixo implements Transporte {
  _Fixo(this.r);
  final RespostaApi r;
  @override
  Future<RespostaApi> chamar(String m, String c, Object? b) async => r;
}
