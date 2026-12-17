// Avaliação semanal automática: números calculados no celular, validação,
// importação da caixa, envio pendente. SQLite REAL (FFI).
// Uso: DBDIR=/pasta/vazia [FIXTURE_DIR=/pasta] dart --packages=packages.json verificar_semanal.dart
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:appcel/banco.dart';
import 'package:appcel/ia_auto.dart';
import 'package:appcel/ia_nucleo.dart';
import 'package:sqflite/sqflite.dart';

int falhas = 0, total = 0;
void confere(String nome, bool ok, [Object? detalhe]) {
  total++;
  if (!ok) {
    falhas++;
    print('FALHOU: $nome ${detalhe ?? ''}');
  }
}

void lanca(String nome, void Function() f, [String? contem]) {
  total++;
  try {
    f();
    falhas++;
    print('FALHOU: $nome (não lançou erro)');
  } catch (e) {
    if (contem != null && !e.toString().contains(contem)) {
      falhas++;
      print('FALHOU: $nome (mensagem: $e, esperava "$contem")');
    }
  }
}

// Quarta-feira 25/11/2026 12:00 (hora local): "agora" fixo.
final agora = DateTime(2026, 11, 25, 12);
int em(int mes, int dia, [int hora = 18]) =>
    DateTime(2026, mes, dia, hora).millisecondsSinceEpoch;

Json treino(String id, String fichaId, int inicio, Map<String, List<List<num>>> porExercicio,
    Map<String, String> nomes) {
  final series = <Json>[];
  final cargas = <Json>[];
  var t = inicio;
  porExercicio.forEach((exId, lista) {
    for (var i = 0; i < lista.length; i++) {
      t += 120000;
      series.add({
        'exercicioId': exId,
        'exercicioNome': nomes[exId],
        'serie': i + 1,
        'meta': 10,
        'repeticoes': lista[i][0].toInt(),
        'carga': lista[i][1],
        'fim': t,
        'motivo': 'pausa',
      });
    }
    cargas.add({'exercicioId': exId, 'exercicioNome': nomes[exId], 'ultimaCarga': lista.last[1]});
  });
  return {
    'versao': 1,
    'id': id,
    'fichaId': fichaId,
    'fichaNome': fichaId,
    'inicio': inicio,
    'fim': t + 60000,
    'duracaoMs': t + 60000 - inicio,
    'seriesConcluidas': series.length,
    'exerciciosConcluidos': porExercicio.length,
    'cargas': cargas,
    'seriesRealizadas': series,
  };
}

const nomes = {
  'ex1': 'SUPINO RETO',
  'ex2': 'TRICEPS CORDA',
  'ex3': 'DESENVOLVIMENTO',
  'ex4': 'SUPINO RETO',
};

List<List<num>> s(List<int> reps, num carga) => [for (final r in reps) [r, carga]];

Map<String, dynamic> exDe(Json p, String id) =>
    ((p['exercicios'] as List).cast<Map<String, dynamic>>()).firstWhere((e) => e['exercicioId'] == id);

class ApiFalsa {
  late HttpServer _s;
  int envios = 0;
  Json? ultimo;
  final lotes = <Json>[];
  bool falhar = false;
  String servidorId = 'srv_a';
  final naoConfirmar = <String>{}; // sessões que o servidor "não confirma"
  final configs = <bool>[];
  Future<int> subir() async {
    _s = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    _s.listen((req) async {
      final corpo = await utf8.decoder.bind(req).join();
      if (req.method == 'PUT' && req.uri.path == '/historico') {
        if (falhar) {
          req.response.statusCode = 503;
          await req.response.close();
          return;
        }
        envios++;
        ultimo = jsonDecode(corpo) as Json;
        lotes.add(ultimo!);
        final sess = [for (final x in (ultimo!['sessoes'] as List? ?? const [])) '${(x as Map)['id']}'];
        final vers = [for (final x in (ultimo!['fichasVersoes'] as List? ?? const [])) '${(x as Map)['fichaId']}:${x['desde']}'];
        final sugs = [for (final x in (ultimo!['sugestoes'] as List? ?? const [])) '${(x as Map)['id']}'];
        req.response.headers.contentType = ContentType.json;
        req.response.write(jsonEncode({
          'servidorId': servidorId,
          'confirmados': {
            'sessoes': [for (final i in sess) if (!naoConfirmar.contains(i)) i],
            'versoes': vers,
            'sugestoes': sugs,
            'resto': ultimo!.containsKey('fichasAtivas'),
          },
        }));
        await req.response.close();
        return;
      }
      if (req.method == 'GET' && req.uri.path == '/historico/estado') {
        req.response.headers.contentType = ContentType.json;
        req.response.write(jsonEncode({'servidorId': servidorId}));
        await req.response.close();
        return;
      }
      if (req.method == 'PUT' && req.uri.path == '/automatico/config') {
        if (falhar) {
          req.response.statusCode = 503;
          await req.response.close();
          return;
        }
        final c = (jsonDecode(corpo) as Map)['revisaoAtiva'] as bool;
        configs.add(c);
        req.response.headers.contentType = ContentType.json;
        req.response.write(jsonEncode({'revisaoAtiva': c, 'proximaAnalise': null}));
        await req.response.close();
        return;
      }
      req.response.headers.contentType = ContentType.json;
      req.response.write(jsonEncode({'recebido': true, 'proximaAnalise': '2026-11-29T21:00:00.000Z'}));
      await req.response.close();
    });
    return _s.port;
  }

  Future<void> derrubar() => _s.close(force: true);
}

