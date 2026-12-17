// App Dart REAL (Banco + ServicoIA + ProvedorHttp) contra o servidor Node.
import 'dart:convert';
import 'dart:io';

import 'package:appcel/banco.dart';
import 'package:appcel/ia_api.dart';
import 'package:appcel/ia_nucleo.dart';

int falhas = 0, total = 0;
void confere(String nome, bool ok, [Object? d]) {
  total++;
  if (!ok) {
    falhas++;
    print('FALHOU: $nome ${d ?? ''}');
  }
}

int dia(int atras) {
  final h = DateTime.now();
  return DateTime(h.year, h.month, h.day - atras, 18).millisecondsSinceEpoch;
}

Json resultado(String id, int ini, Json ex, List<int> reps) {
  final series = [
    for (var i = 0; i < reps.length; i++)
      {
        'exercicioId': ex['id'], 'exercicioNome': ex['nome'], 'serie': i + 1,
        'meta': ex['reps'], 'repeticoes': reps[i], 'carga': 40.0,
        'fim': ini + (i + 1) * 120000, 'motivo': i == reps.length - 1 ? 'coroa' : 'pausa',
      },
  ];
  return {
    'versao': 1, 'id': id, 'fichaId': '', 'fichaNome': '', 'inicio': ini, 'fim': ini + 1800000,
    'duracaoMs': 1800000, 'seriesConcluidas': reps.length, 'exerciciosConcluidos': 1,
    'cargas': [{'exercicioId': ex['id'], 'exercicioNome': ex['nome'], 'ultimaCarga': 40.0}],
    'seriesRealizadas': series,
  };
}

Future<void> lanca(String nome, Future<void> Function() f, String contem) async {
  total++;
  try {
    await f();
    falhas++;
    print('FALHOU: $nome (não lançou)');
  } catch (e) {
    if (!e.toString().contains(contem)) {
      falhas++;
      print('FALHOU: $nome ($e)');
    }
  }
}

Future<Process> subirServidor(String raiz, Map<String, String> env) async {
  final p = await Process.start('node', ['src/index.js'],
      workingDirectory: raiz, environment: env);
  p.stdout.drain<void>();
  p.stderr.drain<void>();
  for (var i = 0; i < 50; i++) {
    try {
      final c = HttpClient();
      final r = await (await c.getUrl(Uri.parse('http://127.0.0.1:${env['PORT']}/saude'))).close();
      await r.drain<void>();
      c.close();
      if (r.statusCode == 200) return p;
    } catch (_) {}
    await Future<void>.delayed(const Duration(milliseconds: 100));
  }
  throw Exception('servidor não subiu');
}

