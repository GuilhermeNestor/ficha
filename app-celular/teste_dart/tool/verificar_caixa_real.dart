// Importa no app um item de caixa gerado de verdade pelo servidor Node
// (e2e/semanal_e2e.js): o validador Dart precisa aceitar o que o JS validou.
// Uso: DBDIR=... ITEM=caixa_real.json dart --packages=packages.json verificar_caixa_real.dart
import 'dart:convert';
import 'dart:io';

import 'package:appcel/banco.dart';
import 'package:appcel/ia_auto.dart';

Future<void> main() async {
  var falhas = 0, total = 0;
  void confere(String n, bool ok, [Object? d]) {
    total++;
    if (!ok) {
      falhas++;
      print('FALHOU: $n ${d ?? ''}');
    }
  }

  final item = Json.from(jsonDecode(File(Platform.environment['ITEM']!).readAsStringSync()) as Map);
  final b = Banco.instancia;
  await b.database;
  confere('item novo é importado', await ServicoAutomatico.importarItem(item) == true);
  confere('segunda importação não duplica', await ServicoAutomatico.importarItem(item) == false);
  final av = (await b.listarAvaliacoes()).where((a) => a['tipo'] == 'semanal').toList();
  confere('uma avaliação semanal concluída', av.length == 1 && av.first['estado'] == 'concluida');
  final sugs = await b.listarSugestoes(avaliacaoId: item['id'] as String);
  confere('há sugestões (até 3) e uma é revisar_divisao',
      sugs.isNotEmpty && sugs.length <= 3 && sugs.any((x) => x['acao'] == 'revisar_divisao'), sugs.map((x) => x['acao']).toList());
  confere('revisão entregue marca a data da última revisão',
      (await b.ajuste('ia_ultima_revisao_divisao')) != null);
  print('$total verificações, $falhas falha(s).');
  exit(falhas == 0 ? 0 : 1);
}
