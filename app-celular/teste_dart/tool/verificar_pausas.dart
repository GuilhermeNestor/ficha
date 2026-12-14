import 'package:appcel/banco.dart';

Future<void> main() async {
  final b = Banco.instancia;
  final treino = <String, dynamic>{
    'id': 'reenvio_pausa',
    'versao': 1,
    'inicio': 1800000000000,
    'fim': 1800000035000,
    'duracaoMs': 35000,
    'fichaId': 'a',
    'fichaNome': 'Costas',
    'seriesConcluidas': 1,
    'exerciciosConcluidos': 1,
    'cargas': [
      {'exercicioId': 'e', 'exercicioNome': 'Remada', 'ultimaCarga': 30}
    ],
    'seriesRealizadas': [
      {'exercicioId': 'e', 'exercicioNome': 'Remada', 'serie': 1, 'meta': 8,
       'repeticoes': 4, 'carga': 30, 'fim': 1800000035000, 'motivo': 'coroa'}
    ]
  };
  await b.salvarResultado(treino);
  if ((await b.listarResultados()).single['duracaoMs'] != 35000) {
    throw StateError('Duração sem pausas alterada');
  }
  final atualizado = {...treino, 'pausaMs': 30000};
  for (var i = 0; i < 2; i++) {
    final ack = await b.salvarResultado(atualizado);
    if (ack['seriesPersistidas'] != 1 ||
        (await b.listarResultados()).single['duracaoMs'] != 5000) {
      throw StateError('Falha ao reenviar com pausa');
    }
  }
  for (final ms in [-1, 36000, 1000]) {
    try {
      await b.salvarResultado({...treino, 'pausaMs': ms});
    } on Exception {
      continue;
    }
    throw StateError('Aceitou pausa inválida ou divergente: $ms');
  }
  print('Pausa, reenvio e duração validados.');
}
