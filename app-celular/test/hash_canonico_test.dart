import 'dart:convert';
import 'dart:io';

import 'package:ficha_treino/hash_canonico.dart';
import 'package:flutter_test/flutter_test.dart';

// Valores esperados gerados pelo próprio servidor (servidor/src/historico.js) a partir de
// servidor/test/fixtures/historico_lotes.json. Se o servidor mudar o hash, este teste quebra de propósito.
void main() {
  final ouro = jsonDecode(File('test/fixtures/hashes_servidor.json').readAsStringSync()) as Map<String, dynamic>;
  final lote = (jsonDecode(File('test/fixtures/lote_historico.json').readAsStringSync()) as Map).cast<String, dynamic>();

  test('SHA-256 puro Dart confere com o padrão', () {
    expect(sha256Hex(utf8.encode('abc')), ouro['abc']);
    expect(sha256Hex(utf8.encode('')), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex(utf8.encode('a' * 1000)), '41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3');
  });

  test('hash das sessões é idêntico ao do servidor', () {
    final esperado = (ouro['sessoes'] as Map).cast<String, String>();
    for (final s in (lote['sessoes'] as List).cast<Map<String, dynamic>>()) {
      expect(hashSessaoEnviada(s), esperado[s['id']], reason: 'sessão ${s['id']}');
    }
  });

  test('hash das versões de ficha e das medidas é idêntico ao do servidor', () {
    final ev = (ouro['versoes'] as Map).cast<String, String>();
    for (final v in (lote['fichasVersoes'] as List).cast<Map<String, dynamic>>()) {
      expect(hashVersaoFicha(v['ficha']), ev['${v['fichaId']}:${v['desde']}']);
    }
    final em = (ouro['medidas'] as Map).cast<String, String>();
    for (final m in (lote['medidas'] as List).cast<Map<String, dynamic>>()) {
      expect(hashMedida(m), em[m['id']]);
    }
  });

  test('sugestão e casos de borda do JSON canônico (22.0, unicode, 1e21, aspas)', () {
    final g = ouro['sugestao'] as Map<String, dynamic>;
    final e = (g['entrada'] as List);
    expect(hashSugestao({'estado': e[0], 'decididoEm': e[1], 'acao': e[2]}), g['hash']);
    final extras = (ouro['extras'] as List).cast<Map<String, dynamic>>();
    final entradas = <Object?>[
      {'a': 1.5, 'b': [3, {'z': 1, 'y': 'ç ã é \u{1F600}'}], 'c': null, 'd': -0.1, 'e': 1e21, 'f': 0.000001, 'g': 22.0},
      [1, 'a', null, true],
      'texto "aspas" \\ \n',
    ];
    for (var i = 0; i < entradas.length; i++) {
      expect(canonico(entradas[i]), extras[i]['canonico'], reason: 'canônico #$i');
      expect(hashDe(entradas[i]), extras[i]['hash'], reason: 'hash #$i');
    }
  });
}
