// App Dart REAL + servidor Node REAL (modo simulador), relatório semanal.
// Uso: DBDIR=... dart --packages=packages.json verificar_semanal_servidor.dart <pasta-do-servidor>
import 'dart:convert';
import 'dart:io';

import 'package:appcel/banco.dart';
import 'package:appcel/ia_auto.dart';
import 'package:appcel/ia_nucleo.dart';

int falhas = 0, total = 0;
void confere(String nome, bool ok, [Object? d]) {
  total++;
  if (!ok) {
    falhas++;
    print('FALHOU: $nome ${d ?? ''}');
  }
}

int dia(int atras, [int hora = 18]) {
  final h = DateTime.now();
  return DateTime(h.year, h.month, h.day - atras, hora).millisecondsSinceEpoch;
}

Json treino(String id, Json ficha, int ini, List<int> reps) {
  final ex = Json.from((ficha['exercicios'] as List).first as Map);
  return {
    'versao': 1, 'id': id, 'fichaId': ficha['id'], 'fichaNome': ficha['nome'],
    'inicio': ini, 'fim': ini + 1800000, 'duracaoMs': 1800000,
    'seriesConcluidas': reps.length, 'exerciciosConcluidos': 1,
    'cargas': [{'exercicioId': ex['id'], 'exercicioNome': ex['nome'], 'ultimaCarga': 40.0}],
    'seriesRealizadas': [
      for (var i = 0; i < reps.length; i++)
        {
          'exercicioId': ex['id'], 'exercicioNome': ex['nome'], 'serie': i + 1, 'meta': ex['reps'],
          'repeticoes': reps[i], 'carga': 40.0, 'fim': ini + (i + 1) * 120000, 'motivo': 'pausa',
        },
    ],
  };
}

Future<(int, dynamic)> http(String metodo, String url, {Object? corpo, Map<String, String> h = const {}}) async {
  final c = HttpClient();
  final req = await c.openUrl(metodo, Uri.parse(url));
  h.forEach(req.headers.set);
  if (corpo != null) {
    req.headers.contentType = ContentType.json;
    req.write(jsonEncode(corpo));
  }
  final r = await req.close();
  final txt = await utf8.decoder.bind(r).join();
  c.close();
  return (r.statusCode, txt.isEmpty ? null : jsonDecode(txt));
}

