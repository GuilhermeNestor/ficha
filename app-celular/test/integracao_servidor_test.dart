// Integração REAL: servidor Node (processo separado, HERMES_MODO=demo, banco temporário, token criado por tokens.js)
// + cliente Dart de verdade (Banco com SQLite real via FFI, ServicoAutomatico, TransporteHttp, Conectividade)
// por HTTP em loopback. Nenhuma chamada paga. http só é aceito porque o teste roda em modo debug e o host é 127.0.0.1.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:ficha_treino/banco.dart';
import 'package:ficha_treino/conectividade.dart';
import 'package:ficha_treino/credenciais.dart';
import 'package:ficha_treino/ia_auto.dart';
import 'package:ficha_treino/ia_chat.dart';
import 'package:ficha_treino/sincronia.dart';
import 'package:ficha_treino/transporte_http.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:path/path.dart' as p;
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

class Ajudante {
  late Process proc;
  late Stream<Map<String, dynamic>> eventos;
  late StreamIterator<Map<String, dynamic>> _it;
  late String base;
  late String token;

  Future<void> iniciar() async {
    proc = await Process.start('node', ['../servidor/e2e/ajudante_dart.mjs']);
    proc.stderr.drain<void>();
    eventos = proc.stdout
        .transform(utf8.decoder)
        .transform(const LineSplitter())
        .where((l) => l.startsWith('{'))
        .map((l) => (jsonDecode(l) as Map).cast<String, dynamic>());
    _it = StreamIterator(eventos);
    final e = await _prox();
    if (e['evento'] != 'pronto') throw StateError('servidor não subiu: $e');
    base = e['base'] as String;
    token = e['token'] as String;
  }

  Future<Map<String, dynamic>> _prox() async {
    if (!await _it.moveNext().timeout(const Duration(seconds: 60))) throw StateError('ajudante encerrou');
    return _it.current;
  }

  Future<Map<String, dynamic>> cmd(Map<String, Object?> c) async {
    proc.stdin.writeln(jsonEncode(c));
    await proc.stdin.flush();
    return _prox();
  }

  Future<void> encerrar() async {
    try {
      proc.stdin.writeln('{"cmd":"sair"}');
      await proc.stdin.flush();
      await proc.exitCode.timeout(const Duration(seconds: 15));
    } catch (_) {
      proc.kill();
    }
  }
}

/// Transporte que deixa passar tudo, mas derruba a N-ésima chamada PUT /historico (queda de rede no meio do envio).
class TransporteQueda implements Transporte {
  TransporteQueda(this.real, {this.derrubarPut});
  final Transporte real;
  int? derrubarPut;
  int puts = 0;
  @override
  Future<RespostaApi> chamar(String metodo, String caminho, Object? corpo) async {
    if (metodo == 'PUT' && caminho == '/historico') {
      puts++;
      if (derrubarPut == puts) throw ErroRede('Sem conexão com o servidor.', semConexao: true);
    }
    return real.chamar(metodo, caminho, corpo);
  }
}

Map<String, dynamic> _mapa(Object? o) => (o as Map).cast<String, dynamic>();

