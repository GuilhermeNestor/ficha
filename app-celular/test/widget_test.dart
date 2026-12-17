// Testes de unidade que rodam com `flutter test` (sem aparelho).
// As verificações do banco SQLite ficam em teste_dart/ (sh teste_dart/rodar_todos.sh).
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';

import 'package:ficha_treino/backup.dart';
import 'package:ficha_treino/banco.dart';
import 'package:ficha_treino/ia_api.dart';

void main() {
  test('backup: ida e volta e corrupção detectada', () {
    final dados = empacotarBackup([
      EntradaBackup('manifesto.json', utf8.encode('{"app":"ficha-treino","versao":1}')),
      EntradaBackup('banco.db', [...ascii.encode('SQLite format 3'), ...List.filled(200, 0)]),
      EntradaBackup('fotos/foto_${'b' * 32}.jpg', [9, 9, 9]),
    ]);
    final lido = desempacotarBackup(dados);
    expect(lido.map((e) => e.nome), ['manifesto.json', 'banco.db', 'fotos/foto_${'b' * 32}.jpg']);
    expect(manifestoDoBackup(lido)['app'], 'ficha-treino');
    final ruim = dados.sublist(0)..[dados.length - 8] ^= 1;
    expect(() => desempacotarBackup(ruim), throwsFormatException);
    expect(() => desempacotarBackup(dados.sublist(0, dados.length - 3)), throwsFormatException);
  });

  test('backup: nomes fora do padrão são recusados', () {
    expect(() => empacotarBackup([EntradaBackup('../banco.db', [1])]), throwsArgumentError);
  });

  test('fichas do relógio: 40 e 40.0 são a mesma ficha, nomeLegado é descartado', () {
    Json f(num carga) => {
          'id': 'a', 'nome': 'A',
          'exercicios': [
            {'id': 'e', 'nome': 'E', 'series': 3, 'reps': 10, 'carga': carga, 'descanso': 60, 'nomeLegado': 'X'}
          ],
        };
    final x = fichaDoRelogio(f(40));
    expect((x['exercicios'] as List).first.containsKey('nomeLegado'), isFalse);
    expect(mesmaFicha(x, fichaDoRelogio(f(40.0))), isTrue);
    expect(mesmaFicha(x, fichaDoRelogio(f(42.5))), isFalse);
  });

  test('URL do Personal: só HTTPS (http só local e explícito)', () {
    expect(validarUrlIA('https://fp.exemplo.com'), isNull);
    expect(validarUrlIA('http://192.168.0.10:8080'), isNotNull);
    expect(validarUrlIA('http://fp.exemplo.com'), isNotNull);
    expect(validarUrlIA('http://localhost:8080', permitirHttpLocal: false), isNotNull);
    expect(validarUrlIA('http://localhost:8080', permitirHttpLocal: true), isNull);
    expect(validarUrlIA('http://10.0.2.2:8080', permitirHttpLocal: true), isNull);
    expect(validarUrlIA('ftp://x.com'), isNotNull);
    expect(validarUrlIA('lixo'), isNotNull);
  });

  test('gordura Jackson & Pollock exige as 7 dobras', () {
    final dobras = {for (final k in dobrasCutaneasMedidas.keys) k: 10};
    expect(gorduraJacksonPollock7(dobras, 'Masculino', 30), isNotNull);
    expect(gorduraJacksonPollock7({...dobras}..remove('coxa'), 'Masculino', 30), isNull);
    expect(gorduraJacksonPollock7(dobras, 'Outro', 30), isNull);
  });

  test('idade em anos completos', () {
    final nasc = DateTime(1990, 5, 20).millisecondsSinceEpoch;
    expect(idadeEm(nasc, DateTime(2026, 5, 19)), 35);
    expect(idadeEm(nasc, DateTime(2026, 5, 20)), 36);
  });
}
