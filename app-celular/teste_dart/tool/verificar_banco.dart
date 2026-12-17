// Testes do banco + Personal IA contra um SQLite REAL (via FFI).
// Uso: DBDIR=/pasta/vazia dart --packages=packages.json verificar_banco.dart antigo|vazio
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:appcel/banco.dart';
import 'package:appcel/ia_api.dart';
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

Future<void> lanca(String nome, Future<void> Function() f, [String? contem]) async {
  total++;
  try {
    await f();
    falhas++;
    print('FALHOU: $nome (não lançou erro)');
  } catch (e) {
    if (contem != null && !e.toString().contains(contem)) {
      falhas++;
      print('FALHOU: $nome (mensagem: $e, esperava conter "$contem")');
    }
  }
}

int dia(int atras, [int hora = 18]) {
  final h = DateTime.now();
  return DateTime(h.year, h.month, h.day - atras, hora).millisecondsSinceEpoch;
}

Json resultado(String id, int inicioMs, List<int> reps, {double carga = 40}) {
  final series = <Json>[];
  for (var i = 0; i < reps.length; i++) {
    series.add({
      'exercicioId': 'ex1',
      'exercicioNome': 'SUPINO MAQUINA',
      'serie': i + 1,
      'meta': 10,
      'repeticoes': reps[i],
      'carga': carga,
      'fim': inicioMs + (i + 1) * 120000,
      'motivo': i == reps.length - 1 ? 'coroa' : 'pausa',
    });
  }
  final fim = inicioMs + 1800000;
  return {
    'versao': 1,
    'id': id,
    'fichaId': 'f1',
    'fichaNome': 'PEITO',
    'inicio': inicioMs,
    'fim': fim,
    'duracaoMs': fim - inicioMs,
    'seriesConcluidas': reps.length,
    'exerciciosConcluidos': 1,
    'cargas': [
      {'exercicioId': 'ex1', 'exercicioNome': 'SUPINO MAQUINA', 'ultimaCarga': carga},
    ],
    'seriesRealizadas': series,
  };
}

Future<Map<String, String>> fotoDasTabelas(Database db) async {
  final r = <String, String>{};
  for (final t in ['fichas', 'resultados', 'medidas', 'perfil']) {
    final l = await db.query(t, orderBy: 'id');
    r[t] = jsonEncode(l);
  }
  return r;
}

// ---------- servidor de mentira (a "API na EC2") ----------

class Servidor {
  late HttpServer _s;
  String modo = 'ajustar_series';
  String? ultimoIdempotency;
  String? ultimoAuth;
  int chamadas = 0;
  int porta = 0;

  Future<void> subir() async {
    _s = await HttpServer.bind(InternetAddress.loopbackIPv4, porta);
    porta = _s.port;
    _s.listen((req) async {
      chamadas++;
      ultimoIdempotency = req.headers.value('Idempotency-Key');
      ultimoAuth = req.headers.value('Authorization');
      final corpo = await utf8.decoder.bind(req).join();
      final pedido = jsonDecode(corpo) as Map<String, dynamic>;
      final resp = montar(pedido);
      req.response.headers.contentType = ContentType.json;
      if (modo == 'html') {
        req.response.write('<html>erro</html>');
      } else if (modo == '500') {
        req.response.statusCode = 500;
        req.response.write('{}');
      } else {
        req.response.write(jsonEncode(resp));
      }
      await req.response.close();
    });
  }

  Future<void> derrubar() => _s.close(force: true);

