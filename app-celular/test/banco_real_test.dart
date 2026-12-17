// SQLite REAL (sqflite_common_ffi) sobre o Banco do app: migrações v1->v7 sem perda, uso offline,
// backup v2 e restauração de verdade com rollback (pela API pública de backup.dart).
import 'dart:io';
import 'dart:typed_data';

import 'package:ficha_treino/backup.dart';
import 'package:ficha_treino/banco.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:path/path.dart' as p;
import 'package:sqflite/sqflite.dart' show Sqflite;
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

Json _ficha(String id, String nome) => {
      'id': id, 'nome': nome,
      'exercicios': [
        {'id': '${id}_e1', 'nome': 'SUPINO RETO', 'series': 3, 'reps': 10, 'carga': 40, 'descanso': 60},
      ],
    };

Json _treino(String id, int inicio) => {
      'id': id, 'fichaId': 'fa', 'fichaNome': 'PEITO', 'inicio': inicio, 'fim': inicio + 600000, 'duracaoMs': 600000,
      'seriesConcluidas': 3, 'exerciciosConcluidos': 1,
      'cargas': [{'exercicioId': 'fa_e1', 'exercicioNome': 'SUPINO RETO', 'ultimaCarga': 40.0}],
    };

Future<int> _contar(String tabela) async {
  final db = await Banco.instancia.database;
  return Sqflite.firstIntValue(await db.rawQuery('SELECT COUNT(*) FROM $tabela')) ?? -1;
}

Future<Set<String>> _tabelas() async {
  final db = await Banco.instancia.database;
  return {for (final l in await db.rawQuery("SELECT name FROM sqlite_master WHERE type='table'")) l['name'] as String};
}

Future<int> _versao() async {
  final db = await Banco.instancia.database;
  return (await db.rawQuery('PRAGMA user_version')).first['user_version'] as int;
}