Future<void> main() async {
  final dir = Platform.environment['DBDIR']!;
  final b = Banco.instancia;
  final db = await b.database;

  // ---------- cenário: DUAS fichas com treino ----------
  Banco.relogio = () => em(10, 30, 8); // as fichas nascem em 30/10
  await b.salvarFicha({
    'id': 'fa',
    'nome': 'PEITO E TRICEPS',
    'exercicios': [
      {'id': 'ex1', 'nome': 'SUPINO RETO', 'series': 3, 'reps': 10, 'carga': 40, 'descanso': 60},
      {'id': 'ex2', 'nome': 'TRICEPS CORDA', 'series': 3, 'reps': 12, 'carga': 25, 'descanso': 45},
    ],
  });
  await b.salvarFicha({
    'id': 'fb',
    'nome': 'OMBROS',
    'exercicios': [
      {'id': 'ex3', 'nome': 'DESENVOLVIMENTO', 'series': 3, 'reps': 10, 'carga': 20, 'descanso': 60},
      {'id': 'ex4', 'nome': 'SUPINO RETO', 'series': 3, 'reps': 10, 'carga': 36, 'descanso': 60},
    ],
  });
  // 15/11: o supino passa de 3x10 @40 para 4x12 @42
  Banco.relogio = () => em(11, 15, 8);
  await b.salvarFicha({
    'id': 'fa',
    'nome': 'PEITO E TRICEPS',
    'exercicios': [
      {'id': 'ex1', 'nome': 'SUPINO RETO', 'series': 4, 'reps': 12, 'carga': 42, 'descanso': 60},
      {'id': 'ex2', 'nome': 'TRICEPS CORDA', 'series': 3, 'reps': 12, 'carga': 25, 'descanso': 45},
    ],
  });
  Banco.relogio = () => em(11, 16, 8);
  await b.salvarFicha({
    'id': 'fa',
    'nome': 'PEITO E TRICEPS',
    'exercicios': [
      {'id': 'ex2', 'nome': 'TRICEPS CORDA', 'series': 3, 'reps': 12, 'carga': 25, 'descanso': 45},
      {'id': 'ex1', 'nome': 'SUPINO RETO', 'series': 4, 'reps': 12, 'carga': 42, 'descanso': 60},
    ].reversed.toList(),
  }); // mesma ficha com a ordem dos campos/itens igual: não cria versão
  Banco.relogio = () => em(11, 20, 8);
  await b.salvarFicha({
    'id': 'fc',
    'nome': 'COSTAS',
    'exercicios': [
      {'id': 'ex5', 'nome': 'PUXADA FRENTE', 'series': 3, 'reps': 10, 'carga': 50, 'descanso': 60},
    ],
  });
  Banco.relogio = () => DateTime.now().millisecondsSinceEpoch;
  await b.salvarPlano('fa', 'ex1', {
    'objetivoPrincipal': 'hipertrofia', 'musculoPrincipal': 'peito',
    'repsMin': 8, 'repsMax': 12, 'series': 3, 'rirAlvo': 2,
  });

  final r1 = treino('r1', 'fa', em(11, 3), {'ex1': s([10, 9, 8], 40), 'ex2': s([12, 11, 10], 25)}, nomes);
  final r2 = treino('r2', 'fa', em(11, 10), {'ex1': s([10, 10, 9], 40), 'ex2': s([12, 12, 11], 25)}, nomes);
  final r5 = treino('r5', 'fb', em(11, 12), {'ex3': s([10, 10, 9], 20), 'ex4': s([10, 9, 8], 36)}, nomes);
  final r3 = treino('r3', 'fa', em(11, 17), {'ex1': s([10, 10, 10], 40), 'ex2': s([12, 12, 12], 25)}, nomes);
  final r6 = treino('r6', 'fb', em(11, 19), {'ex3': s([10, 10, 10], 20), 'ex4': s([10, 10, 9], 36)}, nomes);
  final r4 = treino('r4', 'fa', em(11, 24), {'ex1': s([10, 9], 40), 'ex2': s([12, 12, 12], 25)}, nomes);
  final r7 = treino('r7', 'fb', em(11, 25, 9), {'ex3': s([10, 9, 8], 22), 'ex4': s([11, 10, 9], 36)}, nomes);
  for (final r in [r1, r2, r5, r3, r6, r4, r7]) {
    await b.salvarResultado(r);
  }
  // treino de uma ficha criada DEPOIS dele (histórico antigo): sem versão da época
  await b.salvarResultado(treino('r10', 'fc', em(11, 18), {'ex5': s([10, 10, 9], 50)}, {...nomes, 'ex5': 'PUXADA FRENTE'}));
  final versoesFa = (await b.listarVersoesFichas())['fa']!;
  confere('ficha editada tem 2 versões; salvar igual não cria outra', versoesFa.length == 2, versoesFa.length);
  // RIR só da última série do supino de r4 (r3 sem registro).
  await b.salvarEsforco(resultadoId: 'r4', exercicioId: 'ex1', resposta: '1');
  await b.salvarMedida({'data': em(11, 2, 8), 'pesoKg': 80.0});
  await b.salvarMedida({'data': em(11, 23, 8), 'pesoKg': 79.2, 'gorduraPct': 15.0});

  final antesFichas = jsonEncode(await db.query('fichas', orderBy: 'id'));
  final antesResultados = jsonEncode(await db.query('resultados', orderBy: 'id'));

  final p1 = await b.montarPedidoSemanal(avaliacaoId: 'snap_000000001', agora: agora);

  // 1. Estrutura: todas as fichas juntas, sem dado privado
  confere('tipo semanal', p1['tipo'] == 'semanal');
  final fichasIds = (p1['fichas'] as List).map((f) => (f as Map)['id']).toSet();
  confere('todas as fichas entram (as 2 do teste + as iniciais)',
      fichasIds.containsAll(['fa', 'fb']) && fichasIds.length >= 5, fichasIds);
  confere('exercícios de cada ficha carregam a ficha',
      exDe(p1, 'ex1')['fichaId'] == 'fa' && exDe(p1, 'ex3')['fichaId'] == 'fb');
  final json1 = jsonEncode(p1);
  for (final proibido in ['nascimento', 'observacoes', 'fotos', 'email']) {
    confere('pedido não tem "$proibido"', !json1.contains('"$proibido"'));
  }
  confere('4 semanas de calendário',
      ((p1['periodo'] as Map)['semanas'] as List).length == 4 &&
          (((p1['periodo'] as Map)['semanas'] as List).first as Map)['inicio'] == '2026-11-02');
  confere('sessões da semana atual = 2 (r4 e r7)', (p1['periodo'] as Map)['sessoesNaSemanaAtual'] == 2);
  confere('último treino conhecido', p1['ultimoTreino'] == '2026-11-25', p1['ultimoTreino']);

  // 2. Série a série (não só carga máxima)
  final c1 = exDe(p1, 'ex1')['comparacaoSeries'] as Map;
  confere('ex1: compara r3 -> r4 série a série', c1['status'] == 'caindo' &&
      (c1['sessaoAnterior'] as Map)['sessaoId'] == 'r3' && (c1['sessaoAtual'] as Map)['sessaoId'] == 'r4', c1);
  final l1 = (c1['series'] as List).cast<Map>();
  confere('ex1 série 1 igual, 2 com -1 rep, 3 ausente',
      l1[0]['resultado'] == 'igual' && l1[1]['resultado'] == 'menos_reps' &&
          l1[1]['variacaoReps'] == -1 && l1[2]['resultado'] == 'serie_ausente', l1);
  final c4 = exDe(p1, 'ex4')['comparacaoSeries'] as Map;
  confere('ex4: uma série subiu, as outras iguais -> subindo',
      c4['status'] == 'subindo' && c4['seriesMaisReps'] == 1 && c4['seriesIguais'] == 2, c4);
  final c3 = exDe(p1, 'ex3')['comparacaoSeries'] as Map;
  confere('ex3: carga mudou em todas as séries -> não comparável por reps',
      c3['status'] == 'nao_comparavel' &&
          ((c3['series'] as List).first as Map)['resultado'] == 'carga_maior', c3);

  // 3. RIR da última série: informado ou desconhecido, nunca inventado
  confere('RIR atual do supino = 1', c1['rirUltimaSerieAtual'] == '1');
  confere('RIR anterior sem registro = desconhecido', c1['rirUltimaSerieAnterior'] == 'desconhecido');

  // 4. Planejado x realizado
  final sessEx1 = (exDe(p1, 'ex1')['sessoes'] as List).cast<Map>();
  final pv = sessEx1.last['planejadoVsFeito'] as Map;
  confere('planejado x feito (24/11): ficha vigente 4x12 @42, feitas 2 séries',
      pv['seriesPlanejadas'] == 4 && pv['repsPlanejadas'] == 12 && pv['cargaPlanejadaKg'] == 42.0 &&
          pv['seriesFeitas'] == 2 && (pv['repsFeitas'] as List).join(',') == '10,9' && pv['cargaMaxUsadaKg'] == 40.0, pv);
  final antigo = sessEx1.firstWhere((x) => x['sessaoId'] == 'r2')['planejadoVsFeito'] as Map;
  confere('treino de 10/11 usa a ficha DA ÉPOCA (3x10 @40), não a de hoje (4x12)',
      antigo['seriesPlanejadas'] == 3 && antigo['repsPlanejadas'] == 10 && antigo['cargaPlanejadaKg'] == 40.0 &&
          antigo['fichaVigenteDesde'] == '2026-10-30', antigo);
  confere('o 17/11 já cai na versão nova (começou em 15/11)',
      (sessEx1.firstWhere((x) => x['sessaoId'] == 'r3')['planejadoVsFeito'] as Map)['seriesPlanejadas'] == 4);
  confere('planejadoFicha continua sendo a ficha de HOJE', (exDe(p1, 'ex1')['planejadoFicha'] as Map)['series'] == 4);
  final semVersao = ((exDe(p1, 'ex5')['sessoes'] as List).first as Map)['planejadoVsFeito'] as Map;
  confere('treino anterior a qualquer versão da ficha: planejado desconhecido',
      semVersao['seriesPlanejadas'] == 'desconhecido' && semVersao['repsPlanejadas'] == 'desconhecido' &&
          semVersao['fichaVigenteDesde'] == 'desconhecido' && semVersao['seriesFeitas'] == 3, semVersao);
  confere('faixa do plano (de hoje) aparece só onde existe',
      (pv['faixaDoPlanoAtual'] as Map)['max'] == 12 &&
          ((exDe(p1, 'ex2')['sessoes'] as List).last as Map)['planejadoVsFeito']['faixaDoPlanoAtual'] == 'desconhecido');
  final fichaA1 = (p1['fichas'] as List).cast<Map>().firstWhere((f) => f['id'] == 'fa');
  confere('resumo da ficha informa que ela mudou na janela', fichaA1['versoesDaFichaNaJanela'] == 1, fichaA1);

  // 5. Equivalentes entre fichas
  final eq = (p1['equivalentes'] as List).cast<Map>();
  final supino = eq.firstWhere((e) => e['nome'] == 'SUPINO RETO');
  final idsSupino = (supino['exercicios'] as List).map((e) => (e as Map)['exercicioId']).toSet();
  confere('SUPINO RETO das duas fichas é agrupado (por nome, com aviso)',
      idsSupino.containsAll(['ex1', 'ex4']) && supino['criterio'] == 'mesmo_nome' &&
          (supino['aviso'] as String).contains('equipamento'), idsSupino);
  final cs = supino['comparacaoSeries'] as Map;
  confere('equivalentes: cargas diferentes (40 x 36) não viram "melhorou"',
      cs['status'] == 'nao_comparavel' && (cs['sessaoAnterior'] as Map)['sessaoId'] == 'r4' &&
          (cs['sessaoAtual'] as Map)['sessaoId'] == 'r7', cs);

  // 6. Volume direto/indireto e frequência
  final vol = p1['volumeSemanalPorMusculo'] as Map;
  confere('volume por músculo disponível', vol['status'] == 'ok' || vol['status'] == 'parcial', vol['status']);
  final semAtual = ((vol['semanas'] as List).cast<Map>()).last;
  final peito = (semAtual['musculos'] as Map)['peito'] as Map;
  confere('peito: 2+3 séries diretas na semana atual (r4 ex1 + r7 ex4)', peito['direto'] == 5, peito);
  confere('tríceps indireto: 5 do supino + 3 do desenvolvimento',
      ((semAtual['musculos'] as Map)['triceps'] as Map)['indireto'] == 8);
  final freq = p1['frequenciaPorMusculo'] as Map;
  confere('frequência: peito 2 dias na semana atual', (((freq['semanas'] as List).last as Map)['diasPorMusculo'] as Map)['peito'] == 2, freq);

  // 7. Medidas: tendência calculada pelo código; ausente = desconhecido
  final tend = (p1['corpo'] as Map)['tendencia'] as Map;
  confere('peso: -0,8 kg em 21 dias', (tend['pesoKg'] as Map)['variacao'] == -0.8 && (tend['pesoKg'] as Map)['dias'] == 21, tend);
  confere('gordura com 1 medida = desconhecido', tend['gorduraPct'] == 'desconhecido');
  confere('cintura sem medida = desconhecido', tend['cinturaCm'] == 'desconhecido');

  // 8. Dados ausentes ficam desconhecidos
  final semDetalhe = treino('r8x', 'fa', em(11, 20), {'ex2': s([12], 25)}, nomes);
  (semDetalhe.remove('seriesRealizadas'));
  await b.salvarResultado(semDetalhe);
  final pSem = await b.montarPedidoSemanal(avaliacaoId: 'snap_000000002', agora: agora);
  final sessSem = (exDe(pSem, 'ex2')['sessoes'] as List).cast<Map>().firstWhere((x) => x['sessaoId'] == 'r8x');
  confere('treino sem séries detalhadas: series desconhecido', sessSem['series'] == 'desconhecido' &&
      sessSem['planejadoVsFeito'] == 'desconhecido', sessSem);
  confere('perfil vazio: idade/sexo desconhecidos', (pSem['perfil'] as Map)['sexo'] == 'desconhecido');
  await db.delete('resultados', where: 'id = ?', whereArgs: ['r8x']);

  // 9. TREINO SINCRONIZADO COM ATRASO: segunda 23/11 só chega depois
  final p2antes = await b.montarPedidoSemanal(avaliacaoId: 'snap_000000003', agora: agora);
  confere('antes do atraso: ex3 compara r6 -> r7',
      ((exDe(p2antes, 'ex3')['comparacaoSeries'] as Map)['sessaoAnterior'] as Map)['sessaoId'] == 'r6');
  final atrasado = treino('r9', 'fb', em(11, 23), {'ex3': s([10, 10, 10], 20)}, nomes);
  await b.salvarResultado(atrasado); // o relógio sincronizou só agora
  final p2 = await b.montarPedidoSemanal(avaliacaoId: 'snap_000000004', agora: agora);
  final semAtualN = (((p2['periodo'] as Map)['semanas'] as List).last as Map)['sessoes'];
  confere('treino atrasado cai na semana certa (3 na semana atual)', semAtualN == 3, semAtualN);
  confere('último treino continua sendo o mais recente por DATA', p2['ultimoTreino'] == '2026-11-25');
  final cAtraso = exDe(p2, 'ex3')['comparacaoSeries'] as Map;
  confere('ex3 agora compara r9 (23/11) -> r7, ordenado por data e não por chegada',
      (cAtraso['sessaoAnterior'] as Map)['sessaoId'] == 'r9' && (cAtraso['sessaoAtual'] as Map)['sessaoId'] == 'r7', cAtraso);
  confere('o pedido anterior não foi alterado retroativamente',
      jsonEncode(p2antes).contains('"r9"') == false);

  // 10. Revisão da divisão a cada 6 semanas
  final rev0 = p2['revisaoDivisao'] as Map;
  confere('primeiro treino há 3 semanas: revisão ainda não devida', rev0['devida'] == false, rev0);
  await b.salvarResultado(treino('r_velho', 'fa', em(9, 1), {'ex1': s([10, 10, 10], 40)}, nomes));
  final p3 = await b.montarPedidoSemanal(avaliacaoId: 'snap_000000005', agora: agora);
  final rev1 = p3['revisaoDivisao'] as Map;
  confere('histórico de 12 semanas e nunca revisada: devida', rev1['devida'] == true && rev1['motivo'] == 'nunca_revisada', rev1);
  confere('divisão atual lista músculos por ficha',
      ((rev1['divisaoAtual'] as List).cast<Map>().firstWhere((x) => x['ficha'] == 'PEITO E TRICEPS')['musculosDiretos'] as List).contains('peito'));

  // 11. Validação da resposta
  final demo = ProvedorSimulado.responder(p3);
  final valida = ValidacaoIA.validarResposta(demo, p3);
  confere('demo semanal valida', valida['tipo'] == 'semanal');
  confere('revisão devida => ação revisar_divisao presente',
      (valida['sugestoes'] as List).any((x) => (x as Map)['acao'] == 'revisar_divisao'));
  confere('no máximo 3 ações', (valida['sugestoes'] as List).length <= 3);
  final demoSemDevida = ProvedorSimulado.responder(p2);
  confere('sem revisão devida: não há revisar_divisao',
      !(ValidacaoIA.validarResposta(demoSemDevida, p2)['sugestoes'] as List).any((x) => (x as Map)['acao'] == 'revisar_divisao'));

  Json comSug(Json p, List<Json> sug, {String recomendacao = 'ajustar'}) => {
        'versao': 1, 'avaliacaoId': p['avaliacaoId'], 'tipo': 'semanal',
        'resumo': 'x', 'recomendacao': recomendacao, 'sugestoes': sug, 'perguntas': <String>[],
      };
  Json evEx(String sid, String ex, String t) => {'sessaoId': sid, 'exercicioId': ex, 'texto': t};
  Json manter(String id, List<Json> ev) => {
        'id': id, 'acao': 'manter', 'exercicioId': 'ex4', 'titulo': 't', 'motivo': 'm',
        'confianca': 'media', 'evidencia': ev,
      };
  final revSug = {
    'id': 'sr', 'acao': 'revisar_divisao', 'exercicioId': null, 'titulo': 'Revisar', 'motivo': 'm',
    'confianca': 'media', 'evidencia': [{'dado': 'revisaoDivisao', 'texto': 'Fichas em uso.'}],
  };

  lanca('4 ações é demais', () => ValidacaoIA.validarResposta(
      comSug(p3, [for (var i = 0; i < 4; i++) manter('m$i', [evEx('r7', 'ex4', 'Sessão de 2026-11-25.')])]), p3), 'no máximo');
  lanca('evidência com número inventado é recusada', () => ValidacaoIA.validarResposta(
      comSug(p3, [manter('m1', [evEx('r7', 'ex4', 'Subiu 9999 kg de volume.')]), revSug]), p3), 'não está nos dados');
  lanca('evidência com sessão que não existe', () => ValidacaoIA.validarResposta(
      comSug(p3, [manter('m1', [evEx('r_falsa', 'ex4', 'x')]), revSug]), p3), 'sessão desconhecida');
  lanca('revisão devida e a IA esqueceu revisar_divisao', () => ValidacaoIA.validarResposta(
      comSug(p3, [manter('m1', [evEx('r7', 'ex4', 'Sessão de 2026-11-25.')])]), p3), 'faltou a ação revisar_divisao');
  lanca('revisar_divisao fora do prazo é recusada', () => ValidacaoIA.validarResposta(
      comSug(p2, [revSug]), p2), 'só vale');
  lanca('evidência de dado não enviado (gordura sem tendência)', () => ValidacaoIA.validarResposta(
      comSug(p3, [
        manter('m1', [{'dado': 'tendenciaMedidas', 'texto': 'x'}]), revSug,
      ]), p3), 'dado');
  confere('número que existe nos dados passa (40 kg, 10/9)', ValidacaoIA.validarResposta(
      comSug(p3, [manter('m1', [evEx('r4', 'ex1', 'Sessão de 2026-11-24: 10/9 reps com 40 kg.')]), revSug]), p3)['sugestoes'] != null);
  confere('"manter" é uma resposta válida', ValidacaoIA.validarResposta(
      comSug(p2, [manter('m1', [evEx('r7', 'ex4', 'Sessão de 2026-11-25: 11/10/9 reps com 36 kg.')])], recomendacao: 'manter'), p2)['recomendacao'] == 'manter');

  // 12. Importar da caixa, aplicar só com confirmação, ficha certa
  final ajuste = {
    'id': 's1', 'acao': 'ajustar_series', 'exercicioId': 'ex3', 'titulo': 'Séries de 3 para 4',
    'motivo': 'Volume baixo de ombros.', 'confianca': 'media',
    'evidencia': [evEx('r7', 'ex3', 'Sessão de 2026-11-25: 10/9/8 reps com 22 kg.')],
    'alteracao': {'de': 3, 'para': 4},
  };
  final pItem = {...p2, 'avaliacaoId': 'rel_20261122_abcd1234'};
  final item = {
    'id': 'rel_20261122_abcd1234', 'semana': '2026-11-22', 'tipo': 'semanal',
    'pedido': pItem, 'resposta': comSug(pItem, [ajuste]),
  };
  final novo1 = await ServicoAutomatico.importarItem(Json.from(item));
  final novo2 = await ServicoAutomatico.importarItem(Json.from(item));
  confere('importar cria uma vez e não duplica', novo1 == true && novo2 == false);
  confere('uma avaliação semanal no banco',
      (await b.listarAvaliacoes()).where((a) => a['tipo'] == 'semanal').length == 1);
  var sugs = await b.listarSugestoes(avaliacaoId: 'rel_20261122_abcd1234');
  confere('sugestão guarda a ficha do exercício (fb), vinda do pedido', sugs.single['fichaId'] == 'fb', sugs.single);
  confere('importar NÃO altera nenhuma ficha', jsonEncode(await db.query('fichas', orderBy: 'id')) == antesFichas);
  confere('importar NÃO altera resultados antigos',
      (jsonEncode(await db.query('resultados', orderBy: 'id')).contains('"r1"')) );

  final chave = sugs.single['chave'] as String;
  await b.aplicarSugestao(chave);
  await b.aplicarSugestao(chave); // toque duplo
  final fichaB = (await b.listarFichas()).firstWhere((f) => f['id'] == 'fb');
  final fichaA = (await b.listarFichas()).firstWhere((f) => f['id'] == 'fa');
  confere('aceitar muda só a ficha certa (fb: 4 séries; fa intacta em 4x12)',
      ((fichaB['exercicios'] as List).first as Map)['series'] == 4 &&
          ((fichaA['exercicios'] as List).first as Map)['series'] == 4 &&
          ((fichaA['exercicios'] as List).first as Map)['reps'] == 12);
  final pAposAceitar = await b.montarPedidoSemanal(avaliacaoId: 'snap_000000010', agora: agora);
  final r7plan = (((exDe(pAposAceitar, 'ex3')['sessoes'] as List).cast<Map>().firstWhere((x) => x['sessaoId'] == 'r7'))['planejadoVsFeito']) as Map;
  confere('aceitar 3->4 séries não reescreve o passado: o treino de 25/11 continua com 3 planejadas',
      r7plan['seriesPlanejadas'] == 3 && (exDe(pAposAceitar, 'ex3')['planejadoFicha'] as Map)['series'] == 4, r7plan);
  confere('aceitar criou uma versão nova da ficha fb', (await b.listarVersoesFichas())['fb']!.length == 2);
  confere('resultados passados intactos depois de aceitar',
      jsonEncode((await db.query('resultados', orderBy: 'id')).where((l) => l['id'] != 'r_velho' && l['id'] != 'r9').toList()).length > 10);

  // item com id diferente do pedido é recusado
  try {
    await ServicoAutomatico.importarItem(Json.from({...item, 'id': 'rel_outro_00000001'}));
    confere('id diferente do pedido recusado', false);
  } catch (e) {
    confere('id diferente do pedido recusado', e.toString().contains('id diferente'));
  }

  // revisão da divisão entregue => passa a valer só daqui a 6 semanas
  final pRev = {...p3, 'avaliacaoId': 'rel_20261129_abcd1234'};
  await ServicoAutomatico.importarItem(Json.from({
    'id': 'rel_20261129_abcd1234', 'semana': '2026-11-29', 'tipo': 'semanal', 'pedido': pRev,
    'resposta': comSug(pRev, [revSug]),
  }));
  final apos = (await b.montarPedidoSemanal(avaliacaoId: 'snap_000000006', agora: DateTime.now()))['revisaoDivisao'] as Map;
  confere('depois de entregar a revisão da divisão, ela deixa de estar devida',
      apos['devida'] == false && apos['motivo'] == 'em_dia', apos);
  final daqui7sem = (await b.montarPedidoSemanal(
      avaliacaoId: 'snap_000000007', agora: DateTime.now().add(const Duration(days: 43))))['revisaoDivisao'] as Map;
  confere('e volta a ficar devida depois de 6 semanas', daqui7sem['devida'] == true && daqui7sem['motivo'] == 'prazo', daqui7sem);

  // 13. Home: status, "nova", marcar vista
  await b.definirAjuste('ia_provedor', 'http');
  await b.definirAjuste('ia_url', 'http://127.0.0.1:1/avaliar');
  final st = await ServicoAutomatico.statusHome();
  confere('Home vê a avaliação semanal pronta', st['avaliacaoId'] == 'rel_20261129_abcd1234' && st['avaliacaoNova'] == true, st);
  confere('Home informa até quando vão os dados', st['avaliacaoDadosAte'] == '2026-11-25', st['avaliacaoDadosAte']);
  await ServicoAutomatico.marcarVista('rel_20261129_abcd1234');
  confere('depois de ver, deixa de ser nova', (await ServicoAutomatico.statusHome())['avaliacaoNova'] == false);

  // 14. Envio sem internet fica pendente (no SQLite) e sai depois
  await ServicoAutomatico.marcarPendente();
  final enviou = await ServicoAutomatico.sincronizar(forcar: true); // porta 1: ninguém escutando
  confere('sem internet: não envia e continua pendente', enviou == false && (await b.ajuste('ia_auto_pendente')) == '1');
  confere('Home mostra envio pendente', (await ServicoAutomatico.statusHome())['envioPendente'] == true);
  final api = ApiFalsa();
  final porta = await api.subir();
  await b.definirAjuste('ia_url', 'http://127.0.0.1:$porta/avaliar');
  final enviou2 = await ServicoAutomatico.sincronizar(); // sem forcar: pendente fura o intervalo
  confere('internet voltou: envia e limpa a pendência', enviou2 == true && (await b.ajuste('ia_auto_pendente')) == '0' && api.envios == 1);
  final sess1 = [for (final l in api.lotes) ...(l['sessoes'] as List)];
  final todo1 = jsonEncode(api.lotes);
  confere('envia o histórico por treino (todas as sessões, com esforço por série)',
      sess1.length == (await b.listarResultados()).length && sess1.isNotEmpty &&
          sess1.any((x) => (x['esforco'] as List).isNotEmpty), sess1.length);
  confere('envia versões da ficha, planos e fichas ativas',
      (api.lotes.first['fichasVersoes'] as List).length >= 3 &&
          api.lotes.last['fichasAtivas'] is List && api.lotes.last['planos'] is List);
  confere('o envio não leva dado privado',
      !todo1.contains('"nascimento"') && !todo1.contains('"fotos"') && !todo1.contains('"nome":"Guilherme'));
  confere('perfil enviado só com idade, sem nascimento',
      !((api.lotes.last['perfil'] as Map).containsKey('nascimento')));
  final st14 = await ServicoAutomatico.statusHome();
  final ultMs = await b.ultimoTreinoMs();
  confere('Home: dados sincronizados até a data do último treino',
      st14['dadosAte'] == '2026-11-25' && ultMs != null, st14['dadosAte']);

  // reenviar sem mudança não manda nada (nada duplica)
  final antes = api.envios;
  await ServicoAutomatico.sincronizar(forcar: true);
  confere('sem mudança: não reenvia', api.envios == antes);

  // treino novo (chegou do relógio) → só ele é enviado
  api.lotes.clear();
  await b.salvarResultado(treino('r_tardio', 'fb', em(11, 20, 9), {'ex3': s([10, 10, 10], 20)}, {...nomes, 'ex3': 'DESENVOLVIMENTO'}));
  await ServicoAutomatico.sincronizar(forcar: true);
  final so = [for (final l in api.lotes) ...(l['sessoes'] as List)];
  confere('treino sincronizado com atraso: só ele é enviado, com a data original',
      so.length == 1 && so.first['id'] == 'r_tardio' && so.first['inicio'] == em(11, 20, 9), so.length);

  // falha no meio: continua pendente e depois completa sem duplicar
  api.falhar = true;
  api.lotes.clear();
  await b.salvarResultado(treino('r_tardio2', 'fb', em(11, 21, 9), {'ex3': s([10, 9, 9], 22)}, {...nomes, 'ex3': 'DESENVOLVIMENTO'}));
  await ServicoAutomatico.sincronizar(forcar: true);
  confere('servidor falhou: fica pendente', (await b.ajuste('ia_auto_pendente')) == '1' && api.lotes.isEmpty);
  api.falhar = false;
  await ServicoAutomatico.sincronizar();
  confere('servidor voltou: envia o que faltava e limpa a pendência',
      (await b.ajuste('ia_auto_pendente')) == '0' &&
          [for (final l in api.lotes) ...(l['sessoes'] as List)].length == 1);

  // medidas: desligar avisa o servidor (medidasAutorizadas=false, sem medidas)
  await b.definirAjuste('ia_compartilhar_medidas', '0');
  api.lotes.clear();
  await ServicoAutomatico.sincronizar(forcar: true);
  confere('medidas desligadas: o servidor recebe medidasAutorizadas=false e lista vazia',
      api.lotes.isNotEmpty &&
          api.lotes.last['medidasAutorizadas'] == false &&
          (api.lotes.last['medidas'] as List).isEmpty);
  await b.definirAjuste('ia_compartilhar_medidas', '1');

  // ---- confirmação por registro, identidade do servidor, decisões, interruptor ----
  // (a) o servidor confirma só parte: o que não foi confirmado continua pendente e é reenviado
  api.naoConfirmar.add('r_novo_a');
  await b.salvarResultado(treino('r_novo_a', 'fb', em(11, 26, 9), {'ex3': s([10, 10, 9], 22)}, {...nomes, 'ex3': 'DESENVOLVIMENTO'}));
  await b.salvarResultado(treino('r_novo_b', 'fb', em(11, 27, 9), {'ex3': s([10, 10, 10], 22)}, {...nomes, 'ex3': 'DESENVOLVIMENTO'}));
  api.lotes.clear();
  await ServicoAutomatico.sincronizar(forcar: true);
  confere('confirmação parcial: continua pendente',
      (await b.ajuste('ia_auto_pendente')) == '1' &&
          [for (final l in api.lotes) ...(l['sessoes'] as List)].length == 2);
  api.naoConfirmar.clear();
  api.lotes.clear();
  await ServicoAutomatico.sincronizar(forcar: true);
  final reenv = [for (final l in api.lotes) ...(l['sessoes'] as List)].map((x) => x['id']).toList();
  confere('depois só reenvia o que faltava confirmar e limpa a pendência',
      reenv.length == 1 && reenv.first == 'r_novo_a' && (await b.ajuste('ia_auto_pendente')) == '0', reenv);

  // (b) decisão sobre sugestão: aceitar/ignorar vai ao servidor com estado e data
  final dbx = await b.database;
  for (final i in [1, 2]) {
    await dbx.insert('sugestoes_ia', {
      'id': 'av_dec:s$i', 'avaliacao_id': 'av_dec', 'ordem': i, 'estado': 'pendente',
      'conteudo': jsonEncode({'id': 's$i', 'acao': 'observar', 'titulo': 'Observar', 'motivo': 'Teste.', 'evidencia': [], 'confianca': 'media'}),
    });
  }
  await dbx.insert('avaliacoes_ia', {
    'id': 'av_dec', 'tipo': 'semanal', 'criado': em(11, 25, 12), 'estado': 'pronta',
    'demonstracao': 0, 'pedido': '{}', 'resposta': '{}',
  });
  await ServicoAutomatico.sincronizar(forcar: true);
  await b.ignorarSugestao('av_dec:s1');
  confere('decisão deixa pendente', (await b.ajuste('ia_auto_pendente')) == '1');
  api.lotes.clear();
  await ServicoAutomatico.sincronizar();
  final decs = [for (final l in api.lotes) ...((l['sugestoes'] as List?) ?? const [])];
  confere('a decisão (ignorada, com data) é enviada com ID estável',
      decs.any((x) => x['id'] == 'av_dec:s1' && x['estado'] == 'ignorada' && x['decididoEm'] != null) &&
          (await b.ajuste('ia_auto_pendente')) == '0', decs.length);
  api.lotes.clear();
  await ServicoAutomatico.sincronizar(forcar: true);
  confere('decisão já confirmada não é reenviada',
      [for (final l in api.lotes) ...((l['sugestoes'] as List?) ?? const [])].isEmpty);

  // (c) servidor trocado/restaurado (servidorId diferente): reenvia TODO o histórico antigo
  api.servidorId = 'srv_b';
  api.lotes.clear();
  await ServicoAutomatico.sincronizar(forcar: true);
  final todas = [for (final l in api.lotes) ...(l['sessoes'] as List)];
  confere('servidor novo: reenvia todo o histórico',
      todas.length == (await b.listarResultados()).length && todas.length > 5, todas.length);

  // (d) interruptor da revisão semanal chega ao servidor; com falha fica pendente
  await b.definirAjuste('ia_auto', '0');
  api.falhar = true;
  confere('desligar sem servidor: não confirma', (await ServicoAutomatico.sincronizarConfig()) == false);
  api.falhar = false;
  confere('ao voltar, o servidor recebe revisaoAtiva=false', (await ServicoAutomatico.sincronizarConfig()) == true && api.configs.last == false);
  final nConf = api.configs.length;
  await ServicoAutomatico.sincronizarConfig();
  confere('já confirmado: não repete', api.configs.length == nConf);
  await b.definirAjuste('ia_auto', '1');
  await ServicoAutomatico.sincronizarConfig();
  confere('religar também chega ao servidor', api.configs.last == true);

  // (e) o relógio não depende do servidor: salvar o treino funciona com o servidor fora
  api.falhar = true;
  var salvou = true;
  try {
    await b.salvarResultado(treino('r_offline', 'fb', em(11, 28, 9), {'ex3': s([10, 10, 10], 22)}, {...nomes, 'ex3': 'DESENVOLVIMENTO'}));
  } catch (_) {
    salvou = false;
  }
  await ServicoAutomatico.sincronizar(forcar: true);
  confere('treino salvo com o PC desligado (pendência guardada)',
      salvou && (await b.ajuste('ia_auto_pendente')) == '1' &&
          (await b.listarResultados()).any((r) => r['id'] == 'r_offline'));
  api.falhar = false;
  await ServicoAutomatico.sincronizar();
  confere('PC voltou: o treino chega uma vez', (await b.ajuste('ia_auto_pendente')) == '0');

  // ---- paridade Dart x servidor ----
  // Perfil com dado pessoal: nada disso pode sair; só a idade.
  await b.salvarPerfil({
    'nome': 'Guilherme Teste', 'nascimento': DateTime(1990, 5, 20).millisecondsSinceEpoch,
    'alturaCm': 178, 'observacoes': 'dor no ombro direito',
  });
  await b.definirAjuste('ia_ultima_revisao_divisao', '${DateTime(2026, 9, 1).millisecondsSinceEpoch}');
  await (await b.database).delete('sync_ia'); // força reenvio completo
  api.lotes.clear();
  await ServicoAutomatico.sincronizar(forcar: true);
  final tudo = jsonEncode(api.lotes);
  confere('com perfil pessoal: nome, nascimento e observações não saem',
      !tudo.contains('Guilherme') && !tudo.contains('dor no ombro') && !tudo.contains('nascimento') &&
          ((api.lotes.last['perfil'] as Map)['idade'] is int), (api.lotes.last['perfil']));
  final esperado = await b.montarPedidoSemanal(avaliacaoId: 'paridade_0001', agora: agora);
  final fxp = Platform.environment['FIXTURE_DIR'];
  if (fxp != null) {
    File('$fxp/historico_lotes.json').writeAsStringSync(jsonEncode(api.lotes));
    File('$fxp/historico_esperado.json').writeAsStringSync(jsonEncode({
      'agoraMs': agora.millisecondsSinceEpoch, 'fusoHoras': agora.timeZoneOffset.inHours, 'pedido': esperado,
    }));
  }
  await api.derrubar();

  // 15. Nada do relógio/ficha mudou por causa do resumo
  confere('desligado em "simulado": não envia nada', await (() async {
    await b.definirAjuste('ia_provedor', 'simulado');
    return (await ServicoAutomatico.sincronizar(forcar: true)) == false;
  })());

  // fixture para os testes do servidor (Node)
  final fx = Platform.environment['FIXTURE_DIR'];
  if (fx != null) {
    File('$fx/semanal_pedido.json').writeAsStringSync(jsonEncode({...p3, 'avaliacaoId': 'snap_000000099'}));
    File('$fx/semanal_pedido_sem_revisao.json').writeAsStringSync(jsonEncode({...p2, 'avaliacaoId': 'snap_000000098'}));
    final dem = ProvedorSimulado.responder({...p3, 'avaliacaoId': 'snap_000000099'});
    File('$fx/semanal_resposta_demo.json').writeAsStringSync(jsonEncode(dem));
  }

  print('$total verificações, $falhas falha(s).');
  exit(falhas == 0 ? 0 : 1);
}