  Map<String, dynamic> montar(Map<String, dynamic> pedido) {
    final ex = (pedido['exercicios'] as List).first as Map;
    final exId = ex['exercicioId'] as String;
    final sessoes = (ex['sessoes'] as List).cast<Map>();
    final evid = [
      for (final s in sessoes.take(2))
        {
          'sessaoId': s['sessaoId'],
          'exercicioId': exId,
          'texto': 'Sessão de ${s['data']}',
        },
    ];
    final series = (ex['planejadoFicha'] as Map)['series'] as int;

    Map<String, dynamic> sug;
    switch (modo) {
      case 'sessao_falsa':
        sug = {
          'id': 's1', 'acao': 'manter', 'exercicioId': exId,
          'titulo': 'Manter', 'motivo': 'x', 'confianca': 'media',
          'evidencia': [
            {'sessaoId': 'sessao_que_nao_existe', 'exercicioId': exId, 'texto': 'x'},
          ],
        };
      case 'carga_absurda':
        sug = {
          'id': 's1', 'acao': 'sugerir_carga', 'exercicioId': exId,
          'titulo': 'Subir', 'motivo': 'x', 'confianca': 'media',
          'evidencia': evid,
          'alteracao': {'cargaAtualKg': 40, 'cargaSugeridaKg': 80},
        };
      case 'exercicio_falso':
        sug = {
          'id': 's1', 'acao': 'manter', 'exercicioId': 'ex_inventado',
          'titulo': 'Manter', 'motivo': 'x', 'confianca': 'media',
          'evidencia': evid,
        };
      case 'sugerir_carga':
        sug = {
          'id': 's1', 'acao': 'sugerir_carga', 'exercicioId': exId,
          'titulo': 'Subir para 42,5 kg', 'motivo': 'Topo da faixa.',
          'confianca': 'media', 'evidencia': evid,
          'alteracao': {'cargaAtualKg': 40, 'cargaSugeridaKg': 42.5},
        };
      default:
        sug = {
          'id': 's1', 'acao': 'ajustar_series', 'exercicioId': exId,
          'titulo': 'Séries de $series para ${series + 1}',
          'motivo': 'Volume baixo para o objetivo.',
          'confianca': 'media', 'evidencia': evid,
          'alteracao': {'de': series, 'para': series + 1},
        };
    }

    return {
      'versao': 1,
      'avaliacaoId': modo == 'outra_avaliacao' ? 'aval_outra' : pedido['avaliacaoId'],
      'tipo': pedido['tipo'],
      'resumo': 'Resumo.',
      'sugestoes': [sug],
      'perguntas': <String>[],
    };
  }
}

Future<void> main(List<String> args) async {
  final cenario = args.isEmpty ? 'antigo' : args.first;
  final dir = Platform.environment['DBDIR']!;
  final caminho = '$dir/ficha_treino.db';

  if (cenario == 'antigo') {
    await antigo(caminho);
  } else {
    await vazio(caminho);
  }

  print('$total verificações, $falhas falha(s).');
  exit(falhas == 0 ? 0 : 1);
}

// ===========================================================================

Future<void> vazio(String caminho) async {
  final b = Banco.instancia;
  final db = await b.database;

  confere('banco novo na versão 6',
      (await db.rawQuery('PRAGMA user_version')).first['user_version'] == 6);
  for (final t in ['planos_exercicio', 'esforco_series', 'avaliacoes_ia', 'sugestoes_ia', 'ia_ajustes', 'fichas_versoes', 'sync_ia', 'gravacoes', 'gravacao_partes']) {
    final l = await db.rawQuery("SELECT name FROM sqlite_master WHERE name = '$t'");
    confere('tabela $t existe', l.length == 1);
  }

  confere('3 fichas iniciais', (await b.listarFichas()).length == 3);

  // Histórico vazio.
  await lanca('semana sem treino', () => ServicoIA.avaliar(tipo: 'semana', fichaId: 'peito'),
      'Nenhum treino');
  final rev = await ServicoIA.avaliar(tipo: 'revisao', fichaId: 'peito');
  confere('revisão sem histórico conclui', rev['estado'] == 'concluida');
  confere('revisão sem histórico não inventa sugestão',
      (await b.listarSugestoes(avaliacaoId: rev['id'] as String)).isEmpty);
  confere('demonstração marcada', rev['demonstracao'] == true);

  final lem = await b.lembreteRevisao();
  confere('lembrete em dia após revisão', lem['devido'] == false, lem);

  final previa = await ServicoIA.prever(tipo: 'revisao', fichaId: 'peito');
  confere('prévia não cria avaliação', (await b.listarAvaliacoes()).length == 1);
  confere('prévia tem exercícios', (previa['exercicios'] as List).length == 3);

  // Falta resposta para montar.
  await lanca('montar sem respostas', () => ServicoIA.avaliar(tipo: 'montar', respostasMontagem: {'objetivo': 'Hipertrofia'}),
      'Faltam respostas');
}

