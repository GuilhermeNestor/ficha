// Compatibilidade relógio <-> celular com as DUAS pontas reais: o app-side do relógio (Node, app-side/index.js)
// falando com a ponte.dart (Dart, Banco com SQLite real) por HTTP em loopback. Cobre pareamento, HMAC dos dois
// lados, ACK só depois do commit, ACK perdido (reenvio não duplica) e celular fora do ar (nada se perde).
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:ficha_treino/banco.dart';
import 'package:ficha_treino/credenciais.dart';
import 'package:ficha_treino/ponte.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

class ClienteRelogio {
  late Process proc;
  late StreamIterator<Map<String, dynamic>> it;
  Future<void> iniciar() async {
    proc = await Process.start('node', ['--no-warnings', '--import', './test/registrar.mjs', 'test/cliente_ponte.mjs'],
        workingDirectory: '../app-relogio');
    proc.stderr.drain<void>();
    it = StreamIterator(proc.stdout
        .transform(utf8.decoder)
        .transform(const LineSplitter())
        .where((l) => l.startsWith('{'))
        .map((l) => (jsonDecode(l) as Map).cast<String, dynamic>()));
    await _prox();
  }

  Future<Map<String, dynamic>> _prox() async {
    if (!await it.moveNext().timeout(const Duration(seconds: 30))) throw StateError('cliente encerrou');
    return it.current;
  }

  Future<Map<String, dynamic>> enviar(Map<String, Object?> c) async {
    proc.stdin.writeln(jsonEncode(c));
    await proc.stdin.flush();
    return _prox();
  }

  Future<Map<String, dynamic>> chamar(String m, Map<String, Object?> p) async => (await enviar({'cmd': 'chamar', 'method': m, 'params': p}))['dados'] as Map<String, dynamic>;

  Future<void> encerrar() async {
    proc.stdin.writeln('{"cmd":"sair"}');
    await proc.stdin.flush();
    await proc.exitCode.timeout(const Duration(seconds: 10), onTimeout: () {
      proc.kill();
      return 0;
    });
  }
}

Map<String, Object?> _resultado(String id, int ini) => {
      'versao': 1, 'id': id, 'fichaId': 'f1', 'fichaNome': 'PEITO', 'inicio': ini, 'fim': ini + 60000, 'duracaoMs': 60000,
      'seriesConcluidas': 1, 'exerciciosConcluidos': 1,
      'cargas': [{'exercicioId': 'e1', 'exercicioNome': 'SUPINO', 'ultimaCarga': 40}],
      'seriesRealizadas': [
        {'exercicioId': 'e1', 'exercicioNome': 'SUPINO', 'serie': 1, 'meta': 10, 'repeticoes': 10, 'carga': 40, 'fim': ini + 30000, 'motivo': 'coroa'},
      ],
    };

void main() {
  late Directory tmp;
  late ClienteRelogio relogio;
  late Ponte ponte;

  setUpAll(() async {
    sqfliteFfiInit();
    databaseFactory = databaseFactoryFfi;
    tmp = await Directory.systemTemp.createTemp('fp-ponte-real-');
    await databaseFactoryFfi.setDatabasesPath(tmp.path);
    Credenciais.armazem = ArmazemMemoria();
    relogio = ClienteRelogio();
    await relogio.iniciar();
  });
  tearDownAll(() async {
    await relogio.encerrar();
    await ponte.parar();
    await Banco.instancia.fecharParaRestaurar();
    try {
      await tmp.delete(recursive: true);
    } catch (_) {}
  });

  Future<void> subirPonte() async {
    ponte = Ponte.paraTeste();
    await ponte.iniciar();
    await relogio.enviar({'cmd': 'porta', 'porta': ponte.portaReal});
  }

  test('pareamento: relógio pareia, mostra o código, celular confirma e o HMAC passa nos dois sentidos', () async {
    await subirPonte();
    var r = await relogio.chamar('fichas.obter', {'versao': 1, 'revisao': 0});
    expect(r['erro'], contains('Parear'), reason: 'janela fechada no celular');
    ponte.abrirPareamento();
    r = await relogio.chamar('fichas.obter', {'versao': 1, 'revisao': 0});
    expect(r['erro'], contains(ponte.codigoPareamento!), reason: 'o código aparece no relógio');
    r = await relogio.chamar('fichas.obter', {'versao': 1, 'revisao': 0});
    expect(r['erro'], contains('Confirme'), reason: 'ainda sem confirmar no celular');
    await ponte.confirmarPareamento();
    r = await relogio.chamar('fichas.obter', {'versao': 1, 'revisao': 0});
    expect(r['erro'], isNull, reason: '$r');
    expect(r['pacote'], isNotNull);
  });

  test('resultado pendente: grava uma vez, ACK assinado volta ao relógio; ACK perdido e reenvio não duplicam', () async {
    final r1 = _resultado('treino_1', 1700000000000);
    final ack = await relogio.chamar('resultado.salvar', {'versao': 1, 'resultado': r1});
    expect(ack['persistido'], isTrue, reason: '$ack');
    expect(ack['resultadoId'], 'treino_1');
    expect((await Banco.instancia.listarResultados()).length, 1);
    // o relógio não recebeu o ACK e reenvia o mesmo treino
    final reenvio = await relogio.chamar('resultado.salvar', {'versao': 1, 'resultado': r1});
    expect(reenvio['resultadoId'], 'treino_1');
    expect((await Banco.instancia.listarResultados()).length, 1, reason: 'sem duplicar');
    // mesmo id com outro conteúdo: recusado, nada é sobrescrito e NÃO há ACK
    final adulterado = {..._resultado('treino_1', 1700000000000), 'seriesConcluidas': 5};
    final recusa = await relogio.chamar('resultado.salvar', {'versao': 1, 'resultado': adulterado});
    expect(recusa['persistido'], isNot(true));
    expect((await Banco.instancia.listarResultados()).single['seriesConcluidas'], 1);
  });

  test('celular fora do ar: o relógio recebe erro (resultado continua pendente) e, ao voltar, entrega sem perder', () async {
    final r2 = _resultado('treino_2', 1700001000000);
    await ponte.parar();
    final falha = await relogio.chamar('resultado.salvar', {'versao': 1, 'resultado': r2});
    expect(falha['persistido'], isNot(true));
    expect(falha['erro'], isNotNull);
    expect((await Banco.instancia.listarResultados()).length, 1);
    // celular volta (nova instância, novo processo da ponte): o token pareado continua valendo
    await subirPonte();
    final ack = await relogio.chamar('resultado.salvar', {'versao': 1, 'resultado': r2});
    expect(ack['resultadoId'], 'treino_2', reason: '$ack');
    expect((await Banco.instancia.listarResultados()).length, 2);
  });

  test('celular que esqueceu o pareamento: o relógio apaga o segredo antigo e exige parear de novo', () async {
    await ponte.parar();
    Credenciais.armazem = ArmazemMemoria(); // reinstalação: sem token da ponte
    await subirPonte();
    final r = await relogio.chamar('resultado.salvar', {'versao': 1, 'resultado': _resultado('treino_3', 1700002000000)});
    expect(r['persistido'], isNot(true));
    expect((await Banco.instancia.listarResultados()).length, 2, reason: 'nada gravado sem pareamento');
  });
}
