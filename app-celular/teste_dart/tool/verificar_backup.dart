// Backup completo e restauração (banco + fotos), com arquivo corrompido.
// Uso: sh rodar.sh tool/verificar_backup.dart
import 'dart:io';
import 'dart:typed_data';

import 'package:appcel/backup.dart';
import 'package:appcel/banco.dart';

int falhas = 0, total = 0;
void confere(String n, bool ok, [Object? d]) {
  total++;
  if (!ok) {
    falhas++;
    print('FALHOU: $n ${d ?? ''}');
  }
}

Future<bool> recusa(Future<void> Function() f) async {
  try {
    await f();
    return false;
  } on Object {
    return true;
  }
}

Map<String, dynamic> treino(String id, int inicio) => {
      'id': id, 'versao': 1, 'inicio': inicio, 'fim': inicio + 60000, 'duracaoMs': 60000,
      'fichaId': 'peito', 'fichaNome': 'PEITO', 'seriesConcluidas': 1, 'exerciciosConcluidos': 0,
      'cargas': [{'exercicioId': 'peito_ex_1', 'exercicioNome': 'SUPINO RETO', 'ultimaCarga': 40}],
      'seriesRealizadas': [
        {'exercicioId': 'peito_ex_1', 'exercicioNome': 'SUPINO RETO', 'serie': 1, 'meta': 10,
         'repeticoes': 10, 'carga': 40, 'fim': inicio + 60000, 'motivo': 'coroa'}
      ],
    };

Future<void> main() async {
  // Formato puro.
  final p = empacotarBackup([
    EntradaBackup('manifesto.json', '{"app":"ficha-treino","versao":1}'.codeUnits),
    EntradaBackup('banco.db', [...'SQLite format 3'.codeUnits, ...List.filled(200, 0)]),
  ]);
  confere('ida e volta', desempacotarBackup(p).length == 2);
  final truncado = Uint8List.sublistView(p, 0, p.length - 10);
  confere('truncado recusado', await recusa(() async => desempacotarBackup(truncado)));
  final trocado = Uint8List.fromList(p)..[p.length - 20] ^= 1;
  confere('byte trocado recusado', await recusa(() async => desempacotarBackup(trocado)));
  confere('nome perigoso recusado', await recusa(() async =>
      empacotarBackup([EntradaBackup('../../x', [1])])));

  // Backup real.
  final b = Banco.instancia;
  await b.salvarResultado(treino('t1', 1800000000000));
  await b.salvarResultado(treino('t2', 1800000100000));
  final foto = await b.arquivoFoto('foto_${'a' * 32}.jpg');
  await foto.writeAsBytes([1, 2, 3, 4]);
  final arquivo = await Backup.instancia.criar();
  final m = await Backup.instancia.conferir(arquivo.path);
  confere('manifesto conta treinos e fotos', m['treinos'] == 2 && m['fotos'] == 1, m);

  // Depois do backup o celular "perde" dados.
  final db = await b.database;
  await db.delete('resultados');
  await b.salvarResultado(treino('depois', 1800000200000));
  await foto.delete();

  // Arquivo corrompido não mexe em nada.
  final ruim = File('${arquivo.path}.ruim');
  final bytes = await arquivo.readAsBytes();
  await ruim.writeAsBytes(Uint8List.fromList(bytes)..[bytes.length ~/ 2] ^= 0xff);
  confere('restaurar corrompido falha', await recusa(() => Backup.instancia.restaurar(ruim.path)));
  confere('e o banco atual continua igual',
      (await b.listarResultados()).map((r) => r['id']).toList().join() == 'depois');

  // Restaura.
  final r = await Backup.instancia.restaurar(arquivo.path);
  final ids = (await b.listarResultados()).map((x) => x['id']).toSet();
  confere('histórico voltou', ids.containsAll({'t1', 't2'}) && !ids.contains('depois'), ids);
  confere('foto voltou', await foto.exists() && (await foto.readAsBytes()).length == 4);
  confere('fotos restauradas contadas', r['fotosRestauradas'] == 1, r);
  confere('cópia do banco anterior guardada',
      await File('${await b.caminhoBanco()}.antes-restauracao').exists());
  // Reenvio de um treino já restaurado continua sem duplicar.
  await b.salvarResultado(treino('t1', 1800000000000));
  confere('reenvio após restaurar não duplica', (await b.listarResultados()).length == 2);

  print('$total verificações, $falhas falha(s).');
  if (falhas > 0) throw StateError('falhou');
}
