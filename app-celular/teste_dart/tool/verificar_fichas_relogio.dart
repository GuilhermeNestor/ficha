// Recuperar fichas do relógio quando o celular foi reinstalado.
// Uso: sh rodar.sh tool/verificar_fichas_relogio.dart
import 'dart:convert';
import 'package:appcel/banco.dart';

int falhas = 0, total = 0;
void confere(String n, bool ok, [Object? d]) {
  total++;
  if (!ok) {
    falhas++;
    print('FALHOU: $n ${d ?? ''}');
  }
}

Map<String, dynamic> ficha(String id, String nome, {num carga = 50}) => {
      'id': id,
      'nome': nome,
      'exercicios': [
        {'id': '${id}_1', 'nome': 'REMADA', 'series': 3, 'reps': 8, 'carga': carga, 'descanso': 90, 'nomeLegado': 'X'}
      ],
    };

Future<void> main() async {
  final b = Banco.instancia;
  final inicial = await b.exportarFichas();
  final revInicial = inicial['revisao'] as int;
  final idsIniciais = (inicial['fichas'] as List).map((f) => f['id']).toSet();

  // Relógio atrás: nada muda.
  var n = await b.mesclarFichasDoRelogio({'versao': 1, 'revisao': 0, 'fichas': [ficha('velha', 'VELHA')]});
  confere('relógio atrás não grava', n == 0 && (await b.exportarFichas())['revisao'] == revInicial);

  // Relógio à frente (celular reinstalado): recupera e passa a revisão.
  final pacoteRelogio = jsonDecode(jsonEncode({
    'versao': 1,
    'revisao': 12,
    'fichas': [ficha('minha', 'MINHA A'), ficha('peito', 'PEITO DO RELÓGIO', carga: 42.5)],
  })) as Map<String, dynamic>;
  n = await b.mesclarFichasDoRelogio(pacoteRelogio);
  final depois = await b.exportarFichas();
  final porId = {for (final f in depois['fichas'] as List) f['id']: f};
  confere('gravou as duas', n == 2, n);
  confere('revisão acima do relógio', (depois['revisao'] as int) > 12, depois['revisao']);
  confere('ficha só do relógio entrou', porId['minha']?['nome'] == 'MINHA A');
  confere('mesmo ID: vale o relógio', porId['peito']?['nome'] == 'PEITO DO RELÓGIO');
  confere('fichas só do celular continuam', idsIniciais.every(porId.containsKey));
  confere('nomeLegado não vai para o celular',
      !(porId['minha']!['exercicios'][0] as Map).containsKey('nomeLegado'));

  // Repetir a mesma sincronização é inofensivo.
  final rev = depois['revisao'];
  n = await b.mesclarFichasDoRelogio(pacoteRelogio);
  confere('repetir não grava de novo', n == 0 && (await b.exportarFichas())['revisao'] == rev);

  // Mesma revisão e conteúdo igual com número 50 vs 50.0: não é conflito.
  final igual = jsonDecode(jsonEncode(await b.exportarFichas())) as Map<String, dynamic>;
  for (final f in igual['fichas'] as List) {
    for (final e in f['exercicios'] as List) {
      e['carga'] = (e['carga'] as num).toDouble();
    }
  }
  confere('50 e 50.0 são iguais', await b.mesclarFichasDoRelogio(igual) == 0);

  // Pacote inválido não altera nada.
  var recusou = false;
  try {
    await b.mesclarFichasDoRelogio({'versao': 1, 'revisao': 99, 'fichas': [{'id': 'x', 'nome': 'X', 'exercicios': []}]});
  } on Exception {
    recusou = true;
  }
  confere('pacote inválido recusado', recusou && (await b.exportarFichas())['revisao'] == rev);

  confere('mesmaFicha ignora campos extras do relógio',
      mesmaFicha(fichaDoRelogio(ficha('a', 'A')), fichaDoRelogio(ficha('a', 'A', carga: 50.0))));
  print('$total verificações, $falhas falha(s).');
  if (falhas > 0) throw StateError('falhou');
}
