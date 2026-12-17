// Importação da caixa do Personal: atômica e recupera avaliação interrompida.
// Uso: sh rodar.sh tool/verificar_importacao_ia.dart
import 'package:appcel/banco.dart';

int falhas = 0, total = 0;
void confere(String n, bool ok, [Object? d]) {
  total++;
  if (!ok) {
    falhas++;
    print('FALHOU: $n ${d ?? ''}');
  }
}

Future<void> main() async {
  final b = Banco.instancia;
  final pedido = <String, dynamic>{'avaliacaoId': 'av_1', 'tipo': 'revisao'};
  final resposta = <String, dynamic>{
    'resumo': 'ok',
    'sugestoes': [
      {'id': 's1', 'tipo': 'manter'}
    ],
  };

  // Estado deixado por uma versão antiga interrompida: criada e não concluída.
  await b.criarAvaliacao(id: 'av_1', tipo: 'revisao', pedido: pedido, demonstracao: false);
  confere('começa pendente', (await b.obterAvaliacao('av_1'))!['estado'] == 'pendente');

  final primeira = await b.importarAvaliacaoConcluida(
      id: 'av_1', tipo: 'revisao', pedido: pedido, resposta: resposta);
  confere('pendente interrompida é concluída', primeira && (await b.obterAvaliacao('av_1'))!['estado'] == 'concluida');
  confere('sugestão criada', (await b.listarSugestoes(avaliacaoId: 'av_1')).length == 1);

  final segunda = await b.importarAvaliacaoConcluida(
      id: 'av_1', tipo: 'revisao', pedido: pedido, resposta: resposta);
  confere('reimportar não duplica', !segunda && (await b.listarSugestoes(avaliacaoId: 'av_1')).length == 1);

  final nova = await b.importarAvaliacaoConcluida(
      id: 'av_2', tipo: 'revisao', pedido: {...pedido, 'avaliacaoId': 'av_2'}, resposta: resposta);
  confere('nova entra concluída de uma vez', nova && (await b.obterAvaliacao('av_2'))!['estado'] == 'concluida');

  print('$total verificações, $falhas falha(s).');
  if (falhas > 0) throw StateError('falhou');
}
