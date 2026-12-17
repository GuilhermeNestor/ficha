// Fase 6 — auditoria: nenhuma credencial sai do aparelho por backup v2 (conteúdo DECIFRADO), nem pelas
// exportações (envio do histórico, pacote para a IA, fichas para o relógio). SQLite real via FFI.
import 'dart:convert';
import 'dart:io';

import 'package:ficha_treino/backup.dart';
import 'package:ficha_treino/banco.dart';
import 'package:ficha_treino/credenciais.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const _segredos = {
  'ia_token': 'segredo-ia-token-AAAAAAAAAAAAAAAAAAAA',
  'ponte_token': 'segredo-ponte-BBBBBBBBBBBBBBBBBBBBBBB',
  'notificacao_segredo': 'segredo-notif-CCCCCCCCCCCCCCCCCCCC',
  'api_chave_extra': 'segredo-chave-DDDDDDDDDDDDDDDDDDDDD',
  'senha_qualquer': 'segredo-senha-EEEEEEEEEEEEEEEEEEEE',
};
const _tokenServidor = 'fpapp_0123456789ab_ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ';

bool _contem(List<int> bytes, String s) {
  final alvo = utf8.encode(s);
  outer:
  for (var i = 0; i + alvo.length <= bytes.length; i++) {
    for (var j = 0; j < alvo.length; j++) {
      if (bytes[i + j] != alvo[j]) continue outer;
    }
    return true;
  }
  return false;
}

void main() {
  late Directory d;

  setUpAll(() async {
    sqfliteFfiInit();
    databaseFactory = databaseFactoryFfi;
    d = await Directory.systemTemp.createTemp('fp-auditoria-');
    await databaseFactoryFfi.setDatabasesPath(d.path);
    Credenciais.armazem = ArmazemMemoria();
    await Credenciais.salvarServidor('https://fp.exemplo.ts.net', _tokenServidor);
    final b = Banco.instancia;
    await b.salvarFicha({
      'id': 'fa', 'nome': 'PEITO',
      'exercicios': [{'id': 'fa_e1', 'nome': 'SUPINO RETO', 'series': 3, 'reps': 10, 'carga': 40, 'descanso': 60}],
    });
    await b.salvarResultado({
      'id': 'r1', 'fichaId': 'fa', 'fichaNome': 'PEITO', 'inicio': DateTime.now().millisecondsSinceEpoch - 3600000,
      'fim': DateTime.now().millisecondsSinceEpoch - 3000000, 'duracaoMs': 600000, 'seriesConcluidas': 3, 'exerciciosConcluidos': 1,
      'cargas': [{'exercicioId': 'fa_e1', 'exercicioNome': 'SUPINO RETO', 'ultimaCarga': 40.0}],
    });
    for (final e in _segredos.entries) {
      await b.definirAjuste(e.key, e.value);
    }
    await b.definirAjuste('ia_url', 'https://fp.exemplo.ts.net');
  });

  tearDownAll(() async {
    await Banco.instancia.fecharParaRestaurar();
    try {
      await d.delete(recursive: true);
    } catch (_) {}
  });

  test('backup v2 DECIFRADO não contém nenhuma credencial (ajustes com token/segredo/chave/senha nem o token do Keystore)', () async {
    const senha = 'senha-de-teste-123';
    final arq = await Backup.instancia.criar(senha: senha);
    final bytes = await arq.readAsBytes();
    final entradas = await abrirBackup(bytes, senha: senha);
    expect(entradas.map((e) => e.nome), contains('banco.db'));
    for (final e in entradas) {
      for (final s in [..._segredos.values, _tokenServidor, 'fpapp_']) {
        expect(_contem(e.bytes, s), isFalse, reason: '${e.nome} contém $s');
      }
    }
    // o banco no backup continua útil (a URL, que não é segredo, vai junto)
    expect(entradas.any((e) => _contem(e.bytes, 'fp.exemplo.ts.net')), isTrue);
    // o banco em uso NÃO perdeu nada por causa do backup (a limpeza é só na cópia)
    expect(await Banco.instancia.ajuste('ponte_token'), _segredos['ponte_token']);
    // senha errada: recusado, sem revelar se foi a senha ou o arquivo
    await expectLater(abrirBackup(bytes, senha: 'outra-senha-999'), throwsA(isA<SenhaOuArquivoInvalido>()));
    await arq.delete();
  });

  test('exportações (histórico p/ servidor, pacote p/ IA, fichas p/ relógio) não levam credenciais', () async {
    final b = Banco.instancia;
    final saidas = {
      'prepararEnvioHistorico': await b.prepararEnvioHistorico(),
      'exportarParaIA': await b.exportarParaIA(),
      'exportarFichas': await b.exportarFichas(),
    };
    for (final e in saidas.entries) {
      final json = jsonEncode(e.value);
      expect(json, contains('SUPINO RETO'), reason: '${e.key} exporta os dados de treino (controle)');
      for (final s in [..._segredos.values, _tokenServidor]) {
        expect(json.contains(s), isFalse, reason: '${e.key} contém $s');
      }
    }
  });
}