void main() {
  late Directory raiz;
  var contador = 0;

  /// Banco novo e isolado (pasta própria) para cada teste.
  Future<Directory> pastaNova() async {
    await Banco.instancia.fecharParaRestaurar();
    final d = await Directory(p.join(raiz.path, 'p${contador++}')).create(recursive: true);
    await databaseFactoryFfi.setDatabasesPath(d.path);
    return d;
  }

  setUpAll(() async {
    sqfliteFfiInit();
    databaseFactory = databaseFactoryFfi;
    raiz = await Directory.systemTemp.createTemp('fp-banco-real-');
  });

  tearDownAll(() async {
    await Banco.instancia.fecharParaRestaurar();
    try {
      await raiz.delete(recursive: true);
    } catch (_) {}
  });

  group('migrações', () {
    test('banco legado v1 (só fichas/resultados/configuracao) sobe até a v7 sem perder nada', () async {
      final pasta = await pastaNova();
      final antigo = await databaseFactoryFfi.openDatabase(p.join(pasta.path, 'ficha_treino.db'),
          options: OpenDatabaseOptions(version: 1, onCreate: (db, v) async {
            await db.execute('CREATE TABLE fichas (id TEXT PRIMARY KEY, nome TEXT NOT NULL, conteudo TEXT NOT NULL, atualizado INTEGER NOT NULL)');
            await db.execute('CREATE TABLE resultados (id TEXT PRIMARY KEY, inicio INTEGER NOT NULL, conteudo TEXT NOT NULL)');
            await db.execute('CREATE TABLE configuracao (chave TEXT PRIMARY KEY, valor INTEGER NOT NULL)');
            await db.insert('configuracao', {'chave': 'revisao_fichas', 'valor': 7});
            await db.insert('fichas', {'id': 'fa', 'nome': 'PEITO', 'conteudo': '{"id":"fa","nome":"PEITO","exercicios":[{"id":"fa_e1","nome":"SUPINO RETO","series":3,"reps":10,"carga":40,"descanso":60}]}', 'atualizado': 1});
            await db.insert('resultados', {'id': 'r1', 'inicio': 1700000000000, 'conteudo': '{"id":"r1","fichaId":"fa","fichaNome":"PEITO","inicio":1700000000000,"fim":1700000600000,"duracaoMs":600000,"seriesConcluidas":3,"exerciciosConcluidos":1,"cargas":[],"estado":"sincronizado","versao":1}'});
          }));
      await antigo.close();

      expect(await _versao(), 7);
      final t = await _tabelas();
      expect(t, containsAll(['fichas', 'resultados', 'configuracao', 'medidas', 'ia_ajustes', 'fichas_versoes', 'sync_ia', 'gravacoes', 'conflitos_ia', 'sync_rejeitados']));
      expect(await _contar('fichas'), 1);
      expect(await _contar('resultados'), 1);
      final db = await Banco.instancia.database;
      expect(Sqflite.firstIntValue(await db.rawQuery("SELECT valor FROM configuracao WHERE chave='revisao_fichas'")), 7);
      expect((await Banco.instancia.listarResultados()).single['id'], 'r1');
      // continua gravando depois de migrar
      await Banco.instancia.salvarResultado(_treino('r2', 1700001000000));
      expect(await _contar('resultados'), 2);
    });

    test('v6 -> v7: cria só as tabelas novas e preserva dados, ajustes e versões de ficha', () async {
      await pastaNova();
      final b = Banco.instancia;
      await b.salvarFicha(_ficha('fa', 'PEITO'));
      await b.salvarResultado(_treino('r1', 1700000000000));
      await b.definirAjuste('ia_url', 'https://fp.exemplo.com');
      final db = await b.database;
      final versoes = await _contar('fichas_versoes');
      final fichas = await _contar('fichas');
      expect(versoes, greaterThanOrEqualTo(1));
      // simula a instalação da v6: sem as tabelas da v7
      await db.execute('DROP TABLE conflitos_ia');
      await db.execute('DROP TABLE sync_rejeitados');
      await db.execute('PRAGMA user_version = 6');
      await b.fecharParaRestaurar();

      expect(await _versao(), 7);
      expect(await _tabelas(), containsAll(['conflitos_ia', 'sync_rejeitados']));
      expect(await _contar('fichas'), fichas);
      expect(await _contar('resultados'), 1);
      expect(await _contar('fichas_versoes'), versoes);
      expect(await b.ajuste('ia_url'), 'https://fp.exemplo.com');
    });

    test('abrir de novo na v7 não altera nada (idempotente)', () async {
      await pastaNova();
      final b = Banco.instancia;
      await b.salvarFicha(_ficha('fa', 'PEITO'));
      await b.salvarResultado(_treino('r1', 1700000000000));
      final fichas = await _contar('fichas');
      await b.fecharParaRestaurar();
      await b.fecharParaRestaurar();
      expect(await _contar('fichas'), fichas);
      expect(await _contar('resultados'), 1);
      expect(await _versao(), 7);
    });
  });

  group('offline', () {
    test('revisão igual não autoriza substituir a ficha sem decisão', () async {
      await pastaNova();
      final b = Banco.instancia;
      await b.salvarFicha(_ficha('fa', 'LOCAL'));
      final pacote = await b.exportarFichas();
      final remoto = {...pacote, 'fichas': [_ficha('fa', 'REMOTA')]};
      await expectLater(b.mesclarFichasDoRelogio(remoto), throwsA(isA<DivergenciaRelogio>()));
      expect(await b.exportarFichas(), pacote);
      await b.mesclarFichasDoRelogio(remoto, usarRelogio: false, revisaoEsperada: pacote['revisao'] as int);
      final depois = await b.exportarFichas();
      expect(depois['fichas'], pacote['fichas']);
      expect(depois['revisao'], greaterThan(pacote['revisao'] as int));
    });
    test('treino, ficha, ajustes e fila de envio funcionam sem servidor nenhum', () async {
      await pastaNova();
      final b = Banco.instancia;
      await b.salvarFicha(_ficha('fa', 'PEITO'));
      final agora = DateTime.now().millisecondsSinceEpoch - 86400000;
      await b.salvarResultado(_treino('r1', agora));
      await b.salvarResultado(_treino('r1', agora)); // mesmo conteúdo: idempotente
      await expectLater(b.salvarResultado({..._treino('r1', agora), 'seriesConcluidas': 9}), throwsException);
      expect((await b.listarResultados()).length, 1);
      final plano = await b.prepararEnvioHistorico();
      expect((plano['sessoes'] as List).length, 1);
      expect((plano['marcas'] as Map).keys, contains('sessao:r1'));
      // sem confirmar, continua pendente; confirmar marca só o que foi confirmado
      expect(((await b.prepararEnvioHistorico())['sessoes'] as List).length, 1);
      await b.marcarEnviado({'sessao:r1': (plano['marcas'] as Map)['sessao:r1'] as String});
      expect(((await b.prepararEnvioHistorico())['sessoes'] as List).length, 0);
      // conflitos/rejeitados guardados e consultáveis
      await b.guardarConflitos([{'tipo': 'versao', 'id': 'fa:1', 'hashServidor': 'a', 'hashEnviado': 'b'}]);
      await b.guardarRejeitados([{'tipo': 'sessoes', 'id': 'x', 'motivo': 'inválida'}]);
      expect((await b.conflitosAbertos()).length, 1);
      expect((await b.rejeitadosRecentes()).single['motivo'], 'inválida');
      await b.decidirConflito('fa:1', 'manter_servidor');
      expect(await b.decisoesDeConflito(), {'fa:1': 'manter_servidor'});
      await expectLater(b.decidirConflito('fa:1', 'qualquer'), throwsArgumentError);
      await b.conflitoResolvido('fa:1');
      expect(await b.conflitosAbertos(), isEmpty);
      // ficha ausente é só listada; restaurar é ação explícita
      final db = await b.database;
      await db.delete('fichas', where: 'id = ?', whereArgs: ['fa']);
      expect((await b.fichasAusentes()).map((f) => f['id']), ['fa']);
      expect(await b.recuperarFicha('fa'), isTrue);
      expect(await b.recuperarFicha('fa'), isFalse, reason: 'nunca sobrescreve ficha existente');
    });
  });

  group('backup v2 com SQLite real', () {
    const senha = 'senha-de-teste-123';

    test('criar -> alterar -> restaurar volta ao estado do backup; credenciais não voltam', () async {
      final pasta = await pastaNova();
      final b = Banco.instancia;
      await b.salvarFicha(_ficha('fa', 'PEITO'));
      await b.salvarResultado(_treino('r1', 1700000000000));
      final fichasAntes = await _contar('fichas');
      await b.definirAjuste('ia_token', 'segredo-que-nao-pode-sair');
      await b.definirAjuste('ia_url', 'https://fp.exemplo.com');
      final foto = File(p.join((await b.pastaFotos()).path, 'foto_${'a' * 32}.jpg'));
      await foto.writeAsBytes(Uint8List.fromList([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4]));

      final arq = await Backup.instancia.criar(senha: senha);
      expect(await Backup.instancia.tipo(arq.path), 2);
      final bytes = await arq.readAsBytes();
      expect(String.fromCharCodes(bytes).contains('segredo-que-nao-pode-sair'), isFalse, reason: 'cifrado');
      final m = await Backup.instancia.conferir(arq.path, senha: senha);
      expect(m['treinos'], 1);
      expect(m['criptografado'], isTrue);

      // o app segue em frente
      await b.salvarResultado(_treino('r2', 1700001000000));
      await b.salvarResultado(_treino('r3', 1700002000000));
      await foto.delete();
      expect(await _contar('resultados'), 3);

      final r = await Backup.instancia.restaurar(arq.path, senha: senha);
      expect(r['fotosRestauradas'], 1);
      expect(await _contar('resultados'), 1);
      expect(await _contar('fichas'), fichasAntes);
      expect(await foto.exists(), isTrue);
      expect(await b.ajuste('ia_token'), isNull, reason: 'credencial nunca vai nem volta por backup');
      expect(await b.ajuste('ia_url'), 'https://fp.exemplo.com');
      expect(File(p.join(pasta.path, 'ficha_treino.db')).existsSync(), isTrue);
    });

    test('senha errada e arquivo adulterado: recusa e o banco atual fica intacto', () async {
      await pastaNova();
      final b = Banco.instancia;
      await b.salvarResultado(_treino('r1', 1700000000000));
      final arq = await Backup.instancia.criar(senha: senha);
      await b.salvarResultado(_treino('r2', 1700001000000));
      await expectLater(Backup.instancia.restaurar(arq.path, senha: 'senha-errada-999'), throwsA(isA<SenhaOuArquivoInvalido>()));
      final dados = await arq.readAsBytes();
      dados[dados.length ~/ 2] ^= 0xFF;
      final ruim = File('${arq.path}.ruim');
      await ruim.writeAsBytes(dados);
      await expectLater(Backup.instancia.restaurar(ruim.path, senha: senha), throwsA(anyOf(isA<SenhaOuArquivoInvalido>(), isA<BackupInvalido>())));
      expect(await _contar('resultados'), 2);
    });

    test('rollback: falha depois da troca devolve o banco anterior', () async {
      await pastaNova();
      final b = Banco.instancia;
      await b.salvarResultado(_treino('r1', 1700000000000));
      final arq = await Backup.instancia.criar(senha: senha);
      await b.salvarResultado(_treino('r2', 1700001000000));
      Backup.falhaAposTroca = () async => throw Exception('falha simulada ao abrir');
      try {
        await expectLater(Backup.instancia.restaurar(arq.path, senha: senha), throwsA(isA<BackupInvalido>()));
      } finally {
        Backup.falhaAposTroca = null;
      }
      expect(await _contar('resultados'), 2, reason: 'voltou ao estado de antes da restauração');
      await b.salvarResultado(_treino('r3', 1700002000000)); // e continua utilizável
      expect(await _contar('resultados'), 3);
    });

    test('backup de banco v6 (antigo) é restaurado e migrado para a v7', () async {
      final pasta = await pastaNova();
      final b = Banco.instancia;
      await b.salvarFicha(_ficha('fa', 'PEITO'));
      await b.salvarResultado(_treino('r1', 1700000000000));
      final db = await b.database;
      await db.execute('DROP TABLE conflitos_ia');
      await db.execute('DROP TABLE sync_rejeitados');
      await db.execute('PRAGMA user_version = 6');
      final arq = await Backup.instancia.criar(senha: senha);
      await b.fecharParaRestaurar();
      await File(p.join(pasta.path, 'ficha_treino.db')).delete();
      final r = await Backup.instancia.restaurar(arq.path, senha: senha);
      expect(r['treinos'], 1);
      expect(await _versao(), 7);
      expect(await _tabelas(), contains('conflitos_ia'));
      expect(await _contar('resultados'), 1);
    });
  });
}
