// Perfil+peso atômicos, ficha da IA sem duplicar, histórico filtrado no SQLite.
import 'dart:convert';
import 'package:appcel/banco.dart';

int falhas = 0, total = 0;
void confere(String n, bool ok, [Object? d]) { total++; if (!ok) { falhas++; print('FALHOU: $n ${d ?? ''}'); } }

Map<String, dynamic> perfil(String nome) => {
  'nome': nome, 'nascimento': DateTime(1990, 5, 20).millisecondsSinceEpoch, 'alturaCm': 180,
  'objetivo': 'Hipertrofia', 'nivel': 'Intermediário', 'diasPorSemana': 3,
};

Future<void> main() async {
  final b = Banco.instancia;
  final db = await b.database;

  // --- perfil + peso ---
  await b.salvarPerfilComMedida(perfil('Antes'), {'data': 1700000000000, 'pesoKg': 80.0});
  confere('perfil e peso salvos juntos', (await b.obterPerfil())!['nome'] == 'Antes' && (await b.listarMedidas()).length == 1);
  var recusou = false;
  try { await b.salvarPerfilComMedida(perfil('Depois'), {'data': 1700100000000, 'pesoKg': 5.0}); } catch (_) { recusou = true; }
  confere('peso inválido: erro', recusou);
  confere('peso inválido: perfil NÃO foi alterado', (await b.obterPerfil())!['nome'] == 'Antes');
  confere('peso inválido: nenhuma medida nova', (await b.listarMedidas()).length == 1);

  // --- ficha da IA sem duplicar ---
  final rascunho = {'nome': 'Ficha IA', 'exercicios': [
    {'nome': 'Supino', 'series': 3, 'repsMin': 8, 'repsMax': 12, 'descansoS': 60, 'rirAlvo': 2, 'musculoPrincipal': 'peito'}]};
  final antes = (await b.listarFichas()).length;
  final f1 = await b.confirmarFichaDoRascunho(Map<String, dynamic>.from(jsonDecode(jsonEncode(rascunho)) as Map), origem: 'av_1:0');
  final f2 = await b.confirmarFichaDoRascunho(Map<String, dynamic>.from(jsonDecode(jsonEncode(rascunho)) as Map), origem: 'av_1:0');
  confere('mesma origem devolve a mesma ficha', f1['id'] == f2['id']);
  confere('só uma ficha foi criada', (await b.listarFichas()).length == antes + 1);
  confere('a tela consegue saber que já foi adicionada', await b.fichaDoRascunhoJaAdicionada('av_1:0') && !await b.fichaDoRascunhoJaAdicionada('av_1:1'));
  final f3 = await b.confirmarFichaDoRascunho(Map<String, dynamic>.from(jsonDecode(jsonEncode(rascunho)) as Map), origem: 'av_1:1');
  confere('outra ficha do rascunho cria outra', f3['id'] != f1['id'] && (await b.listarFichas()).length == antes + 2);
  final planos = await db.query('planos_exercicio', where: 'ficha_id = ?', whereArgs: [f1['id']]);
  confere('planos não duplicados', planos.length == 1);

  // --- histórico filtrado no banco ---
  for (var i = 0; i < 30; i++) {
    await db.insert('resultados', {'id': 'r$i', 'inicio': 1000 + i, 'conteudo': jsonEncode({'id': 'r$i', 'inicio': 1000 + i})});
  }
  confere('desdeMs filtra no SQL', (await b.listarResultados(desdeMs: 1020)).length == 10);
  confere('limite', (await b.listarResultados(limite: 5)).length == 5 && (await b.listarResultados(limite: 5)).first['id'] == 'r29');
  confere('primeiro treino sem carregar tudo', await b.primeiroTreinoMs() == 1000);
  print('$total verificações, $falhas falha(s).');
}