Future<void> main(List<String> args) async {
  final raiz = args[0];
  final hermesFalso = args[1];
  const token = 'token-do-e2e-com-bem-mais-de-24-chars';
  final b = Banco.instancia;
  await b.database;

  final ficha = (await b.listarFichas()).first;
  final ex = Json.from((ficha['exercicios'] as List).first as Map);
  final fid = ficha['id'] as String;
  for (final (i, reps) in [[9, 8, 8], [10, 9, 8], [10, 10, 9]].indexed) {
    final r = resultado('rr${i + 1}', dia(5 - i * 2), ex, reps);
    r['fichaId'] = fid;
    r['fichaNome'] = ficha['nome'];
    await b.salvarResultado(r);
  }

  // ---- modo mock ----
  var srv = await subirServidor(raiz, {
    'PATH': Platform.environment['PATH']!, 'PORT': '18091', 'HERMES_MODO': 'mock',
    'API_TOKENS': 'e2e:$token',
  });
  await b.definirAjuste('ia_provedor', 'http');
  await b.definirAjuste('ia_url', 'http://127.0.0.1:18091/avaliar');
  await b.definirAjuste('ia_token', token);

  final a = await ServicoIA.avaliar(tipo: 'semana', fichaId: fid);
  confere('mock: semana concluída', a['estado'] == 'concluida', a['estado']);
  confere('mock: marcada como demonstração', a['demonstracao'] == true);
  final sug = await b.listarSugestoes(avaliacaoId: a['id'] as String);
  confere('mock: sugestão com evidência', sug.isNotEmpty && (sug.first['evidencia'] as List).isNotEmpty, sug);

  final m = await ServicoIA.avaliar(tipo: 'montar', respostasMontagem: {
    'objetivo': 'Hipertrofia', 'experiencia': 'Intermediário', 'diasDisponiveis': 4,
    'minutosPorSessao': 60, 'equipamentos': ['maquinas', 'cabos'], 'musculosPrioritarios': ['peito'],
  });
  final rasc = ((m['resposta'] as Map)['rascunho'] as Map)['fichas'] as List;
  confere('mock: montar traz 4 fichas aceitas pelo app', rasc.length == 4, rasc.length);
  final criada = await b.confirmarFichaDoRascunho(Json.from(rasc.first as Map));
  confere('mock: ficha do rascunho entra após confirmar', criada['id'] != null);

  await b.definirAjuste('ia_token', 'token-errado-token-errado-1234');
  await lanca('token errado', () => ServicoIA.avaliar(tipo: 'semana', fichaId: fid), 'Acesso negado');
  await b.definirAjuste('ia_token', token);

  await srv.kill();
  await srv.exitCode;
  await lanca('servidor fora do ar', () => ServicoIA.avaliar(tipo: 'semana', fichaId: fid, avaliacaoId: 'aval_off_${'0' * 8}'), 'Sem conexão');

  // ---- modo openai (Hermes falso) ----
  final hf = await Process.start('node', [hermesFalso, '18092']);
  hf.stdout.drain<void>();
  hf.stderr.drain<void>();
  srv = await subirServidor(raiz, {
    'PATH': Platform.environment['PATH']!, 'PORT': '18091', 'HERMES_MODO': 'openai',
    'HERMES_URL': 'http://127.0.0.1:18092/v1/chat/completions', 'HERMES_MODEL': 'hermes-falso',
    'HERMES_API_KEY': 'chave-do-provedor', 'API_TOKENS': 'e2e:$token',
  });

  // mesma avaliação que falhou: nova tentativa com o mesmo id funciona
  final r2 = await ServicoIA.avaliar(tipo: 'semana', fichaId: fid, avaliacaoId: 'aval_off_${'0' * 8}');
  confere('openai: nova tentativa da avaliação que falhou conclui', r2['estado'] == 'concluida');
  confere('openai: não é demonstração', r2['demonstracao'] != true);
  final s2 = (await b.listarSugestoes(avaliacaoId: r2['id'] as String)).first;
  confere('openai: sugestão ajustar_series', s2['acao'] == 'ajustar_series', s2);
  final antes = (await b.listarFichas()).firstWhere((f) => f['id'] == fid);
  await b.aplicarSugestao(s2['chave'] as String);
  final depois = (await b.listarFichas()).firstWhere((f) => f['id'] == fid);
  confere('openai: aplicar muda só as séries',
      (depois['exercicios'] as List).first['series'] == ((antes['exercicios'] as List).first['series'] as int) + 1 &&
          (depois['exercicios'] as List).first['reps'] == (antes['exercicios'] as List).first['reps']);

  final m2 = await ServicoIA.avaliar(tipo: 'montar', respostasMontagem: {
    'objetivo': 'Hipertrofia', 'experiencia': 'Iniciante', 'diasDisponiveis': 3,
    'minutosPorSessao': 45, 'equipamentos': ['halteres'], 'musculosPrioritarios': <String>[],
  });
  confere('openai: montar validado pelo app', (((m2['resposta'] as Map)['rascunho'] as Map)['fichas'] as List).length == 1);

  hf.kill();
  await srv.kill();
  print('$total verificações, $falhas falha(s).');
  exit(falhas == 0 ? 0 : 1);
}