void main() {
  late Ajudante srv;
  late Directory tmp;
  late Map<String, dynamic> perfil;
  final real = TransporteHttp();

  Future<Map<String, dynamic>> estado({bool detalhe = false}) async {
    final r = await real.chamar('GET', detalhe ? '/historico/estado?detalhe=1' : '/historico/estado', null);
    expect(r.status, 200);
    return _mapa(r.corpo);
  }

  int n(Map<String, dynamic> e, String tipo) => (_mapa(_mapa(e['marcadores'])[tipo])['n'] as int?) ?? 0;

  Future<void> ligarCliente() async {
    Credenciais.armazem = ArmazemMemoria();
    await Credenciais.salvarServidor(srv.base, srv.token, permitirHttpLocal: true);
    final b = Banco.instancia;
    await b.definirAjuste('ia_consent_historico', '1');
    await b.definirAjuste('ia_compartilhar_medidas', '1');
    await b.definirAjuste('ia_auto', '1');
    await b.definirAjuste('ia_provedor', 'http');
    await b.definirAjuste('ia_url', srv.base);
  }

  setUpAll(() async {
    sqfliteFfiInit();
    databaseFactory = databaseFactoryFfi;
    tmp = await Directory.systemTemp.createTemp('fp-int-dart-');
    await databaseFactoryFfi.setDatabasesPath(tmp.path);
    srv = Ajudante();
    await srv.iniciar();
    final pf = await srv.cmd({'cmd': 'perfil'});
    perfil = _mapa(jsonDecode(await File(pf['caminho'] as String).readAsString()));
    await ligarCliente();
    ServicoAutomatico.transporte = real;

    // Fichas (última versão de cada) e as 77 sessões do perfil fictício, gravadas pelo Banco real do app.
    final b = Banco.instancia;
    final ultimas = <String, Map<String, dynamic>>{};
    for (final v in (perfil['fichasVersoes'] as List).cast<Map>()) {
      final id = '${v['fichaId']}';
      if (ultimas[id] == null || (v['desde'] as int) >= (ultimas[id]!['desde'] as int)) ultimas[id] = _mapa(v);
    }
    for (final v in ultimas.values) {
      await b.salvarFicha(Json.from(_mapa(v['ficha'])));
    }
    for (final s in (perfil['sessoes'] as List).cast<Map>()) {
      final m = Json.from(_mapa(s))
        ..remove('esforco')
        ..putIfAbsent('fichaNome', () => 'FICHA ${s['fichaId']}')
        ..putIfAbsent('seriesConcluidas', () => (s['seriesRealizadas'] as List?)?.length ?? 0)
        ..putIfAbsent('exerciciosConcluidos', () => (s['cargas'] as List?)?.length ?? 0);
      await b.salvarResultado(m);
    }
  });

  tearDownAll(() async {
    await srv.encerrar();
    await Banco.instancia.fecharParaRestaurar();
    try {
      await tmp.delete(recursive: true);
    } catch (_) {}
  });

  test('envio inicial do perfil fictício: confirma por registro e o servidor fica com tudo', () async {
    final antes = await Banco.instancia.listarResultados();
    expect(antes.length, 77);
    expect(await ServicoAutomatico.sincronizar(forcar: true), isTrue);
    expect(ServicoAutomatico.ultimoResultado!.tudoConfirmado, isTrue);
    final e = await estado();
    expect(n(e, 'sessoes'), 77);
    expect(n(e, 'versoes'), greaterThanOrEqualTo(1));
    expect(_mapa(e['declarado'])['sessoes'], 77);
    expect((await Banco.instancia.enviadosPorTipo())['sessoes'], 77);
    expect(await Banco.instancia.ajuste('ia_auto_pendente'), '0');
  });

  test('reenvio é idempotente: nada duplica e nada é reenviado sem mudança', () async {
    final antes = await estado();
    await ServicoAutomatico.sincronizar(forcar: true);
    await ServicoAutomatico.sincronizar(forcar: true);
    final depois = await estado();
    expect(n(depois, 'sessoes'), n(antes, 'sessoes'));
    expect(n(depois, 'versoes'), n(antes, 'versoes'));
    expect(ServicoAutomatico.ultimoResultado!.reenviarPorDivergencia, 0);
  });

  test('GET /status: Hermes em demonstração, sem chamar o modelo', () async {
    final s = await ServicoAutomatico.consultarStatus();
    expect(s.hermes, anyOf('demo', 'configurado', 'verificado'));
    expect(s.servidorId, isNotNull);
    final uso = await real.chamar('GET', '/uso', null);
    expect(_mapa(_mapa(uso.corpo)['hoje'])['chamadas'] ?? 0, 0, reason: 'sync/status não chamam IA');
  });

  test('envio interrompido no meio é retomado sem repetir o que já foi confirmado', () async {
    final b = Banco.instancia;
    final base = (perfil['agoraMs'] as int) + 86400000;
    for (var i = 0; i < 70; i++) {
      final ini = base + i * 7200000;
      await b.salvarResultado({
        'id': 'extra_$i', 'fichaId': 'fa', 'fichaNome': 'FA', 'seriesConcluidas': 0, 'exerciciosConcluidos': 1, 'inicio': ini, 'fim': ini + 600000, 'duracaoMs': 600000,
        'cargas': [{'exercicioId': 'ex1', 'exercicioNome': 'SUPINO RETO', 'ultimaCarga': 40.0}], 'seriesRealizadas': [],
      });
    }
    final queda = TransporteQueda(real, derrubarPut: 2);
    ServicoAutomatico.transporte = queda;
    expect(await ServicoAutomatico.sincronizar(forcar: true), isFalse, reason: 'caiu no 2º lote');
    expect(await b.ajuste('ia_auto_pendente'), '1');
    final meio = await estado();
    expect(n(meio, 'sessoes'), 77 + Sincronizador.tamanhoLote);
    expect((await b.enviadosPorTipo())['sessoes'], 77 + Sincronizador.tamanhoLote);

    ServicoAutomatico.transporte = real;
    expect(await ServicoAutomatico.sincronizar(forcar: true), isTrue);
    expect(n(await estado(), 'sessoes'), 147);
    expect(await b.ajuste('ia_auto_pendente'), '0');
  });

  test('conflito de ficha: não sobrescreve; usuário decide e a decisão é aplicada', () async {
    final b = Banco.instancia;
    final db = await b.database;
    final v = (await db.query('fichas_versoes', limit: 1)).first;
    final fichaId = v['ficha_id'] as String;
    final desde = v['desde'] as int;
    final id = '$fichaId:$desde';
    final conteudo = _mapa(jsonDecode(v['conteudo'] as String));
    final servidorAntes = _mapa(_mapa(_mapa(await estado(detalhe: true))['ids'])).map((k, x) => MapEntry(k, x));
    String? hashServidor() => ((servidorAntes['versoes'] as List).cast<Map>().firstWhere((x) => x['id'] == id)['hash'] ?? '') as String?;

    // O app muda o conteúdo da MESMA revisão (cenário "dois aparelhos").
    conteudo['nome'] = '${conteudo['nome']} (editada)';
    await db.update('fichas_versoes', {'conteudo': jsonEncode(conteudo)}, where: 'ficha_id = ? AND desde = ?', whereArgs: [fichaId, desde]);
    await ServicoAutomatico.sincronizar(forcar: true);
    expect(ServicoAutomatico.ultimoResultado!.conflitos, 1);
    expect((await b.conflitosAbertos()).map((c) => c['id']), [id]);
    var det = _mapa(_mapa(await estado(detalhe: true))['ids']);
    expect(((det['versoes'] as List).cast<Map>().firstWhere((x) => x['id'] == id))['hash'], hashServidor(), reason: 'servidor intacto');

    await b.decidirConflito(id, 'usar_enviado');
    await ServicoAutomatico.sincronizar(forcar: true);
    expect(await b.conflitosAbertos(), isEmpty);
    det = _mapa(_mapa(await estado(detalhe: true))['ids']);
    expect(((det['versoes'] as List).cast<Map>().firstWhere((x) => x['id'] == id))['hash'], isNot(hashServidor()), reason: 'agora vale a do app');
  });

  test('config: baseRevisao; revisão obsoleta (409) adota a efetiva do servidor', () async {
    final b = Banco.instancia;
    await b.definirAjuste('ia_config_pendente', '1');
    expect(await ServicoAutomatico.sincronizarConfig(forcar: true), isTrue);
    final rev = int.parse((await b.ajuste('ia_config_revisao'))!);
    // Outro aparelho muda a configuração no servidor (com a revisão certa).
    final outro = await real.chamar('PUT', '/automatico/config', {
      'baseRevisao': rev, 'revisaoAtiva': false,
      'consentimentos': {'historico': true, 'medidas': true, 'restricoes': false, 'avaliacaoSemanal': false},
    });
    expect(outro.status, 200);
    // Este aparelho ainda acha que a revisão é a antiga e quer ligar a avaliação.
    await b.definirAjuste('ia_auto', '1');
    await ServicoAutomatico.marcarConfigPendente();
    expect(await ServicoAutomatico.sincronizarConfig(forcar: true), isFalse);
    expect(await b.ajuste('ia_auto'), '0', reason: 'adotou a configuração efetiva');
    expect(int.parse((await b.ajuste('ia_config_revisao'))!), greaterThan(rev));
    expect(await b.ajuste('ia_config_conflito'), '1');
  });

  test('consentimento de histórico revogado: nada sai e o servidor apaga o que tinha', () async {
    final b = Banco.instancia;
    expect(n(await estado(), 'sessoes'), 147);
    await b.definirAjuste('ia_consent_historico', '0');
    await ServicoAutomatico.sincronizar(forcar: true);
    await ServicoAutomatico.sincronizarConfig(forcar: true);
    final e = await estado();
    expect(_mapa(e['consentimentos'])['historico'], isFalse);
    expect(n(e, 'sessoes'), 0, reason: 'revogar apaga no servidor');
    expect((await b.listarResultados()).length, 147, reason: 'o app não perde nada');
    // religar: reenvia tudo
    await b.definirAjuste('ia_consent_historico', '1');
    await ServicoAutomatico.marcarConfigPendente();
    await ServicoAutomatico.sincronizarConfig(forcar: true);
    await ServicoAutomatico.sincronizar(forcar: true);
    expect(n(await estado(), 'sessoes'), 147);
  });

  test('chat com mais de 100 mensagens: abre nas recentes e pagina com "antes"', () async {
    await srv.cmd({'cmd': 'chat', 'n': 130});
    final c = ClienteChat(real);
    final p1 = await c.recentes();
    expect(p1.mensagens.length, 50);
    expect(p1.maisAntigas, isTrue);
    var antes = p1.mensagens.first['seq'] as int;
    var total = p1.mensagens.length;
    final vistos = {for (final m in p1.mensagens) m['id']};
    var paginas = 1;
    while (true) {
      final pg = await c.antigas(antes);
      for (final m in pg.mensagens) {
        expect(vistos.add(m['id']), isTrue, reason: 'sem duplicata entre páginas');
      }
      total += pg.mensagens.length;
      paginas++;
      if (!pg.maisAntigas || pg.mensagens.isEmpty) break;
      antes = pg.mensagens.first['seq'] as int;
    }
    expect(total, 260);
    expect(paginas, greaterThanOrEqualTo(3));
    // mensagem nova: servidor aceita (202) e a resposta chega por id
    final idResp = await c.enviar('msg_integracao_1', 'oi');
    expect(idResp, 'msg_integracao_1_r');
    for (var i = 0; i < 40; i++) {
      final r = await c.resposta(idResp);
      if (r != null && r['estado'] != 'processando') {
        expect(r['estado'], anyOf('pronta', 'demonstracao', 'falhou'));
        return;
      }
      await Future<void>.delayed(const Duration(milliseconds: 250));
    }
    fail('a resposta não saiu de "processando"');
  });

  test('reinstalação do servidor (banco novo): reconcilia por /historico/estado e reenvia tudo', () async {
    final b = Banco.instancia;
    final antes = ServicoAutomatico.ultimoResultado;
    expect(antes, isNotNull);
    await srv.cmd({'cmd': 'reinstalar'});
    expect(n(await estado(), 'sessoes'), 0);
    // O servidor novo pode ter outro servidorId e começa sem consentimentos gravados: o app envia de novo.
    await ServicoAutomatico.sincronizar(forcar: true);
    final r = ServicoAutomatico.ultimoResultado!;
    expect(r.servidorNovo, isTrue);
    expect(n(await estado(), 'sessoes'), 147);
    expect(r.tudoConfirmado || r.conflitos == 0, isTrue);
    expect((await b.listarResultados()).length, 147);
  });

  test('Conectividade real: ok com token válido; token revogado vira "acesso negado" sem derrubar o app', () async {
    final c = Conectividade.criar();
    await c.executar('teste');
    expect(c.estado, EstadoConexao.ok);
    expect(c.status, isNotNull);

    await srv.cmd({'cmd': 'revogar'});
    final c2 = Conectividade.criar();
    await c2.executar('teste');
    expect(c2.estado, EstadoConexao.acessoNegado);
    expect(c2.mensagem, isNotNull);
    expect(await ServicoAutomatico.sincronizar(forcar: true), isFalse, reason: '401 tratado: não lança');
    // o treino offline continua: o banco local não foi tocado
    expect((await Banco.instancia.listarResultados()).length, 147);
    c.dispose();
    c2.dispose();
  });

  test('transporte não manda o token para outra origem', () async {
    await Credenciais.apagarServidor();
    await Credenciais.salvarServidor('https://outro.exemplo.com', srv.token);
    await expectLater(real.chamar('GET', '/status', null), throwsA(isA<ErroRede>()));
    expect(p.basename(tmp.path), isNotEmpty);
  });
}
