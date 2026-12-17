// Backup v2 (SEGURANCA.md §3.7): AES-256-GCM + Argon2id, cabeçalho autenticado, v1 ainda lido,
// rollback na troca do banco. Roda sem SQLite (as partes com banco real dependem do aparelho).
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:ficha_treino/backup.dart';
import 'package:flutter_test/flutter_test.dart';

const _senha = 'senha-de-teste-123';

Uint8List _conteiner() => empacotarBackup([
      EntradaBackup('manifesto.json', utf8.encode('{"app":"ficha-treino","versao":1,"criadoEm":1}')),
      EntradaBackup('banco.db', [...ascii.encode('SQLite format 3'), ...List.filled(200, 7)]),
      EntradaBackup('fotos/foto_${'a' * 32}.jpg', [0xFF, 0xD8, 0xFF, 1, 2, 3]),
    ]);

void main() {
  late Uint8List claro;
  late Uint8List cifrado;

  setUpAll(() async {
    claro = _conteiner();
    cifrado = await cifrarBackup(claro, _senha, criadoEm: 1);
  });

  test('ida e volta; arquivo cifrado não contém o texto claro', () async {
    expect(tipoDoBackup(cifrado), 2);
    expect(tipoDoBackup(claro), 1);
    expect(tipoDoBackup([1, 2, 3]), 0);
    expect(await decifrarBackup(cifrado, _senha), claro);
    final texto = latin1.decode(cifrado);
    expect(texto.contains('SQLite format 3'), isFalse);
    expect(texto.contains('manifesto.json'), isFalse);
    final entradas = await abrirBackup(cifrado, senha: _senha);
    expect(manifestoDoBackup(entradas)['app'], 'ficha-treino');
  });

  test('salt e nonce novos a cada exportação', () async {
    final outro = await cifrarBackup(claro, _senha, criadoEm: 1);
    expect(outro, isNot(equals(cifrado)));
  });

  test('senha errada e qualquer byte alterado (cabeçalho, nonce, cifrado, tag) = mesma recusa', () async {
    await expectLater(decifrarBackup(cifrado, 'outra-senha-123'), throwsA(isA<SenhaOuArquivoInvalido>()));
    final n = ByteData.sublistView(cifrado, 14, 18).getUint32(0);
    final cab = utf8.decode(cifrado.sublist(18, 18 + n));
    final posicoes = <int>[
      18 + cab.indexOf('"criadoEm":1') + 11, // dado do cabeçalho (AAD)
      18 + cab.indexOf('"nonce":"') + 10, // nonce
      18 + n + 5, // cifrado
      cifrado.length - 1, // tag
    ];
    for (final p in posicoes) {
      final ruim = Uint8List.fromList(cifrado);
      ruim[p] ^= 0x01;
      await expectLater(decifrarBackup(ruim, _senha), throwsA(anyOf(isA<SenhaOuArquivoInvalido>(), isA<BackupInvalido>())),
          reason: 'posição $p');
    }
    await expectLater(decifrarBackup(cifrado.sublist(0, cifrado.length - 1), _senha), throwsA(isA<SenhaOuArquivoInvalido>()));
  });

  test('parâmetros de KDF fora da faixa são recusados antes de derivar (arquivo hostil)', () async {
    final n = ByteData.sublistView(cifrado, 14, 18).getUint32(0);
    final cab = jsonDecode(utf8.decode(cifrado.sublist(18, 18 + n))) as Map;
    for (final m in [1024, 9999999]) {
      (cab['kdf'] as Map)['m'] = m;
      final novo = utf8.encode(jsonEncode(cab));
      final b = BytesBuilder()
        ..add(cifrado.sublist(0, 14))
        ..add((ByteData(4)..setUint32(0, novo.length)).buffer.asUint8List())
        ..add(novo)
        ..add(cifrado.sublist(18 + n));
      await expectLater(decifrarBackup(b.toBytes(), _senha), throwsA(isA<BackupInvalido>()));
    }
  });

  test('senha curta recusada; v1 lido sem senha; v2 sem senha pede senha', () async {
    await expectLater(cifrarBackup(claro, 'curta'), throwsA(isA<BackupInvalido>()));
    expect((await abrirBackup(claro)).length, 3);
    await expectLater(abrirBackup(cifrado), throwsA(isA<BackupInvalido>()));
  });

  test('fotos: só JPEG de verdade e até 20 MiB', () {
    expect(fotoValida(EntradaBackup('fotos/foto_${'a' * 32}.jpg', [0xFF, 0xD8, 0xFF, 0])), isTrue);
    expect(fotoValida(EntradaBackup('fotos/foto_${'a' * 32}.jpg', ascii.encode('<html>'))), isFalse);
    expect(fotoValida(EntradaBackup('fotos/foto_${'a' * 32}.jpg', Uint8List(tamanhoMaximoFoto + 1)..setAll(0, [0xFF, 0xD8, 0xFF]))), isFalse);
  });

  test('SQL de limpeza cobre token do servidor, da ponte e nomes de segredo', () {
    for (final k in ['ia_token', 'ponte_token', 'token', 'segredo', 'chave', 'senha']) {
      expect(sqlRemoverCredenciais.contains(k), isTrue, reason: k);
    }
  });

  group('troca do banco com rollback', () {
    late Directory dir;
    setUp(() => dir = Directory.systemTemp.createTempSync('fp_bk_'));
    tearDown(() => dir.deleteSync(recursive: true));

    test('reabrir falhou: o banco anterior volta e desfazer é chamado', () async {
      final destino = '${dir.path}/ficha.db';
      File(destino).writeAsStringSync('ANTIGO');
      File('$destino-wal').writeAsStringSync('wal');
      var reaberturas = 0;
      var desfeito = false;
      await expectLater(
        trocarComRollback(
          destino: destino,
          novos: utf8.encode('NOVO'),
          fechar: () async {},
          reabrir: () async {
            reaberturas++;
            if (File(destino).readAsStringSync() == 'NOVO') throw StateError('não abriu');
          },
          desfazer: () async => desfeito = true,
        ),
        throwsA(isA<BackupInvalido>()),
      );
      expect(File(destino).readAsStringSync(), 'ANTIGO');
      expect(File('$destino.antes-restauracao').readAsStringSync(), 'ANTIGO');
      expect(desfeito, isTrue);
      expect(reaberturas, 2);
    });

    test('sucesso: banco novo no lugar, cópia do antigo guardada, sem WAL velho', () async {
      final destino = '${dir.path}/ficha.db';
      File(destino).writeAsStringSync('ANTIGO');
      File('$destino-wal').writeAsStringSync('wal');
      await trocarComRollback(destino: destino, novos: utf8.encode('NOVO'), fechar: () async {}, reabrir: () async {});
      expect(File(destino).readAsStringSync(), 'NOVO');
      expect(File('$destino.antes-restauracao').readAsStringSync(), 'ANTIGO');
      expect(File('$destino-wal').existsSync(), isFalse);
    });
  });
}