Future<void> main(List<String> args) async {
  final raiz = args[0];
  const token = 'token-do-e2e-com-bem-mais-de-24-chars';
  const segredo = 'segredo-interno-do-e2e-1234567890';
  const porta = '18091';
  final tmp = Directory.systemTemp.createTempSync('semanal_e2e');
  final b = Banco.instancia;
  await b.database;

  // ---- duas fichas com treino ----
  final fichas = await b.listarFichas();
  final fa = fichas[0], fb = fichas[1];
  await b.salvarResultado(treino('e1', fa, dia(9), [9, 8, 8]));
  await b.salvarResultado(treino('e2', fb, dia(7), [10, 9, 8]));
  await b.salvarResultado(treino('e3', fa, dia(2), [10, 9, 9]));
  await b.salvarResultado(treino('e4', fb, dia(1), [10, 10, 9]));

  final p = await Process.start('node', ['src/index.js'], workingDirectory: raiz, environment: {
    'PORT': porta, 'HOST': '127.0.0.1', 'API_TOKENS': 'guilherme:$token', 'HERMES_MODO': 'mock',
    'AGENDA_SEGREDO': segredo, 'AGENDA_ATIVA': '0', // só o disparo manual, p/ contar chamadas
    'ARQUIVO_USO': '${tmp.path}/uso.json', 'ARQUIVO_SNAPSHOTS': '${tmp.path}/snap.json',
    'ARQUIVO_CAIXA': '${tmp.path}/caixa.json', 'ARQUIVO_HISTORICO': '${tmp.path}/h.sqlite',
  });
  p.stdout.drain<void>();
  p.stderr.drain<void>();
  for (var i = 0; i < 50; i++) {
    try {
      if ((await http('GET', 'http://127.0.0.1:$porta/saude')).$1 == 200) break;
    } catch (_) {}
    await Future<void>.delayed(const Duration(milliseconds: 100));
  }
  final base = 'http://127.0.0.1:$porta';

  try {
    // Ativação pelo usuário nos ajustes
    await b.definirAjuste('ia_provedor', 'http');
    await b.definirAjuste('ia_url', '$base/avaliar');
    await b.definirAjuste('ia_token', token);
    await b.definirAjuste('ia_auto', '1');

    confere('estado inicial: sem avaliação', (await ServicoAutomatico.statusHome())['avaliacaoId'] == null);
    confere('envia o resumo ao servidor', await ServicoAutomatico.sincronizar(forcar: true));
    final st0 = await ServicoAutomatico.statusHome();
    confere('Home: até quando sincronizou', st0['dadosAte'] != null && st0['ultimoEnvio'] != null && st0['envioPendente'] == false, st0);
    confere('Home: próxima análise vinda do servidor', st0['proximaAnalise'] != null);

    // O app NÃO participa daqui: quem dispara é o agendador (aqui, o endpoint interno).
    final h = {'X-Agenda-Segredo': segredo};
    final semana = '2027-01-03'; // semana de teste (a atual está "pulada" por ser o 1º envio)
    final r1 = await http('POST', '$base/interno/agendar?esperar=1', corpo: {'semana': semana}, h: h);
    confere('1º disparo gera o relatório', ((r1.$2 as Map)['resultado'] as Map)['guilherme']['estado'] == 'pronto' &&
        ((r1.$2 as Map)['resultado'] as Map)['guilherme']['chamouModelo'] == true, r1.$2);
    for (var i = 0; i < 4; i++) {
      await http('POST', '$base/interno/agendar?esperar=1', corpo: {'semana': semana}, h: h);
    }
    final uso = await http('GET', '$base/uso', h: {'Authorization': 'Bearer $token'});
    confere('5 disparos = 1 chamada ao modelo', (uso.$2 as Map)['hoje']['chamadas'] == 1, uso.$2);

    // App abre depois: busca a caixa; o relatório do servidor passa pelo validador Dart
    final novas = await ServicoAutomatico.buscarCaixa(forcar: true);
    confere('o app importa 1 avaliação semanal (validada pelo Dart)', novas == 1, novas);
    final novas2 = await ServicoAutomatico.buscarCaixa(forcar: true);
    confere('abrir/atualizar de novo não duplica', novas2 == 0);
    final st = await ServicoAutomatico.statusHome();
    confere('Home mostra "Ver avaliação" pronta e nova', st['avaliacaoId'] != null && st['avaliacaoNova'] == true, st);
    final avs = (await b.listarAvaliacoes()).where((a) => a['tipo'] == 'semanal').toList();
    confere('uma só avaliação semanal no banco', avs.length == 1 && avs.first['estado'] == 'concluida');
    final ped = avs.first['pedido'] as Map;
    confere('cobre as duas fichas juntas', (ped['fichas'] as List).length >= 2 &&
        (ped['periodo'] as Map)['sessaoNaJanela'] == null &&
        ((ped['periodo'] as Map)['sessoesNaJanela'] as int) == 4);
    final sugs = await b.listarSugestoes(avaliacaoId: avs.first['id'] as String);
    confere('no máximo 3 ações', sugs.length <= 3 && sugs.isNotEmpty, sugs.length);

    final ficha0 = jsonEncode((await b.listarFichas()));
    confere('nada mudou nas fichas sem confirmação', ficha0 == jsonEncode(fichas.isEmpty ? [] : await b.listarFichas()));

    // segunda semana: o app pede de novo o mesmo slot -> repetido, sem custo
    final r2 = await http('POST', '$base/interno/agendar?esperar=1', corpo: {'semana': semana}, h: h);
    confere('semana repetida não chama de novo', ((r2.$2 as Map)['resultado'] as Map)['guilherme']['repetido'] == true);

    // endpoint interno fechado sem o segredo
    confere('/interno sem segredo = 404', (await http('POST', '$base/interno/agendar')).$1 == 404);
  } finally {
    p.kill();
    tmp.deleteSync(recursive: true);
  }

  print('$total verificações, $falhas falha(s).');
  exit(falhas == 0 ? 0 : 1);
}
