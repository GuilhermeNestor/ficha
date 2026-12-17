// Recebe uma gravação do relógio num banco NOVO e noutro migrado: antes falhava com "no such table: gravacoes".
import 'dart:convert';
import 'package:appcel/banco.dart';
import 'package:appcel/gravacoes.dart';

int falhas = 0, total = 0;
void confere(String n, bool ok, [Object? d]) { total++; if (!ok) { falhas++; print('FALHOU: $n ${d ?? ''}'); } }

Future<void> main() async {
  final g = {
    'versao': 1, 'id': 'coleta_t1', 'unidade': 'cm/s2', 'exercicioNome': 'SUPINO', 'exercicioId': 'e1',
    'fichaNome': 'PEITO', 'detector': 'x', 'inicio': 1700000000000,
    'amostras': [[0, 1, 2, 3], [20, 1, 2, 3], [40, 1, 2, 3]], 'eventos': [{'tipo': 'rep', 't': 100}], 'repsReais': 1,
  };
  final texto = jsonEncode(g);
  final partes = <Map<String, Object?>>[];
  final total1 = (texto.length + 1023) ~/ 1024;
  for (var i = 0; i < total1; i++) {
    partes.add({'id': 'coleta_t1', 'hash': checksumGravacao(texto), 'indice': i, 'total': total1, 'tamanho': texto.length,
      'conteudo': texto.substring(i * 1024, (i + 1) * 1024 > texto.length ? texto.length : (i + 1) * 1024)});
  }
  Map r = {};
  for (final p in partes) { r = await Gravacoes.instancia.receberParte(p); }
  confere('gravação completa foi persistida num banco novo', r['persistido'] == true, r);
  r = await Gravacoes.instancia.receberParte(partes.first);
  confere('reenviar o mesmo bloco não duplica', r['persistido'] == true && (await Gravacoes.instancia.listar()).length == 1);
  print('$total verificações, $falhas falha(s).');
}