// ===========================================================================

Future<void> antigo(String caminho) async {
  // ---- 1. banco "antigo" (v3) como o app de hoje o deixaria ----
  final velho = await openDatabase(
    caminho,
    version: 3,
    onCreate: (db, v) async {
      await db.execute('CREATE TABLE fichas (id TEXT PRIMARY KEY, nome TEXT NOT NULL, conteudo TEXT NOT NULL, atualizado INTEGER NOT NULL)');
      await db.execute('CREATE TABLE resultados (id TEXT PRIMARY KEY, inicio INTEGER NOT NULL, conteudo TEXT NOT NULL)');
      await db.execute('CREATE TABLE configuracao (chave TEXT PRIMARY KEY, valor INTEGER NOT NULL)');
      await db.execute('CREATE TABLE medidas (id TEXT PRIMARY KEY, data INTEGER NOT NULL, conteudo TEXT NOT NULL)');
      await db.execute('CREATE TABLE perfil (id INTEGER PRIMARY KEY, conteudo TEXT NOT NULL)');
      await db.insert('configuracao', {'chave': 'revisao_fichas', 'valor': 5});
      final f1 = {
        'id': 'f1',
        'nome': 'PEITO',
        'exercicios': [
          {'id': 'ex1', 'nome': 'SUPINO MAQUINA', 'series': 3, 'reps': 10, 'carga': 40, 'descanso': 60},
          {'id': 'ex2', 'nome': 'CRUCIFIXO', 'series': 3, 'reps': 12, 'carga': 20, 'descanso': 60},
        ],
      };
      await db.insert('fichas', {'id': 'f1', 'nome': 'PEITO', 'conteudo': jsonEncode(f1), 'atualizado': 1});
      final velhoResultado = {
        'versao': 1, 'id': 'r_velho', 'fichaId': 'f1', 'fichaNome': 'PEITO',
        'inicio': dia(60), 'fim': dia(60) + 1000, 'duracaoMs': 1000,
        'seriesConcluidas': 3, 'exerciciosConcluidos': 1,
        'cargas': [
          {'exercicioId': 'ex1', 'exercicioNome': 'SUPINO MAQUINA', 'ultimaCarga': 35},
        ],
        'estado': 'sincronizado',
      };
      await db.insert('resultados', {'id': 'r_velho', 'inicio': dia(60), 'conteudo': jsonEncode(velhoResultado)});
      await db.insert('medidas', {
        'id': 'm1', 'data': dia(30),
        'conteudo': jsonEncode({'versao': 1, 'id': 'm1', 'data': dia(30), 'pesoKg': 80.0,
          'fotos': [{'vista': 'frente', 'arquivo': 'foto_${'a' * 32}.jpg'}]}),
      });
      await db.insert('perfil', {'id': 1, 'conteudo': jsonEncode({
        'versao': 1, 'nome': 'João Teste', 'nascimento': DateTime(1995, 5, 10).millisecondsSinceEpoch,
        'sexo': 'Masculino', 'alturaCm': 178.0, 'nivel': 'Intermediário', 'diasPorSemana': 4,
        'observacoes': 'dor no joelho esquerdo', 'atualizado': 1,
      })});
    },
  );
  final antes = await fotoDasTabelas(velho);
  await velho.close();

  // ---- 2. migração ----
  final b = Banco.instancia;
  final db = await b.database;
  confere('versão 6 após migrar',
      (await db.rawQuery('PRAGMA user_version')).first['user_version'] == 6);
  final depois = await fotoDasTabelas(db);
  for (final t in antes.keys) {
    confere('tabela $t preservada byte a byte', antes[t] == depois[t]);
  }
  for (final t in ['planos_exercicio', 'esforco_series', 'avaliacoes_ia', 'sugestoes_ia', 'ia_ajustes', 'fichas_versoes', 'sync_ia', 'gravacoes', 'gravacao_partes']) {
    final l = await db.rawQuery("SELECT name FROM sqlite_master WHERE name = '$t'");
    confere('tabela $t criada', l.length == 1);
  }
  final vers = await db.query('fichas_versoes');
  confere('migração: ficha antiga ganha UMA versão, com a data da última edição',
      vers.length == 1 && vers.first['ficha_id'] == 'f1' && vers.first['desde'] == 1, vers);
  confere('ficha antiga continua 3x10',
      (await b.listarFichas()).first['exercicios'][0]['series'] == 3 &&
          (await b.listarFichas()).first['exercicios'][0]['reps'] == 10);

  final exportInicial = jsonEncode(await b.exportarFichas());
  confere('exportarFichas sem chaves novas',
      !exportInicial.contains('plano') && !exportInicial.contains('rir') && !exportInicial.contains('faixa'));
  confere('revisão das fichas preservada', jsonDecode(exportInicial)['revisao'] == 5);

  // ---- 3. resultados novos com séries ----
  await b.salvarResultado(resultado('r1', dia(5), [9, 8, 8]));
  await b.salvarResultado(resultado('r2', dia(3), [10, 9, 8]));
  await b.salvarResultado(resultado('r3', dia(1), [10, 10, 10]));
  await b.salvarResultado(resultado('r3', dia(1), [10, 10, 10])); // reenvio idêntico
  confere('reenvio do mesmo resultado não duplica',
      (await b.listarResultados()).length == 4);
  final resultadosAntes = jsonEncode(await b.listarResultados());

  // ---- 4. RIR por exercício, só da última série ----
  await lanca('RIR em treino sem séries detalhadas',
      () => b.salvarEsforco(resultadoId: 'r_velho', exercicioId: 'ex1', resposta: '1'));
  await lanca('resposta inválida',
      () => b.salvarEsforco(resultadoId: 'r3', exercicioId: 'ex1', resposta: '7'));
  await b.salvarEsforco(resultadoId: 'r3', exercicioId: 'ex1', resposta: '1');
  var esf = await b.obterEsforco('r3', 'ex1');
  confere('RIR gravado na última série (3)', esf?['serie'] == 3 && esf?['resposta'] == '1', esf);
  confere('RIR não vira resposta das outras séries',
      (await b.listarEsforcos()).where((e) => e['resultadoId'] == 'r3').length == 1);
  await b.salvarEsforco(resultadoId: 'r3', exercicioId: 'ex1', resposta: '2', desconforto: 'leve');
  esf = await b.obterEsforco('r3', 'ex1');
  confere('regravar substitui', esf?['resposta'] == '2' && esf?['desconforto'] == 'leve');
  await b.salvarEsforco(resultadoId: 'r3', exercicioId: 'ex1', desconforto: 'moderado');
  esf = await b.obterEsforco('r3', 'ex1');
  confere('desconforto separado da resposta', esf?['resposta'] == null && esf?['desconforto'] == 'moderado');
  await b.salvarEsforco(resultadoId: 'r3', exercicioId: 'ex1', resposta: 'nao_sei');
  confere('resultado sincronizado intocado pelo RIR',
      resultadosAntes == jsonEncode(await b.listarResultados()));

  // ---- 5. planejamento fica fora da ficha ----
  await lanca('faixa invertida',
      () => b.salvarPlano('f1', 'ex1', {'repsMin': 12, 'repsMax': 8}));
  await lanca('exercício que não existe',
      () => b.salvarPlano('f1', 'nao_existe', {'repsMin': 8, 'repsMax': 12}));
  await b.salvarPlano('f1', 'ex1', {
    'repsMin': 8, 'repsMax': 10, 'series': 3, 'rirAlvo': 2,
    'descansoPlanejadoS': 120, 'incrementoMinimoKg': 2.5,
    'execucao': 'Controle a descida.', 'progressao': 'Topo da faixa em todas as séries.',
  });
  confere('planejamento salvo', (await b.obterPlano('f1', 'ex1'))?['repsMax'] == 10);
  confere('ficha continua 3x10 depois do plano',
      jsonEncode(await b.exportarFichas()) == exportInicial);

  // ---- 6. privacidade do que vai para a IA ----
  final pedido = await ServicoIA.prever(tipo: 'semana', fichaId: 'f1');
  final txt = jsonEncode(pedido);
  confere('sem nome', !txt.contains('João'));
  confere('sem observações de saúde', !txt.contains('joelho'));
  confere('sem nascimento', !txt.contains('1995') && !txt.contains('nascimento'));
  confere('sem fotos', !txt.contains('foto_') && !txt.contains('fotos'));
  confere('sem gravações do sensor', !txt.contains('aceler') && !txt.contains('amostras'));
  confere('janela com 3 sessões', (pedido['periodo'] as Map)['sessoesNaJanela'] == 3, pedido['periodo']);

  // ---- 7. API fora do ar -> o app segue; nova tentativa reaproveita ----
  final srv = Servidor();
  final tmp = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
  srv.porta = tmp.port;
  await tmp.close();
  await b.definirAjuste('ia_provedor', 'http');
  await b.definirAjuste('ia_url', 'http://127.0.0.1:${srv.porta}/avaliar');
  await b.definirAjuste('ia_token', 'tok123');

  await lanca('API fora do ar',
      () => ServicoIA.avaliar(tipo: 'semana', fichaId: 'f1', avaliacaoId: 'aval_a'), 'Sem conexão');
  var av = await b.obterAvaliacao('aval_a');
  confere('avaliação fica salva como erro', av?['estado'] == 'erro', av?['estado']);
  confere('histórico local segue disponível', (await b.listarResultados()).length == 4);
  confere('fichas seguem disponíveis', (await b.listarFichas()).isNotEmpty);

  await srv.subir();
  final r = await ServicoIA.avaliar(tipo: 'semana', fichaId: 'f1', avaliacaoId: 'aval_a');
  confere('nova tentativa conclui', r['estado'] == 'concluida');
  confere('mesma avaliação (não duplicou)', (await b.listarAvaliacoes()).length == 1);
  confere('Idempotency-Key = id da avaliação', srv.ultimoIdempotency == 'aval_a', srv.ultimoIdempotency);
  confere('Authorization enviado', srv.ultimoAuth == 'Bearer tok123');
  confere('resposta não é marcada como demonstração', r['demonstracao'] != true);

  final chamadasAntes = srv.chamadas;
  final r2 = await ServicoIA.avaliar(tipo: 'semana', fichaId: 'f1', avaliacaoId: 'aval_a');
  confere('avaliação concluída não chama a API de novo',
      srv.chamadas == chamadasAntes && r2['estado'] == 'concluida');

  // ---- 8. respostas inválidas da IA ----
  for (final modo in ['outra_avaliacao', 'sessao_falsa', 'carga_absurda', 'exercicio_falso', 'html']) {
    srv.modo = modo;
    final id = 'aval_inv_$modo';
    await lanca('resposta inválida: $modo',
        () => ServicoIA.avaliar(tipo: 'semana', fichaId: 'f1', avaliacaoId: id));
    final a = await b.obterAvaliacao(id);
    confere('$modo: avaliação marcada com erro', a?['estado'] == 'erro');
    confere('$modo: nenhuma sugestão criada',
        (await b.listarSugestoes(avaliacaoId: id)).isEmpty);
  }
  srv.modo = '500';
  await lanca('servidor 500',
      () => ServicoIA.avaliar(tipo: 'semana', fichaId: 'f1', avaliacaoId: 'aval_500'), 'indisponível');

  // ---- 9. aplicar: duas vezes não duplica; treinos passados não mudam ----
  srv.modo = 'ajustar_series';
  final sugestoes = await b.listarSugestoes(avaliacaoId: 'aval_a');
  confere('uma sugestão pendente', sugestoes.length == 1 && sugestoes.first['estado'] == 'pendente');
  final chave = sugestoes.first['chave'] as String;
  final revisaoAntes = jsonDecode(jsonEncode(await b.exportarFichas()))['revisao'] as int;

  final duplo = await Future.wait([
    b.aplicarSugestao(chave).then<Object>((v) => v).catchError((e) => '$e'),
    b.aplicarSugestao(chave).then<Object>((v) => v).catchError((e) => '$e'),
  ]);
  var fichas = await b.listarFichas();
  confere('séries foram para 4 uma única vez',
      fichas.first['exercicios'][0]['series'] == 4, fichas.first['exercicios'][0]);
  confere('revisão das fichas subiu 1 só vez',
      (await b.exportarFichas())['revisao'] == revisaoAntes + 1, duplo);
  confere('meta de reps da ficha intacta (relógio)', fichas.first['exercicios'][0]['reps'] == 10);
  confere('carga da ficha intacta', fichas.first['exercicios'][0]['carga'] == 40);
  final terceiro = await b.aplicarSugestao(chave);
  confere('aplicar de novo devolve jaAplicada', terceiro['jaAplicada'] == true);
  confere('estado aceita',
      (await b.listarSugestoes(avaliacaoId: 'aval_a')).first['estado'] == 'aceita');
  confere('treinos passados intactos depois de aplicar',
      resultadosAntes == jsonEncode(await b.listarResultados()));

  // ---- 10. ficha editada depois da análise -> não sobrescreve ----
  srv.modo = 'ajustar_series';
  await ServicoIA.avaliar(tipo: 'semana', fichaId: 'f1', avaliacaoId: 'aval_c');
  final sc = (await b.listarSugestoes(avaliacaoId: 'aval_c')).first;
  confere('sugestão parte de 4 séries', (sc['alteracao'] as Map)['de'] == 4);
  final editada = (await b.listarFichas()).first;
  (editada['exercicios'] as List)[0]['series'] = 6;
  await b.salvarFicha(editada);
  await lanca('ficha editada depois da análise', () => b.aplicarSugestao(sc['chave'] as String),
      'editada');
  fichas = await b.listarFichas();
  confere('edição do usuário preservada', fichas.first['exercicios'][0]['series'] == 6);
  confere('sugestão virou obsoleta',
      (await b.listarSugestoes(avaliacaoId: 'aval_c')).first['estado'] == 'obsoleta');
  await lanca('obsoleta não aplica depois', () => b.aplicarSugestao(sc['chave'] as String));

  // ---- 11. ignorar ----
  srv.modo = 'sugerir_carga';
  await ServicoIA.avaliar(tipo: 'semana', fichaId: 'f1', avaliacaoId: 'aval_d');
  final sd = (await b.listarSugestoes(avaliacaoId: 'aval_d')).first;
  await b.ignorarSugestao(sd['chave'] as String);
  confere('ignorada registrada',
      (await b.listarSugestoes(avaliacaoId: 'aval_d')).first['estado'] == 'ignorada');
  await lanca('ignorada não aplica', () => b.aplicarSugestao(sd['chave'] as String));

  // ---- 12. sugestão de carga: só "para a próxima sessão", ficha não muda ----
  await ServicoIA.avaliar(tipo: 'semana', fichaId: 'f1', avaliacaoId: 'aval_e');
  final se = (await b.listarSugestoes(avaliacaoId: 'aval_e')).first;
  final cargaFichaAntes = (await b.listarFichas()).first['exercicios'][0]['carga'];
  await b.aplicarSugestao(se['chave'] as String);
  confere('carga sugerida só no planejamento',
      (await b.obterPlano('f1', 'ex1'))?['cargaSugeridaKg'] == 42.5);
  confere('carga da ficha (relógio) não mudou',
      (await b.listarFichas()).first['exercicios'][0]['carga'] == cargaFichaAntes);
  confere('plano anterior preservado ao sugerir carga',
      (await b.obterPlano('f1', 'ex1'))?['repsMax'] == 10);

  // ---- 13. toque duplo ao avaliar ----
  await srv.derrubar();
  await b.definirAjuste('ia_provedor', 'simulado');
  final futuros = await Future.wait([
    ServicoIA.avaliar(tipo: 'semana', fichaId: 'f1', avaliacaoId: 'aval_dup')
        .then<Object>((v) => v).catchError((e) => '$e'),
    ServicoIA.avaliar(tipo: 'semana', fichaId: 'f1', avaliacaoId: 'aval_dup')
        .then<Object>((v) => v).catchError((e) => '$e'),
  ]);
  confere('toque duplo: uma conclui e a outra é barrada',
      futuros.whereType<String>().length == 1 && futuros.whereType<Map>().length == 1, futuros);
  confere('toque duplo: uma avaliação só',
      (await b.listarAvaliacoes()).where((a) => a['id'] == 'aval_dup').length == 1);

  // ---- 14. montar ficha (demonstração) ----
  final antesFichas = jsonEncode(await b.listarFichas());
  final respostas = {
    'objetivo': 'Hipertrofia',
    'experiencia': 'Intermediário',
    'diasDisponiveis': 4,
    'minutosPorSessao': 60,
    'equipamentos': ['maquinas', 'cabos', 'halteres'],
    'musculosPrioritarios': ['peito'],
  };
  final m = await ServicoIA.avaliar(tipo: 'montar', respostasMontagem: respostas);
  confere('montar conclui', m['estado'] == 'concluida');
  confere('montar não mexe nas fichas em uso', antesFichas == jsonEncode(await b.listarFichas()));
  final rasc = ((m['resposta'] as Map)['rascunho'] as Map)['fichas'] as List;
  confere('rascunho com 4 fichas (4 dias)', rasc.length == 4, rasc.length);
  final criada = await b.confirmarFichaDoRascunho(Json.from(rasc.first as Map));
  final lista = await b.listarFichas();
  confere('ficha só entra após confirmar', lista.length == 2 && lista.any((f) => f['id'] == criada['id']));
  confere('ficha antiga intacta', lista.any((f) => f['id'] == 'f1'));
  final planosNovos = await b.listarPlanos(criada['id'] as String);
  confere('plano criado por exercício',
      planosNovos.length == (criada['exercicios'] as List).length);
  final ex0 = (criada['exercicios'] as List).first as Map;
  final pl0 = planosNovos[ex0['id']]!;
  confere('relógio recebe o topo da faixa como meta', ex0['reps'] == pl0['repsMax']);
  confere('carga zerada para definir no primeiro treino', ex0['carga'] == 0);
  await lanca('montar sem respostas',
      () => ServicoIA.avaliar(tipo: 'montar', respostasMontagem: {'objetivo': 'Hipertrofia'}),
      'Faltam respostas');

  // ---- 15. lembrete de revisão ----
  var lem = await b.lembreteRevisao();
  confere('lembrete: histórico de 60 dias sem revisão -> devido', lem['devido'] == true && lem['motivo'] == 'sem_revisao', lem);
  await b.definirAjuste('ia_lembrete_semanas', '12');
  lem = await b.lembreteRevisao();
  confere('lembrete configurável (12 semanas)', lem['devido'] == false && lem['semanas'] == 12, lem);
  await b.definirAjuste('ia_revisao_antecipada', '1');
  lem = await b.lembreteRevisao();
  confere('revisão antecipada', lem['devido'] == true && lem['motivo'] == 'antecipada', lem);
  await ServicoIA.avaliar(tipo: 'revisao', fichaId: 'f1');
  lem = await b.lembreteRevisao();
  confere('revisar zera lembrete e antecipação', lem['devido'] == false && lem['ultimaRevisao'] != null, lem);

  confere('treinos passados intactos no fim',
      resultadosAntes == jsonEncode(await b.listarResultados()));
  confere('medidas e fotos intactas no fim',
      antes['medidas'] == jsonEncode(await db.query('medidas', orderBy: 'id')));

  // ---- 16. exportarParaIA continua sem fotos ----
  final exp = jsonEncode(await b.exportarParaIA());
  confere('exportarParaIA sem fotos', !exp.contains('foto_'));
}
