// Mesma tabela de casos do servidor (test/fixtures/evidencias_casos.json):
// o validador do app precisa aceitar/recusar exatamente o mesmo.
import 'dart:convert';
import 'dart:io';

import 'package:appcel/ia_nucleo.dart';

void main() {
  final dir = Platform.environment['FIXTURES'] ?? 'teste_dart/fixtures';
  final pedido = jsonDecode(File('$dir/semanal_pedido.json').readAsStringSync()) as Map<String, dynamic>;
  final casos = jsonDecode(File('$dir/evidencias_casos.json').readAsStringSync()) as List;
  var falhas = 0;
  for (final c in casos) {
    String? erro;
    try {
      ValidacaoIA.validarResposta(jsonDecode(jsonEncode(c['resposta'])), jsonDecode(jsonEncode(pedido)) as Map<String, dynamic>);
    } on RespostaInvalida catch (e) {
      erro = e.toString();
    }
    final ok = (c['valida'] == true) == (erro == null);
    if (!ok) { falhas++; print('FALHOU: ${c['nome']} -> $erro'); }
  }
  print('${casos.length} verificações, $falhas falha(s).');
  exit(falhas == 0 ? 0 : 1);
}
