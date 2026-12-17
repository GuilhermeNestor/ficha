// Núcleo do Personal IA: Dart puro (sem Flutter nem SQLite).
//
// - monta o resumo (fatos calculados no celular) que vai para a IA;
// - valida a resposta da IA (contrato versão 1);
// - gera uma resposta de demonstração (provedor simulado);
// - aplica uma sugestão sobre uma ficha, conferindo se ela mudou.
//
// Nada aqui lê ou grava no banco. Quem chama passa os dados.

import 'dart:convert';

typedef _J = Map<String, dynamic>;

// ---------------------------------------------------------------------------
// Vocabulário
// ---------------------------------------------------------------------------

const musculosIA = <String, String>{
  'peito': 'Peito',
  'costas': 'Costas',
  'ombros': 'Ombros',
  'biceps': 'Bíceps',
  'triceps': 'Tríceps',
  'quadriceps': 'Quadríceps',
  'posteriores': 'Posteriores de coxa',
  'gluteos': 'Glúteos',
  'panturrilhas': 'Panturrilhas',
  'abdomen': 'Abdômen',
};

const equipamentosIA = <String, String>{
  'maquinas': 'Máquinas',
  'cabos': 'Cabos / polias',
  'halteres': 'Halteres',
  'barras': 'Barras e anilhas',
  'corporal': 'Peso do corpo',
};

const respostasEsforco = ['0', '1', '2', '3+', 'nao_sei'];
const niveisDesconforto = ['leve', 'moderado', 'forte'];

const acoesSugestao = [
  'manter',
  'ajustar_series',
  'sugerir_carga',
  'ajustar_plano',
  'trocar_exercicio',
  'revisar_divisao',
  'observar',
];

/// Fontes de dados que uma evidência pode citar além de sessão/exercício
/// (números agregados que o próprio app calculou).
const dadosEvidencia = [
  'volumeSemanalPorMusculo',
  'frequenciaPorMusculo',
  'tendenciaMedidas',
  'revisaoDivisao',
  'equivalentes',
];

/// Ações que o app sabe aplicar. As outras são só informativas.
const acoesAplicaveis = ['ajustar_series', 'sugerir_carga', 'ajustar_plano'];

const camposPlanoAjustaveis = [
  'repsMin',
  'repsMax',
  'rirAlvo',
  'descansoPlanejadoS',
];

const tiposAvaliacao = ['semana', 'revisao', 'montar'];

/// 'semanal' é o relatório automático (todas as fichas juntas). Não aparece
/// nos botões da tela Personal.
const tipoSemanal = 'semanal';
const maxSugestoesSemanal = 3;
const semanasRevisaoDivisao = 6;

/// Mapeamento conservador por nome EXATO (normalizado). Se o nome não está
/// aqui e o exercício não tem músculo confirmado no planejamento, o volume
/// por músculo fica "desconhecido" para ele.
const _mapaMusculos = <String, List<List<String>>>{
  // nome: [diretos, indiretos]
  'SUPINO RETO': [['peito'], ['triceps', 'ombros']],
  'SUPINO INCLINADO': [['peito'], ['triceps', 'ombros']],
  'SUPINO DECLINADO': [['peito'], ['triceps']],
  'CRUCIFIXO': [['peito'], []],
  'CRUZAMENTO DE CABOS': [['peito'], []],
  'TRICEPS CORDA': [['triceps'], []],
  'TRICEPS TESTA': [['triceps'], []],
  'TRICEPS PULLEY': [['triceps'], []],
  'PUXADA FRENTE': [['costas'], ['biceps']],
  'PUXADA ALTA': [['costas'], ['biceps']],
  'REMADA CURVADA': [['costas'], ['biceps']],
  'REMADA BAIXA': [['costas'], ['biceps']],
  'REMADA SENTADA': [['costas'], ['biceps']],
  'ROSCA DIRETA': [['biceps'], []],
  'ROSCA ALTERNADA': [['biceps'], []],
  'ROSCA MARTELO': [['biceps'], []],
  'DESENVOLVIMENTO': [['ombros'], ['triceps']],
  'ELEVACAO LATERAL': [['ombros'], []],
  'AGACHAMENTO': [['quadriceps', 'gluteos'], ['posteriores']],
  'LEG PRESS': [['quadriceps'], ['gluteos']],
  'CADEIRA EXTENSORA': [['quadriceps'], []],
  'MESA FLEXORA': [['posteriores'], []],
  'CADEIRA FLEXORA': [['posteriores'], []],
  'STIFF': [['posteriores'], ['gluteos']],
  'ELEVACAO PELVICA': [['gluteos'], ['posteriores']],
  'PANTURRILHA EM PE': [['panturrilhas'], []],
  'PANTURRILHA SENTADO': [['panturrilhas'], []],
  'ABDOMINAL': [['abdomen'], []],
};

String normalizarNome(String s) {
  const de = 'ÁÀÂÃÄáàâãäÉÈÊËéèêëÍÌÎÏíìîïÓÒÔÕÖóòôõöÚÙÛÜúùûüÇçÑñ';
  const para = 'AAAAAaaaaaEEEEeeeeIIIIiiiiOOOOOoooooUUUUuuuuCcNn';
  final b = StringBuffer();
  for (final r in s.runes) {
    final c = String.fromCharCode(r);
    final i = de.indexOf(c);
    b.write(i >= 0 ? para[i] : c);
  }
  return b.toString().toUpperCase().replaceAll(RegExp(r'\s+'), ' ').trim();
}

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

double? _num(dynamic v) =>
    v is num && v.isFinite ? v.toDouble() : null;

int? _int(dynamic v) => v is num && v.isFinite ? v.toInt() : null;

String _dia(int ms) {
  final d = DateTime.fromMillisecondsSinceEpoch(ms);
  return '${d.year.toString().padLeft(4, '0')}-'
      '${d.month.toString().padLeft(2, '0')}-'
      '${d.day.toString().padLeft(2, '0')}';
}

DateTime _segunda(DateTime d) {
  final dia = DateTime(d.year, d.month, d.day);
  return dia.subtract(Duration(days: dia.weekday - 1));
}

/// Número sem ".0" quando inteiro: 40.0 -> "40", 42.5 -> "42,5".
String fmtNum(num v) {
  if (v == v.roundToDouble()) return v.toInt().toString();
  return v.toString().replaceAll('.', ',');
}

/// Ordem das respostas de esforço da mais perto da falha para a mais longe.
int? rirComoNumero(String? resposta) {
  switch (resposta) {
    case '0':
      return 0;
    case '1':
      return 1;
    case '2':
      return 2;
    case '3+':
      return 3;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Resumo (fatos calculados no celular)
// ---------------------------------------------------------------------------

class ResumoIA {
  ResumoIA._();

  /// Monta o pedido que vai para a IA. Não lê o banco.
  ///
  /// [resultados]: todos os treinos sincronizados (mais novo primeiro ou não).
  /// [esforco]: linhas {resultadoId, exercicioId, serie, resposta, desconforto}.
  /// [planos]: planejamento da ficha em análise, por id de exercício.
  /// [musculosConfirmados]: exercício -> músculo principal definido no
  ///   planejamento (vale mais que o dicionário de nomes).
  static _J montarPedido({
    required String avaliacaoId,
    required String tipo,
    required DateTime agora,
    required _J? ficha,
    required List<_J> resultados,
    required List<_J> esforco,
    required Map<String, _J> planos,
    required Map<String, String> musculosConfirmados,
    required _J? perfil,
    required int? idade,
    required List<_J> medidas,
    _J? respostasMontagem,
  }) {
    if (!tiposAvaliacao.contains(tipo)) {
      throw ArgumentError('Tipo de avaliação inválido.');
    }
    if (tipo != 'montar' && ficha == null) {
      throw ArgumentError('Escolha a ficha em análise.');
    }

    final janelaDias = tipo == 'semana' ? 7 : null;
    final fim = agora.millisecondsSinceEpoch;
    final inicioJanela = janelaDias == null
        ? null
        : DateTime(agora.year, agora.month, agora.day - janelaDias + 1)
            .millisecondsSinceEpoch;

    // Esforço por (resultado, exercício, série).
    final esf = <String, _J>{};
    for (final e in esforco) {
      esf['${e['resultadoId']}|${e['exercicioId']}|${e['serie']}'] = e;
    }

    final pedido = <String, dynamic>{
      'versao': 1,
      'avaliacaoId': avaliacaoId,
      'tipo': tipo,
      'geradoEm': agora.toUtc().toIso8601String(),
      'perfil': _perfilSeguro(perfil, idade),
      'corpo': _corpo(medidas),
    };

    if (tipo == 'montar') {
      pedido['respostas'] = respostasMontagem ?? <String, dynamic>{};
      pedido['faltando'] = _faltandoMontagem(respostasMontagem);
      pedido['volumeSemanalPorMusculo'] = _volumeSemanal(
        resultados: resultados,
        agora: agora,
        musculosConfirmados: musculosConfirmados,
        semanas: 6,
      );
      pedido['sessoes'] = <_J>[];
      pedido['exercicios'] = <_J>[];
      return pedido;
    }

    final fichaId = ficha!['id'] as String;
    final exercicios = (ficha['exercicios'] as List).cast<Map>();

    final doFicha = resultados.where((r) => r['fichaId'] == fichaId).toList()
      ..sort((a, b) =>
          (_int(a['inicio']) ?? 0).compareTo(_int(b['inicio']) ?? 0));

    final naJanela = doFicha.where((r) {
      final i = _int(r['inicio']) ?? 0;
      return inicioJanela == null || i >= inicioJanela;
    }).toList();

    final limiteSessoes = tipo == 'semana' ? 4 : 12;
    final usadas = doFicha.length > limiteSessoes
        ? doFicha.sublist(doFicha.length - limiteSessoes)
        : doFicha;
    // Na semana, as sessões da janela sempre entram.
    final idsUsadas = <String>{
      for (final r in usadas) r['id'] as String,
      for (final r in naJanela) r['id'] as String,
    };
    final sessoesUsadas = doFicha
        .where((r) => idsUsadas.contains(r['id']))
        .toList();

    pedido['fichaEmAnalise'] = {
      'id': fichaId,
      'nome': ficha['nome'],
    };

    pedido['periodo'] = {
      'tipo': tipo == 'semana' ? 'ultimos_7_dias' : 'historico_completo',
      'inicio': inicioJanela != null
          ? _dia(inicioJanela)
          : (doFicha.isEmpty
              ? 'desconhecido'
              : _dia(_int(doFicha.first['inicio']) ?? 0)),
      'fim': _dia(fim),
      'sessoesNaJanela': naJanela.length,
      'sessoesDaFichaNoTotal': doFicha.length,
      'sessoesEnviadas': sessoesUsadas.length,
      'truncado': doFicha.length > sessoesUsadas.length,
    };

    pedido['sessoes'] = [
      for (final r in sessoesUsadas)
        {
          'id': r['id'],
          'data': _dia(_int(r['inicio']) ?? 0),
          'duracaoMin': ((_int(r['duracaoMs']) ?? 0) / 60000).round(),
          'naJanela': naJanela.any((n) => n['id'] == r['id']),
        },
    ];

    pedido['exercicios'] = [
      for (final ex in exercicios)
        _resumoExercicio(
          ex: Map<String, dynamic>.from(ex),
          plano: planos[ex['id']],
          sessoes: sessoesUsadas,
          esforco: esf,
        ),
    ];

    pedido['volumeSemanalPorMusculo'] = _volumeSemanal(
      resultados: resultados,
      agora: agora,
      musculosConfirmados: musculosConfirmados,
      semanas: tipo == 'semana' ? 4 : 8,
    );

    return pedido;
  }


  // -------------------------------------------------------------------------
  // Relatório semanal automático (todas as fichas juntas)
  // -------------------------------------------------------------------------

  /// Pedido do relatório semanal. O CÓDIGO calcula todos os números aqui
  /// (planejado x realizado, séries comparadas uma a uma, volume, frequência,
  /// tendência das medidas); a IA só interpreta. O que falta fica
  /// "desconhecido". Janela: 4 semanas de calendário (seg-dom), a atual
  /// incluída, para um treino sincronizado com atraso cair na semana certa.
  static _J montarSemanal({
    required String avaliacaoId,
    required DateTime agora,
    required List<_J> fichas,
    required List<_J> resultados,
    required List<_J> esforco,
    required Map<String, Map<String, _J>> planosPorFicha,
    required Map<String, List<_J>> versoes,
    required Map<String, String> musculosConfirmados,
    required _J? perfil,
    required int? idade,
    required List<_J> medidas,
    int? ultimaRevisaoDivisaoMs,
  }) {
    final inicioJanela = _segunda(agora).subtract(const Duration(days: 21));
    final inicioMs = inicioJanela.millisecondsSinceEpoch;

    final esf = <String, _J>{};
    for (final e in esforco) {
      esf['${e['resultadoId']}|${e['exercicioId']}|${e['serie']}'] = e;
    }

    final naJanela = resultados
        .where((r) => (_int(r['inicio']) ?? 0) >= inicioMs)
        .toList()
      ..sort((a, b) =>
          (_int(a['inicio']) ?? 0).compareTo(_int(b['inicio']) ?? 0));

    // Semanas de calendário.
    final semanas = <_J>[];
    for (var i = 0; i < 4; i++) {
      final ini = inicioJanela.add(Duration(days: 7 * i));
      final fim = ini.add(const Duration(days: 7));
      final dela = naJanela.where((r) {
        final t = _int(r['inicio']) ?? 0;
        return t >= ini.millisecondsSinceEpoch && t < fim.millisecondsSinceEpoch;
      }).toList();
      final porFicha = <String, int>{};
      for (final r in dela) {
        porFicha['${r['fichaId']}'] = (porFicha['${r['fichaId']}'] ?? 0) + 1;
      }
      semanas.add({
        'inicio': _dia(ini.millisecondsSinceEpoch),
        'sessoes': dela.length,
        'sessoesPorFicha': porFicha,
        'atual': i == 3,
      });
    }

    final inicios = <String, int>{
      for (final r in naJanela) '${r['id']}': _int(r['inicio']) ?? 0,
    };
    final sessoesPedido = <_J>[];
    final exercicios = <_J>[];
    final fichasResumo = <_J>[];
    final idsVistos = <String>{};
    var idsRepetidos = 0;
    var truncado = false;

    for (final f in fichas) {
      final fid = f['id'] as String;
      final doFicha = naJanela.where((r) => r['fichaId'] == fid).toList();
      final usadas =
          doFicha.length > 8 ? doFicha.sublist(doFicha.length - 8) : doFicha;
      for (final r in usadas) {
        sessoesPedido.add({
          'id': r['id'],
          'fichaId': fid,
          'data': _dia(_int(r['inicio']) ?? 0),
          'duracaoMin': ((_int(r['duracaoMs']) ?? 0) / 60000).round(),
          'semanaInicio':
              _dia(_segunda(DateTime.fromMillisecondsSinceEpoch(_int(r['inicio']) ?? 0))
                  .millisecondsSinceEpoch),
        });
      }

      final diretos = <String>{};
      var semMusculo = 0;
      final naSemana = doFicha.where((r) {
        return (_int(r['inicio']) ?? 0) >=
            inicioJanela.add(const Duration(days: 21)).millisecondsSinceEpoch;
      }).length;

      for (final ex in (f['exercicios'] as List).cast<Map>()) {
        final exId = ex['id'] as String;
        if (!idsVistos.add(exId)) {
          idsRepetidos++;
          continue;
        }
        if (exercicios.length >= 60) {
          truncado = true;
          continue;
        }
        final resumo = _resumoExercicio(
          ex: Map<String, dynamic>.from(ex),
          plano: planosPorFicha[fid]?[exId],
          sessoes: usadas,
          esforco: esf,
        );
        final mus = _musculosDoExercicio(
            exId, '${ex['nome']}', musculosConfirmados);
        if (mus is Map) {
          diretos.addAll((mus['diretos'] as List).cast<String>());
        } else {
          semMusculo++;
        }
        final sess = (resumo['sessoes'] as List).cast<_J>();
        _planejadoVsFeito(sess, exId, versoes[fid], inicios,
            resumo['plano'] is Map ? resumo['plano'] as Map : null);
        resumo['fichaId'] = fid;
        resumo['musculos'] = mus;
        resumo['comparacaoSeries'] = _compararSeries(
            sess.where((x) => x['series'] is List).toList());
        exercicios.add(resumo);
      }

      fichasResumo.add({
        'id': fid,
        'nome': f['nome'],
        'sessoesNaSemanaAtual': naSemana,
        'sessoesNas4Semanas': doFicha.length,
        'versoesDaFichaNaJanela': (versoes[fid] ?? const <_J>[])
            .where((v) => (_int(v['desde']) ?? 0) >= inicioMs)
            .length,
        'musculosDiretos': diretos.toList()..sort(),
        'exerciciosSemMusculoConhecido': semMusculo,
      });
    }

    // Equivalentes: mesmo nome em fichas diferentes. O app não sabe se é o
    // mesmo equipamento; por isso vai marcado e a IA deve tratar com cautela.
    final porNome = <String, List<_J>>{};
    for (final e in exercicios) {
      porNome.putIfAbsent(normalizarNome('${e['nome']}'), () => []).add(e);
    }
    final equivalentes = <_J>[];
    for (final g in porNome.entries) {
      final fichasDoGrupo = {for (final e in g.value) e['fichaId']};
      if (g.value.length < 2 || fichasDoGrupo.length < 2) continue;
      final juntas = <_J>[
        for (final e in g.value)
          for (final x in (e['sessoes'] as List).cast<_J>())
            if (x['series'] is List) {...x, 'fichaId': e['fichaId']},
      ]..sort((a, b) {
          final c = '${a['data']}'.compareTo('${b['data']}');
          return c != 0 ? c : '${a['sessaoId']}'.compareTo('${b['sessaoId']}');
        });
      equivalentes.add({
        'nome': g.key,
        'criterio': 'mesmo_nome',
        'aviso': 'Mesmo nome em fichas diferentes; o app não confirma que '
            'seja o mesmo equipamento.',
        'exercicios': [
          for (final e in g.value)
            {'exercicioId': e['exercicioId'], 'fichaId': e['fichaId']},
        ],
        'comparacaoSeries': _compararSeries(juntas),
      });
    }

    // Último treino conhecido (qualquer data) e semanas desde a última revisão.
    int? ultimoMs;
    int? primeiroMs;
    for (final r in resultados) {
      final t = _int(r['inicio']);
      if (t == null) continue;
      if (ultimoMs == null || t > ultimoMs) ultimoMs = t;
      if (primeiroMs == null || t < primeiroMs) primeiroMs = t;
    }

    final corpo = _corpo(medidas);
    corpo['tendencia'] = {
      for (final k in const ['pesoKg', 'gorduraPct', 'cinturaCm'])
        k: corpo[k] is List
            ? _tendenciaMedida((corpo[k] as List).cast<Map>())
            : 'desconhecido',
    };

    return {
      'versao': 1,
      'avaliacaoId': avaliacaoId,
      'tipo': tipoSemanal,
      'geradoEm': agora.toUtc().toIso8601String(),
      'ultimoTreino': ultimoMs == null ? 'desconhecido' : _dia(ultimoMs),
      'perfil': _perfilSeguro(perfil, idade),
      'corpo': corpo,
      'periodo': {
        'tipo': 'quatro_semanas_de_calendario',
        'inicio': _dia(inicioMs),
        'fim': _dia(agora.millisecondsSinceEpoch),
        'sessoesNaJanela': naJanela.length,
        'sessoesNaSemanaAtual': semanas.last['sessoes'],
        'semanas': semanas,
        'truncado': truncado,
        'exerciciosIgnoradosPorIdRepetido': idsRepetidos,
      },
      'fichas': fichasResumo,
      'sessoes': sessoesPedido,
      'exercicios': exercicios,
      'equivalentes': equivalentes,
      'volumeSemanalPorMusculo': _volumeSemanal(
        resultados: resultados,
        agora: agora,
        musculosConfirmados: musculosConfirmados,
        semanas: 4,
      ),
      'frequenciaPorMusculo': _frequenciaMusculos(
        resultados: naJanela,
        inicioJanela: inicioJanela,
        musculosConfirmados: musculosConfirmados,
      ),
      'revisaoDivisao': _revisaoDivisao(
        agora: agora,
        ultimaRevisaoMs: ultimaRevisaoDivisaoMs,
        primeiroTreinoMs: primeiroMs,
        fichas: fichasResumo,
      ),
    };
  }

  /// Músculos diretos/indiretos de um exercício, ou "desconhecido".
  static dynamic _musculosDoExercicio(
      String exId, String nome, Map<String, String> confirmados) {
    final confirmado = confirmados[exId];
    final padrao = _mapaMusculos[normalizarNome(nome)];
    if (confirmado != null && musculosIA.containsKey(confirmado)) {
      return {
        'diretos': [confirmado],
        'indiretos': padrao == null
            ? <String>[]
            : padrao[1].where((m) => m != confirmado).toList(),
        'origem': 'planejamento',
      };
    }
    if (padrao != null) {
      return {
        'diretos': padrao[0],
        'indiretos': padrao[1],
        'origem': 'nome_do_exercicio',
      };
    }
    return 'desconhecido';
  }

  /// Versão da ficha que valia no instante [inicioMs] (a última com
  /// desde <= inicio), ou null se o treino é anterior a qualquer versão
  /// conhecida: aí não se sabe o que estava planejado.
  static _J? _versaoEm(List<_J>? versoes, int inicioMs) {
    _J? achada;
    for (final v in versoes ?? const <_J>[]) {
      if ((_int(v['desde']) ?? 0) <= inicioMs) achada = v;
    }
    return achada;
  }

  /// Planejado x realizado por sessão (acrescenta 'planejadoVsFeito').
  /// O planejado vem da ficha VIGENTE NO DIA do treino, não da de hoje.
  static void _planejadoVsFeito(List<_J> sessoes, String exId,
      List<_J>? versoes, Map<String, int> inicios, Map? plano) {
    for (final s in sessoes) {
      final series = s['series'];
      if (series is! List) {
        s['planejadoVsFeito'] = 'desconhecido';
        continue;
      }
      final lista = series.cast<Map>();
      final cargas = lista.map((x) => _num(x['cargaKg'])).whereType<double>();

      final ini = inicios['${s['sessaoId']}'];
      final versao = ini == null ? null : _versaoEm(versoes, ini);
      Map? exVersao;
      if (versao != null) {
        final exs = ((versao['ficha'] as Map)['exercicios'] as List).cast<Map>();
        for (final e in exs) {
          if (e['id'] == exId) exVersao = e;
        }
      }

      s['planejadoVsFeito'] = {
        'fichaVigenteDesde':
            versao == null ? 'desconhecido' : _dia(_int(versao['desde']) ?? 0),
        'seriesPlanejadas': exVersao == null
            ? 'desconhecido'
            : (_int(exVersao['series']) ?? 'desconhecido'),
        'repsPlanejadas': exVersao == null
            ? 'desconhecido'
            : (_int(exVersao['reps']) ?? 'desconhecido'),
        'cargaPlanejadaKg': exVersao == null
            ? 'desconhecido'
            : (_num(exVersao['carga']) ?? 'desconhecido'),
        'seriesFeitas': lista.length,
        'repsFeitas': [for (final x in lista) _int(x['reps']) ?? 'desconhecido'],
        'cargaMaxUsadaKg': cargas.isEmpty
            ? 'desconhecido'
            : cargas.reduce((a, b) => a > b ? a : b),
        // O plano de hipertrofia (faixa de reps) não é versionado: é o de hoje.
        'faixaDoPlanoAtual': plano != null &&
                _int(plano['repsMin']) != null &&
                _int(plano['repsMax']) != null
            ? {'min': _int(plano['repsMin']), 'max': _int(plano['repsMax'])}
            : 'desconhecido',
      };
    }
  }

  /// Dias por semana em que cada músculo recebeu série DIRETA.
  static _J _frequenciaMusculos({
    required List<_J> resultados,
    required DateTime inicioJanela,
    required Map<String, String> musculosConfirmados,
  }) {
    final semanas = <String, Map<String, Set<String>>>{};
    var total = 0, mapeadas = 0;
    for (final r in resultados) {
      final ini = _int(r['inicio']);
      final series = r['seriesRealizadas'];
      if (ini == null || series is! List) continue;
      final dia = _dia(ini);
      final sem = _dia(_segunda(DateTime.fromMillisecondsSinceEpoch(ini))
          .millisecondsSinceEpoch);
      for (final s in series) {
        if (s is! Map) continue;
        total++;
        final mus = _musculosDoExercicio(
            '${s['exercicioId']}', '${s['exercicioNome']}', musculosConfirmados);
        if (mus is! Map) continue;
        mapeadas++;
        for (final m in (mus['diretos'] as List).cast<String>()) {
          semanas
              .putIfAbsent(sem, () => {})
              .putIfAbsent(m, () => <String>{})
              .add(dia);
        }
      }
    }
    if (total == 0 || mapeadas == 0) {
      return {
        'status': 'indisponivel',
        'motivo': total == 0
            ? 'Sem séries detalhadas no período.'
            : 'Nenhum exercício com músculo conhecido.',
      };
    }
    final chaves = semanas.keys.toList()..sort();
    final media = <String, double>{};
    final musculos = <String>{for (final m in semanas.values) ...m.keys};
    for (final m in musculos) {
      final dias = [for (final c in chaves) semanas[c]![m]?.length ?? 0];
      media[m] = double.parse(
          (dias.fold<int>(0, (a, b) => a + b) / 4).toStringAsFixed(2));
    }
    return {
      'status': 'ok',
      'semanas': [
        for (final c in chaves)
          {
            'semanaInicio': c,
            'diasPorMusculo': {
              for (final e in semanas[c]!.entries) e.key: e.value.length,
            },
          },
      ],
      'mediaDiasPorSemana': media,
    };
  }

  static _J _revisaoDivisao({
    required DateTime agora,
    required int? ultimaRevisaoMs,
    required int? primeiroTreinoMs,
    required List<_J> fichas,
  }) {
    int? semanasDesde;
    var devida = false;
    var motivo = 'em_dia';
    final limite = semanasRevisaoDivisao * 7;
    if (ultimaRevisaoMs != null) {
      final d = agora
          .difference(DateTime.fromMillisecondsSinceEpoch(ultimaRevisaoMs))
          .inDays;
      semanasDesde = d ~/ 7;
      if (d >= limite) {
        devida = true;
        motivo = 'prazo';
      }
    } else if (primeiroTreinoMs != null) {
      final d = agora
          .difference(DateTime.fromMillisecondsSinceEpoch(primeiroTreinoMs))
          .inDays;
      if (d >= limite) {
        devida = true;
        motivo = 'nunca_revisada';
      }
    }
    return {
      'devida': devida,
      'motivo': motivo,
      'semanasDesdeUltima': semanasDesde ?? 'desconhecido',
      'intervaloSemanas': semanasRevisaoDivisao,
      'divisaoAtual': [
        for (final f in fichas)
          {'ficha': f['nome'], 'musculosDiretos': f['musculosDiretos']},
      ],
    };
  }

  static dynamic _tendenciaMedida(List<Map> serie) {
    if (serie.length < 2) return 'desconhecido';
    final a = serie.first, b = serie.last;
    final va = _num(a['valor']), vb = _num(b['valor']);
    final da = DateTime.tryParse('${a['data']}');
    final db = DateTime.tryParse('${b['data']}');
    if (va == null || vb == null || da == null || db == null) {
      return 'desconhecido';
    }
    final dias = db.difference(da).inDays;
    final delta = double.parse((vb - va).toStringAsFixed(2));
    return {
      'primeiro': {'data': a['data'], 'valor': va},
      'ultimo': {'data': b['data'], 'valor': vb},
      'variacao': delta,
      'dias': dias,
      'variacaoPorSemana':
          dias > 0 ? double.parse((delta / dias * 7).toStringAsFixed(2)) : 'desconhecido',
      'medidas': serie.length,
    };
  }

  /// Versões públicas (usadas no envio do histórico ao servidor).
  static _J planoPublicoParaEnvio(_J p) => _planoPublico(p);
  static _J perfilSeguroParaEnvio(_J? p, int? idade) => _perfilSeguro(p, idade);

  static _J _perfilSeguro(_J? p, int? idade) {
    dynamic d(dynamic v) => v ?? 'desconhecido';
    return {
      'idade': d(idade),
      'sexo': d(p?['sexo']),
      'alturaCm': d(p?['alturaCm']),
      'objetivo': d(p?['objetivo']),
      'nivel': d(p?['nivel']),
      'diasPorSemana': d(p?['diasPorSemana']),
      'pesoMetaKg': d(p?['pesoMetaKg']),
      'gorduraMetaPct': d(p?['gorduraMetaPct']),
    };
  }

  static _J _corpo(List<_J> medidas) {
    final ordenadas = [...medidas]
      ..sort((a, b) => (_int(a['data']) ?? 0).compareTo(_int(b['data']) ?? 0));

    List<_J> serie(String chave) {
      final r = <_J>[];
      for (final m in ordenadas) {
        final v = _num(m[chave]);
        if (v != null) r.add({'data': _dia(_int(m['data']) ?? 0), 'valor': v});
      }
      return r.length > 6 ? r.sublist(r.length - 6) : r;
    }

    final peso = serie('pesoKg');
    final gordura = serie('gorduraPct');
    final cintura = serie('cinturaCm');

    return {
      'pesoKg': peso.isEmpty ? 'desconhecido' : peso,
      'gorduraPct': gordura.isEmpty ? 'desconhecido' : gordura,
      'cinturaCm': cintura.isEmpty ? 'desconhecido' : cintura,
    };
  }

  static List<String> _faltandoMontagem(_J? r) {
    final falta = <String>[];
    if (r == null) return ['objetivo', 'experiencia', 'diasDisponiveis',
      'minutosPorSessao', 'equipamentos', 'musculosPrioritarios'];
    if ((r['objetivo'] as String?)?.isNotEmpty != true) falta.add('objetivo');
    if ((r['experiencia'] as String?)?.isNotEmpty != true) {
      falta.add('experiencia');
    }
    if (_int(r['diasDisponiveis']) == null) falta.add('diasDisponiveis');
    if (_int(r['minutosPorSessao']) == null) falta.add('minutosPorSessao');
    if (r['equipamentos'] is! List || (r['equipamentos'] as List).isEmpty) {
      falta.add('equipamentos');
    }
    if (r['musculosPrioritarios'] is! List) falta.add('musculosPrioritarios');
    return falta;
  }

  static _J _resumoExercicio({
    required _J ex,
    required _J? plano,
    required List<_J> sessoes,
    required Map<String, _J> esforco,
  }) {
    final exId = ex['id'] as String;
    final nomeAtual = normalizarNome(ex['nome'] as String);

    var nomeDiferente = 0;
    var semSeries = 0;
    final saida = <_J>[];

    for (final r in sessoes) {
      final rid = r['id'] as String;
      final todas = r['seriesRealizadas'];
      final lista = <_J>[];
      var nomeOutro = false;

      if (todas is List) {
        for (final s in todas) {
          if (s is! Map || s['exercicioId'] != exId) continue;
          if (normalizarNome('${s['exercicioNome']}') != nomeAtual) {
            nomeOutro = true;
            continue;
          }
          lista.add(Map<String, dynamic>.from(s));
        }
      }

      if (nomeOutro && lista.isEmpty) {
        // Mesmo ID, mas o nome mudou: pode ser outro exercício/máquina.
        nomeDiferente++;
        continue;
      }

      double? ultimaCarga;
      final cargas = r['cargas'];
      if (cargas is List) {
        for (final c in cargas) {
          if (c is Map && c['exercicioId'] == exId) {
            ultimaCarga = _num(c['ultimaCarga']);
          }
        }
      }

      if (lista.isEmpty) {
        if (todas is! List) semSeries++;
        // Sem séries detalhadas: só a última carga conhecida, se houver.
        if (ultimaCarga != null || todas is! List) {
          saida.add({
            'sessaoId': rid,
            'data': _dia(_int(r['inicio']) ?? 0),
            'series': 'desconhecido',
            'ultimaCargaKg': ultimaCarga ?? 'desconhecido',
            'rirUltimaSerie': 'desconhecido',
            'desconfortoUltimaSerie': 'desconhecido',
          });
        }
        continue;
      }

      lista.sort((a, b) =>
          (_int(a['serie']) ?? 0).compareTo(_int(b['serie']) ?? 0));
      final ultimo = _int(lista.last['serie']) ?? 0;
      final reg = esforco['$rid|$exId|$ultimo'];

      saida.add({
        'sessaoId': rid,
        'data': _dia(_int(r['inicio']) ?? 0),
        'series': [
          for (final s in lista)
            {
              'n': _int(s['serie']),
              'reps': _int(s['repeticoes']),
              'cargaKg': _num(s['carga']),
              'meta': _int(s['meta']),
              'motivoFim': s['motivo'],
            },
        ],
        'ultimaCargaKg': ultimaCarga ?? 'desconhecido',
        'rirUltimaSerie': (reg?['resposta'] as String?) ?? 'desconhecido',
        'desconfortoUltimaSerie':
            (reg?['desconforto'] as String?) ?? 'nenhum_registrado',
      });
    }

    return {
      'exercicioId': exId,
      'nome': ex['nome'],
      'planejadoFicha': {
        'series': ex['series'],
        'reps': ex['reps'],
        'cargaKg': ex['carga'],
        'descansoS': ex['descanso'],
      },
      'plano': plano == null ? 'desconhecido' : _planoPublico(plano),
      'sessoes': saida,
      'sessoesComNomeDiferente': nomeDiferente,
      'sessoesSemSeriesDetalhadas': semSeries,
      'origemContagem': 'desconhecida',
      'tendencia': tendencia(saida),
    };
  }

  static _J _planoPublico(_J p) => {
        for (final k in const [
          'objetivoPrincipal',
          'objetivoSecundario',
          'musculoPrincipal',
          'repsMin',
          'repsMax',
          'series',
          'descansoPlanejadoS',
          'rirAlvo',
          'execucao',
          'progressao',
          'incrementoMinimoKg',
          'cargaSugeridaKg',
        ])
          if (p[k] != null) k: p[k],
      };

  /// Tendência entre as duas últimas sessões com séries detalhadas.
  static _J tendencia(List<_J> sessoes) {
    final comSeries = sessoes.where((s) => s['series'] is List).toList();
    if (comSeries.length < 2) {
      return {
        'status': 'insuficiente',
        'detalhe': 'Menos de 2 sessões com séries detalhadas.',
        'esforcoConhecido': false,
      };
    }
    final a = comSeries[comSeries.length - 2];
    final b = comSeries[comSeries.length - 1];
    final sa = (a['series'] as List).cast<Map>();
    final sb = (b['series'] as List).cast<Map>();

    double cargaMax(List<Map> l) => l
        .map((s) => _num(s['cargaKg']) ?? 0)
        .fold<double>(0, (m, v) => v > m ? v : m);

    int total(List<Map> l) =>
        l.fold<int>(0, (n, s) => n + (_int(s['reps']) ?? 0));

    final conhecido = rirComoNumero(a['rirUltimaSerie'] as String?) != null &&
        rirComoNumero(b['rirUltimaSerie'] as String?) != null;

    if ((cargaMax(sa) - cargaMax(sb)).abs() > 0.01) {
      return {
        'status': 'carga_mudou',
        'detalhe':
            'Carga ${fmtNum(cargaMax(sa))} kg -> ${fmtNum(cargaMax(sb))} kg.',
        'esforcoConhecido': conhecido,
      };
    }
    if (sa.length != sb.length) {
      return {
        'status': 'insuficiente',
        'detalhe': 'Número de séries diferente entre as sessões.',
        'esforcoConhecido': conhecido,
      };
    }

    final ta = total(sa), tb = total(sb);
    return {
      'status': tb > ta ? 'subindo' : (tb < ta ? 'caindo' : 'estavel'),
      'detalhe': 'Total de repetições $ta -> $tb com '
          '${fmtNum(cargaMax(sb))} kg.',
      'esforcoConhecido': conhecido,
    };
  }

  static _J _volumeSemanal({
    required List<_J> resultados,
    required DateTime agora,
    required Map<String, String> musculosConfirmados,
    required int semanas,
  }) {
    final inicioJanela = _segunda(agora).subtract(Duration(days: 7 * (semanas - 1)));
    final porSemana = <String, Map<String, List<int>>>{};
    var mapeadas = 0, semMapa = 0, total = 0;

    for (final r in resultados) {
      final ini = _int(r['inicio']);
      final series = r['seriesRealizadas'];
      if (ini == null || series is! List) continue;
      final data = DateTime.fromMillisecondsSinceEpoch(ini);
      if (data.isBefore(inicioJanela)) continue;
      final chave = _dia(_segunda(data).millisecondsSinceEpoch);

      for (final s in series) {
        if (s is! Map) continue;
        total++;
        final exId = '${s['exercicioId']}';
        List<String> diretos;
        List<String> indiretos;

        final confirmado = musculosConfirmados[exId];
        final padrao = _mapaMusculos[normalizarNome('${s['exercicioNome']}')];

        if (confirmado != null && musculosIA.containsKey(confirmado)) {
          diretos = [confirmado];
          indiretos = padrao == null
              ? <String>[]
              : padrao[1].where((m) => m != confirmado).toList();
        } else if (padrao != null) {
          diretos = padrao[0];
          indiretos = padrao[1];
        } else {
          semMapa++;
          continue;
        }

        mapeadas++;
        final mapa = porSemana.putIfAbsent(chave, () => {});
        for (final m in diretos) {
          (mapa.putIfAbsent(m, () => [0, 0]))[0]++;
        }
        for (final m in indiretos) {
          (mapa.putIfAbsent(m, () => [0, 0]))[1]++;
        }
      }
    }

    if (total == 0 || mapeadas == 0) {
      return {
        'status': 'indisponivel',
        'motivo': total == 0
            ? 'Sem séries detalhadas no período.'
            : 'Nenhum exercício com músculo conhecido.',
      };
    }

    final chaves = porSemana.keys.toList()..sort();
    return {
      'status': semMapa == 0 ? 'ok' : 'parcial',
      'seriesSemMapeamento': semMapa,
      'seriesMapeadas': mapeadas,
      'semanas': [
        for (final c in chaves)
          {
            'semanaInicio': c,
            'musculos': {
              for (final e in porSemana[c]!.entries)
                e.key: {'direto': e.value[0], 'indireto': e.value[1]},
            },
          },
      ],
    };
  }
}


// ---------------------------------------------------------------------------
// Comparação série a série
// ---------------------------------------------------------------------------

/// Compara as DUAS últimas sessões com séries detalhadas, série por série
/// (não só a carga máxima). Cada item de [sessoes] traz sessaoId, data,
/// series [{n, reps, cargaKg}] e rirUltimaSerie. Dado ausente = desconhecido.
_J _compararSeries(List<_J> sessoes) {
  if (sessoes.length < 2) {
    return {
      'status': 'insuficiente',
      'detalhe': 'Menos de 2 sessões com séries detalhadas.',
    };
  }
  final a = sessoes[sessoes.length - 2];
  final b = sessoes[sessoes.length - 1];
  final sa = (a['series'] as List).cast<Map>();
  final sb = (b['series'] as List).cast<Map>();
  final n = sa.length > sb.length ? sa.length : sb.length;

  final linhas = <_J>[];
  var melhores = 0, piores = 0, iguais = 0, semComparar = 0;

  for (var i = 0; i < n; i++) {
    final x = i < sa.length ? sa[i] : null;
    final y = i < sb.length ? sb[i] : null;
    if (x == null || y == null) {
      semComparar++;
      linhas.add({
        'n': i + 1,
        'antes': x == null ? 'ausente' : _paraLinha(x),
        'agora': y == null ? 'ausente' : _paraLinha(y),
        'resultado': 'serie_ausente',
      });
      continue;
    }
    final ra = _int(x['reps']), rb = _int(y['reps']);
    final ca = _num(x['cargaKg']), cb = _num(y['cargaKg']);
    String resultado;
    if (ra == null || rb == null || ca == null || cb == null) {
      resultado = 'desconhecido';
      semComparar++;
    } else if ((ca - cb).abs() > 0.01) {
      resultado = cb > ca ? 'carga_maior' : 'carga_menor';
      semComparar++;
    } else if (rb > ra) {
      resultado = 'mais_reps';
      melhores++;
    } else if (rb < ra) {
      resultado = 'menos_reps';
      piores++;
    } else {
      resultado = 'igual';
      iguais++;
    }
    linhas.add({
      'n': i + 1,
      'antes': _paraLinha(x),
      'agora': _paraLinha(y),
      if (ra != null && rb != null) 'variacaoReps': rb - ra,
      if (ca != null && cb != null)
        'variacaoCargaKg': double.parse((cb - ca).toStringAsFixed(2)),
      'resultado': resultado,
    });
  }

  String status;
  if (melhores + piores + iguais == 0) {
    status = 'nao_comparavel';
  } else if (melhores > 0 && piores == 0) {
    status = 'subindo';
  } else if (piores > 0 && melhores == 0) {
    status = 'caindo';
  } else if (melhores > 0 && piores > 0) {
    status = 'misto';
  } else {
    status = 'estavel';
  }

  return {
    'status': status,
    'sessaoAnterior': {'sessaoId': a['sessaoId'], 'data': a['data']},
    'sessaoAtual': {'sessaoId': b['sessaoId'], 'data': b['data']},
    'series': linhas,
    'seriesMaisReps': melhores,
    'seriesMenosReps': piores,
    'seriesIguais': iguais,
    'seriesNaoComparaveis': semComparar,
    'rirUltimaSerieAnterior': a['rirUltimaSerie'] ?? 'desconhecido',
    'rirUltimaSerieAtual': b['rirUltimaSerie'] ?? 'desconhecido',
  };
}

_J _paraLinha(Map s) => {
      'reps': _int(s['reps']) ?? 'desconhecido',
      'cargaKg': _num(s['cargaKg']) ?? 'desconhecido',
    };

// ---------------------------------------------------------------------------
// Validação da resposta da IA (contrato versão 1)
// ---------------------------------------------------------------------------

class RespostaInvalida implements Exception {
  RespostaInvalida(this.mensagem);
  final String mensagem;

  @override
  String toString() => 'Resposta da IA inválida: $mensagem';
}


class _Contexto {
  _Contexto({
    required this.pedido,
    required this.semanal,
    required this.numeros,
    required this.fatos,
  });
  final _J pedido;
  final bool semanal;
  final Set<String> numeros;
  final Map<String, Map<String, _Fato>> fatos;
}

/// O que realmente aconteceu num exercício numa sessão (cargas, repetições, data).
class _Fato {
  String? data;
  final Set<String> cargas = {};
  final Set<String> reps = {};
  double cargaMax = 0;
}

/// Fatos por (exercício, sessão), do pedido e das consultas do agente. Impede
/// "12 repetições com 50 kg" num exercício que nem estava naquela sessão.
Map<String, Map<String, _Fato>> _fatosDeSessoes(_J pedido) {
  final fatos = <String, Map<String, _Fato>>{};
  void reg(String exId, Map item) {
    final f = (fatos[exId] ??= {}).putIfAbsent('${item['sessaoId']}', () => _Fato());
    if (item['data'] is String) f.data = item['data'] as String;
    void carga(dynamic v) {
      if (v is num && v.isFinite) {
        f.cargas.add(_canonNum(v));
        if (v > f.cargaMax) f.cargaMax = v.toDouble();
      }
    }

    void rep(dynamic v) {
      if (v is num && v.isFinite) f.reps.add(_canonNum(v));
    }

    for (final x in (item['series'] as List)) {
      if (x is Map) {
        rep(x['reps']);
        carga(x['cargaKg']);
      }
    }
    carga(item['ultimaCargaKg']);
    final pf = item['planejadoVsFeito'];
    if (pf is Map) {
      carga(pf['cargaMaxUsadaKg']);
      carga(pf['cargaPlanejadaKg']);
      if (pf['repsFeitas'] is List) {
        for (final r in pf['repsFeitas'] as List) {
          rep(r);
        }
      }
    }
  }

  void visitar(dynamic v, String? exCtx) {
    if (v is List) {
      for (final x in v) {
        visitar(x, exCtx);
      }
      return;
    }
    if (v is! Map) return;
    final exId = v['exercicioId'] is String ? v['exercicioId'] as String : exCtx;
    if (v['sessaoId'] is String && v['series'] is List && exId != null) reg(exId, v);
    for (final x in v.values) {
      visitar(x, exId);
    }
  }

  visitar(pedido['exercicios'], null);
  visitar(pedido['consultas'], null);
  return fatos;
}

String _canonNum(num v) => v == v.roundToDouble() ? v.toInt().toString() : v.toString();

/// Números "kg", "reps" e datas ISO do texto precisam bater com A MESMA
/// sessão e exercício da evidência.
void _conferirFato(String t, _Fato f, String exId, String sessaoId) {
  for (final m in RegExp(r'(\d+(?:[.,]\d+)?)\s*kg\b', caseSensitive: false).allMatches(t)) {
    if (!f.cargas.contains(_canonNumero(m.group(1)!))) {
      throw RespostaInvalida(
          'a evidência cita ${m.group(1)} kg, mas essa carga não foi usada em $exId na sessão $sessaoId.');
    }
  }
  for (final m in RegExp(r'(\d+)\s*(?:reps?\b|repeti)', caseSensitive: false).allMatches(t)) {
    if (!f.reps.contains(_canonNumero(m.group(1)!))) {
      throw RespostaInvalida(
          'a evidência cita ${m.group(1)} repetições, mas nenhuma série de $exId na sessão $sessaoId teve isso.');
    }
  }
  for (final m in RegExp(r'\b(\d{4}-\d{2}-\d{2})\b').allMatches(t)) {
    if (f.data != null && m.group(1) != f.data) {
      throw RespostaInvalida(
          'a evidência cita a data ${m.group(1)}, mas a sessão $sessaoId é de ${f.data}.');
    }
  }
}

void _idsDeSessaoEm(dynamic v, Set<String> saida) {
  if (v is List) {
    for (final x in v) {
      _idsDeSessaoEm(x, saida);
    }
  } else if (v is Map) {
    v.forEach((k, x) {
      if (k == 'sessaoId' && x is String) {
        saida.add(x);
      } else {
        _idsDeSessaoEm(x, saida);
      }
    });
  }
}

String _canonNumero(String t) {
  final v = double.parse(t.replaceAll(',', '.'));
  return v == v.roundToDouble() ? v.toInt().toString() : v.toString();
}

/// Todos os números que aparecem no pedido (para conferir a evidência).
Set<String> _numerosDoPedido(_J pedido) {
  final r = RegExp(r'\d+(?:\.\d+)?');
  return {
    for (final m in r.allMatches(jsonEncode(pedido))) _canonNumero(m.group(0)!),
  };
}

/// No relatório semanal, todo número "relevante" citado numa evidência
/// precisa existir nos dados enviados: a IA não pode inventar cifras.
/// Relevante = decimal ou maior que 12 (contagens pequenas passam).
void _conferirNumeros(String texto, _Contexto ctx) {
  if (!ctx.semanal) return;
  for (final m in RegExp(r'\d+(?:[.,]\d+)?').allMatches(texto)) {
    final bruto = m.group(0)!;
    final decimal = bruto.contains(',') || bruto.contains('.');
    final v = double.parse(bruto.replaceAll(',', '.'));
    if (!decimal && v <= 12) continue;
    if (!ctx.numeros.contains(_canonNumero(bruto))) {
      throw RespostaInvalida(
          'a evidência cita o número $bruto, que não está nos dados enviados.');
    }
  }
}

class ValidacaoIA {
  ValidacaoIA._();

  static String _texto(dynamic v, String campo, int max,
      {bool obrigatorio = true}) {
    if (v == null && !obrigatorio) return '';
    if (v is! String) throw RespostaInvalida('$campo deve ser texto.');
    final t = v.trim();
    if (obrigatorio && t.isEmpty) throw RespostaInvalida('$campo vazio.');
    if (t.length > max) throw RespostaInvalida('$campo muito longo.');
    return t;
  }

  static int _inteiro(dynamic v, String campo, int min, int max) {
    if (v is! num || !v.isFinite || v != v.truncateToDouble()) {
      throw RespostaInvalida('$campo deve ser inteiro.');
    }
    if (v < min || v > max) {
      throw RespostaInvalida('$campo fora do limite ($min a $max).');
    }
    return v.toInt();
  }

  static double _decimal(dynamic v, String campo, double min, double max) {
    if (v is! num || !v.isFinite) {
      throw RespostaInvalida('$campo deve ser número.');
    }
    if (v < min || v > max) {
      throw RespostaInvalida('$campo fora do limite.');
    }
    return v.toDouble();
  }

  /// Chaves que significariam "a IA aplicou/mudou a ficha sozinha": nunca aceitas (igual a validar.js).
  static const _chavesAplicacao = [
    'aplicar', 'aplicado', 'aplicada', 'autoAplicar', 'aplicarAgora', 'aplicadoAutomaticamente',
  ];

  static void _recusarAplicacao(Map m) {
    for (final k in _chavesAplicacao) {
      if (m.containsKey(k)) {
        throw RespostaInvalida('a IA não pode aplicar alterações: só sugerir (o usuário aceita no app).');
      }
    }
  }

  /// Valida e devolve uma cópia só com os campos conhecidos.
  /// Lança [RespostaInvalida] se algo estiver fora do contrato.
  static _J validarResposta(dynamic bruta, _J pedido) {
    if (bruta is! Map) throw RespostaInvalida('formato inesperado.');
    final r = Map<String, dynamic>.from(bruta);
    _recusarAplicacao(r);

    if (r['versao'] != 1) throw RespostaInvalida('versão não suportada.');
    if (r['avaliacaoId'] != pedido['avaliacaoId']) {
      throw RespostaInvalida('avaliação diferente da pedida.');
    }
    final tipo = pedido['tipo'] as String;
    if (r['tipo'] != tipo) throw RespostaInvalida('tipo diferente do pedido.');

    final sessoesValidas = <String>{
      for (final s in (pedido['sessoes'] as List? ?? const []))
        (s as Map)['id'] as String,
    };
    // Sessões que o agente consultou pelas ferramentas também são evidência
    // real (vieram do banco do usuário e ficam no pedido arquivado).
    _idsDeSessaoEm(pedido['consultas'], sessoesValidas);
    final exerciciosPedido = <String, Map>{
      for (final e in (pedido['exercicios'] as List? ?? const []))
        (e as Map)['exercicioId'] as String: e,
    };

    final saida = <String, dynamic>{
      'versao': 1,
      'avaliacaoId': r['avaliacaoId'],
      'tipo': tipo,
      'demonstracao': r['demonstracao'] == true,
      'resumo': _texto(r['resumo'], 'resumo', 800),
    };

    final recomendacao = r['recomendacao'];
    if (recomendacao != null) {
      if (recomendacao is! String ||
          !const ['ajustar', 'manter', 'observar'].contains(recomendacao)) {
        throw RespostaInvalida('recomendação inválida.');
      }
      saida['recomendacao'] = recomendacao;
    }

    final semanal = tipo == tipoSemanal;
    final sug = r['sugestoes'] ?? const [];
    if (sug is! List || sug.length > (semanal ? maxSugestoesSemanal : 12)) {
      throw RespostaInvalida(semanal
          ? 'o relatório semanal aceita no máximo $maxSugestoesSemanal ações.'
          : 'lista de sugestões inválida.');
    }
    final ctx = _Contexto(
      pedido: pedido,
      semanal: semanal,
      numeros: semanal ? _numerosDoPedido(pedido) : const <String>{},
      fatos: _fatosDeSessoes(pedido),
    );
    final ids = <String>{};
    final limpas = <_J>[];
    for (final item in sug) {
      if (item is! Map) throw RespostaInvalida('sugestão inválida.');
      limpas.add(_sugestao(Map<String, dynamic>.from(item), ids,
          sessoesValidas, exerciciosPedido, ctx));
    }
    saida['sugestoes'] = limpas;

    if (semanal) {
      final rev = pedido['revisaoDivisao'];
      final devida = rev is Map && rev['devida'] == true;
      final temRevisao = limpas.any((x) => x['acao'] == 'revisar_divisao');
      if (devida && !temRevisao) {
        throw RespostaInvalida(
            'a revisão da divisão do treino está devida e faltou a ação revisar_divisao.');
      }
    }

    final perguntas = r['perguntas'] ?? const [];
    if (perguntas is! List || perguntas.length > 5) {
      throw RespostaInvalida('perguntas inválidas.');
    }
    saida['perguntas'] = [
      for (final p in perguntas) _texto(p, 'pergunta', 200),
    ];

    final exp = r['explicacao'];
    if (exp != null) {
      if (exp is! Map) throw RespostaInvalida('explicação inválida.');
      saida['explicacao'] = {
        for (final k in const [
          'volumeEDescanso',
          'faixaReps',
          'encerrarSerie',
          'progressao',
          'forca',
        ])
          if (exp[k] != null) k: _texto(exp[k], 'explicação $k', 900),
      };
    }

    if (tipo == 'montar') {
      saida['rascunho'] = _rascunho(r['rascunho']);
    } else if (r['rascunho'] != null) {
      throw RespostaInvalida('rascunho só é aceito ao montar uma ficha.');
    }

    if (tipo != 'montar' &&
        limpas.isEmpty &&
        (saida['perguntas'] as List).isEmpty &&
        recomendacao != 'manter') {
      throw RespostaInvalida('sem sugestão, pergunta ou recomendação.');
    }

    return saida;
  }

  static _J _sugestao(_J s, Set<String> ids, Set<String> sessoes,
      Map<String, Map> exercicios, _Contexto ctx) {
    _recusarAplicacao(s);
    final id = _texto(s['id'], 'id da sugestão', 40);
    if (!ids.add(id)) throw RespostaInvalida('id de sugestão repetido.');

    final acao = s['acao'];
    if (acao is! String || !acoesSugestao.contains(acao)) {
      throw RespostaInvalida('ação desconhecida.');
    }

    final confianca = s['confianca'];
    if (confianca is! String ||
        !const ['alta', 'media', 'baixa'].contains(confianca)) {
      throw RespostaInvalida('confiança inválida.');
    }

    if (acao == 'revisar_divisao') {
      final rev = ctx.pedido['revisaoDivisao'];
      if (!ctx.semanal || rev is! Map || rev['devida'] != true) {
        throw RespostaInvalida(
            'revisar_divisao só vale no relatório semanal quando a revisão está devida.');
      }
    }

    final exId = s['exercicioId'];
    Map? exPedido;
    if (exId != null) {
      if (exId is! String || !exercicios.containsKey(exId)) {
        throw RespostaInvalida('exercício inexistente na ficha enviada.');
      }
      exPedido = exercicios[exId];
    } else if (acao != 'observar' &&
        acao != 'manter' &&
        acao != 'revisar_divisao') {
      throw RespostaInvalida('a ação $acao precisa de um exercício.');
    }

    final evidencia = s['evidencia'] ?? const [];
    if (evidencia is! List || evidencia.length > 6) {
      throw RespostaInvalida('evidência inválida.');
    }
    final ev = <_J>[];
    for (final e in evidencia) {
      if (e is! Map) throw RespostaInvalida('evidência inválida.');
      if (e['dado'] != null) {
        final dado = e['dado'];
        if (dado is! String || !dadosEvidencia.contains(dado)) {
          throw RespostaInvalida('evidência cita um dado desconhecido.');
        }
        final fonte = ctx.pedido[dado];
        final vazio = fonte == null ||
            fonte == 'desconhecido' ||
            (fonte is Map && fonte['status'] == 'indisponivel') ||
            (fonte is List && fonte.isEmpty);
        if (vazio) {
          throw RespostaInvalida('evidência cita um dado que não foi enviado ($dado).');
        }
        final t = _texto(e['texto'], 'texto da evidência', 300);
        _conferirNumeros(t, ctx);
        ev.add({'dado': dado, 'texto': t});
        continue;
      }
      final sid = e['sessaoId'];
      final eid = e['exercicioId'];
      if (sid is! String || !sessoes.contains(sid)) {
        throw RespostaInvalida('evidência cita uma sessão desconhecida.');
      }
      if (eid is! String || !exercicios.containsKey(eid)) {
        throw RespostaInvalida('evidência cita um exercício desconhecido.');
      }
      final fato = ctx.fatos[eid]?[sid];
      if (fato == null) {
        throw RespostaInvalida('o exercício $eid não aparece na sessão $sid.');
      }
      final t = _texto(e['texto'], 'texto da evidência', 300);
      _conferirNumeros(t, ctx);
      _conferirFato(t, fato, eid, sid);
      ev.add({'sessaoId': sid, 'exercicioId': eid, 'texto': t});
    }
    if (acao != 'observar' && ev.isEmpty) {
      throw RespostaInvalida('toda sugestão precisa de evidência do histórico.');
    }

    final saida = <String, dynamic>{
      'id': id,
      'acao': acao,
      'exercicioId': exId,
      'titulo': _texto(s['titulo'], 'título', 120),
      'motivo': _texto(s['motivo'], 'motivo', 500),
      'evidencia': ev,
      'confianca': confianca,
    };
    // A ficha do exercício vem do PEDIDO (calculada pelo app), nunca da IA.
    if (exPedido != null && exPedido['fichaId'] is String) {
      saida['fichaId'] = exPedido['fichaId'];
    }

    if (acoesAplicaveis.contains(acao)) {
      final a = s['alteracao'];
      if (a is! Map) throw RespostaInvalida('falta a alteração proposta.');
      final planejado = exPedido!['planejadoFicha'] as Map;

      switch (acao) {
        case 'ajustar_series':
          final de = _inteiro(a['de'], 'séries atuais', 1, 50);
          final para = _inteiro(a['para'], 'séries propostas', 1, 50);
          if (de == para) throw RespostaInvalida('alteração sem efeito.');
          if ((para - de).abs() > 2) {
            throw RespostaInvalida('mudança de séries grande demais.');
          }
          if (planejado['series'] != de) {
            throw RespostaInvalida('séries atuais não batem com a ficha.');
          }
          saida['alteracao'] = {'de': de, 'para': para};
          break;
        case 'sugerir_carga':
          final de = _decimal(a['cargaAtualKg'], 'carga atual', 0, 500);
          final para = _decimal(a['cargaSugeridaKg'], 'carga sugerida', 0, 500);
          if (para == de) throw RespostaInvalida('alteração sem efeito.');
          if (para <= 0) {
            throw RespostaInvalida('a carga sugerida precisa ser maior que zero.');
          }
          // A carga atual é a da ficha (é com ela que o app confere ao aplicar).
          final cargaFicha = planejado['cargaKg'];
          if (cargaFicha is! num || (cargaFicha - de).abs() > 0.01) {
            throw RespostaInvalida('carga atual não bate com a ficha.');
          }
          // Limite: 25% sobre a maior carga que o histórico mostra (ou a da
          // ficha). Sem carga de referência não há base para sugerir número.
          var referencia = de.toDouble();
          for (final f in (ctx.fatos[exId]?.values ?? const <_Fato>[])) {
            if (f.cargaMax > referencia) referencia = f.cargaMax;
          }
          if (referencia <= 0) {
            throw RespostaInvalida(
                'sem carga de referência no histórico para sugerir uma carga.');
          }
          if (para > referencia * 1.25) {
            throw RespostaInvalida('aumento de carga acima do limite de segurança.');
          }
          saida['alteracao'] = {'cargaAtualKg': de, 'cargaSugeridaKg': para};
          break;
        case 'ajustar_plano':
          final campo = a['campo'];
          if (campo is! String || !camposPlanoAjustaveis.contains(campo)) {
            throw RespostaInvalida('campo do planejamento inválido.');
          }
          final max = campo == 'descansoPlanejadoS'
              ? 600
              : (campo == 'rirAlvo' ? 4 : 50);
          final min = campo == 'descansoPlanejadoS'
              ? 15
              : (campo == 'rirAlvo' ? 0 : 1);
          final de = a['de'] == null ? null : _inteiro(a['de'], 'valor atual', min, max);
          final para = _inteiro(a['para'], 'valor proposto', min, max);
          if (de == para) throw RespostaInvalida('alteração sem efeito.');
          saida['alteracao'] = {'campo': campo, 'de': de, 'para': para};
          break;
      }
    } else if (s['alteracao'] != null) {
      throw RespostaInvalida('a ação $acao não aceita alteração.');
    }

    return saida;
  }

  static _J _rascunho(dynamic bruto) {
    if (bruto is! Map) throw RespostaInvalida('falta o rascunho da ficha.');
    final fichas = bruto['fichas'];
    if (fichas is! List || fichas.isEmpty || fichas.length > 7) {
      throw RespostaInvalida('o rascunho precisa de 1 a 7 fichas.');
    }

    final saida = <_J>[];
    for (final f in fichas) {
      if (f is! Map) throw RespostaInvalida('ficha inválida.');
      final exs = f['exercicios'];
      if (exs is! List || exs.isEmpty || exs.length > 12) {
        throw RespostaInvalida('cada ficha precisa de 1 a 12 exercícios.');
      }
      final lista = <_J>[];
      for (final e in exs) {
        if (e is! Map) throw RespostaInvalida('exercício inválido.');
        final min = _inteiro(e['repsMin'], 'reps mínimas', 1, 50);
        final max = _inteiro(e['repsMax'], 'reps máximas', 1, 50);
        if (max < min) throw RespostaInvalida('faixa de reps invertida.');
        final musculo = e['musculoPrincipal'];
        if (musculo != null &&
            (musculo is! String || !musculosIA.containsKey(musculo))) {
          throw RespostaInvalida('músculo desconhecido.');
        }
        final sec = e['objetivoSecundario'];
        if (sec != null && sec != 'forca') {
          throw RespostaInvalida('objetivo secundário inválido.');
        }
        lista.add({
          'nome': _texto(e['nome'], 'nome do exercício', 100),
          'series': _inteiro(e['series'], 'séries', 1, 10),
          'repsMin': min,
          'repsMax': max,
          'descansoS': _inteiro(e['descansoS'], 'descanso', 15, 600),
          'rirAlvo': _inteiro(e['rirAlvo'], 'RIR alvo', 0, 4),
          'execucao': _texto(e['execucao'], 'execução', 200),
          'progressao': _texto(e['progressao'], 'progressão', 200),
          'musculoPrincipal': musculo,
          'objetivoSecundario': sec,
          'porque': _texto(e['porque'], 'por que o exercício', 400),
        });
      }
      saida.add({
        'nome': _texto(f['nome'], 'nome da ficha', 100),
        'exercicios': lista,
      });
    }
    return {'fichas': saida};
  }
}

// ---------------------------------------------------------------------------
// Aplicar uma sugestão
// ---------------------------------------------------------------------------

class ConflitoSugestao implements Exception {
  ConflitoSugestao(this.mensagem);
  final String mensagem;

  @override
  String toString() => mensagem;
}

/// O que aplicar muda: a ficha (relógio) ou o planejamento (só celular).
class EfeitoSugestao {
  EfeitoSugestao.ficha(this.ficha)
      : exercicioId = null,
        plano = null;
  EfeitoSugestao.plano(this.exercicioId, this.plano) : ficha = null;

  final _J? ficha;
  final String? exercicioId;
  final _J? plano;
}

/// Confere se a ficha/plano ainda têm o valor analisado e devolve o efeito.
/// Lança [ConflitoSugestao] se o usuário já mudou o valor (não sobrescreve).
EfeitoSugestao calcularEfeito(
  _J sugestao, {
  required _J? ficha,
  required _J? planoAtual,
}) {
  final acao = sugestao['acao'];
  final exId = sugestao['exercicioId'];
  final alteracao = sugestao['alteracao'];

  if (!acoesAplicaveis.contains(acao) || alteracao is! Map) {
    throw ConflitoSugestao('Esta sugestão é só informativa.');
  }
  if (ficha == null) {
    throw ConflitoSugestao('A ficha analisada não existe mais.');
  }

  final lista = (ficha['exercicios'] as List).cast<Map>();
  final i = lista.indexWhere((e) => e['id'] == exId);
  if (i < 0) {
    throw ConflitoSugestao('O exercício não está mais na ficha.');
  }

  if (acao == 'ajustar_series') {
    if (lista[i]['series'] != alteracao['de']) {
      throw ConflitoSugestao(
          'A ficha foi editada depois da análise (séries agora: '
          '${lista[i]['series']}).');
    }
    final nova = jsonDecode(jsonEncode(ficha)) as Map<String, dynamic>;
    ((nova['exercicios'] as List)[i] as Map)['series'] = alteracao['para'];
    return EfeitoSugestao.ficha(nova);
  }

  final plano = Map<String, dynamic>.from(planoAtual ?? const {});

  if (acao == 'sugerir_carga') {
    final atual = _num(lista[i]['carga']);
    final analisada = _num(alteracao['cargaAtualKg']);
    final ultima = _num(plano['cargaSugeridaKg']);
    // Vale se a carga da ficha ainda é a analisada, ou se a última
    // sugestão aplicada já era a carga analisada.
    final confere = (atual != null && analisada != null &&
            (atual - analisada).abs() < 0.01) ||
        (ultima != null && analisada != null &&
            (ultima - analisada).abs() < 0.01);
    if (!confere) {
      throw ConflitoSugestao(
          'A carga da ficha mudou depois da análise. Nada foi alterado.');
    }
    plano['cargaSugeridaKg'] = alteracao['cargaSugeridaKg'];
    return EfeitoSugestao.plano(exId as String, plano);
  }

  // ajustar_plano
  final campo = alteracao['campo'] as String;
  final de = alteracao['de'];
  if (de != null && plano[campo] != de) {
    throw ConflitoSugestao(
        'O planejamento foi editado depois da análise. Nada foi alterado.');
  }
  plano[campo] = alteracao['para'];
  final mn = _int(plano['repsMin']);
  final mx = _int(plano['repsMax']);
  if (mn != null && mx != null && mx < mn) {
    throw ConflitoSugestao('A faixa de repetições ficaria invertida.');
  }
  return EfeitoSugestao.plano(exId as String, plano);
}

// ---------------------------------------------------------------------------
// Provedor simulado (demonstração)
// ---------------------------------------------------------------------------

class ProvedorSimulado {
  ProvedorSimulado._();

  /// Responde como a IA responderia, mas só com regras locais simples.
  /// Sempre marcado como demonstração.
  static _J responder(_J pedido) {
    final tipo = pedido['tipo'] as String;
    if (tipo == 'montar') return _montar(pedido);
    if (tipo == tipoSemanal) return _semanal(pedido);
    return _avaliar(pedido);
  }

  /// Relatório semanal de demonstração: só regras simples sobre os números
  /// que o app já calculou. Até 3 ações; "manter" quando não há o que mudar.
  static _J _semanal(_J pedido) {
    final id = pedido['avaliacaoId'] as String;
    final exs = (pedido['exercicios'] as List).cast<Map>();
    final periodo = pedido['periodo'] as Map;
    final rev = pedido['revisaoDivisao'] as Map?;
    final devida = rev != null && rev['devida'] == true;
    final sugestoes = <_J>[];
    var n = 0;

    final limite = devida ? maxSugestoesSemanal - 1 : maxSugestoesSemanal;

    for (final e in exs) {
      if (sugestoes.length >= limite) break;
      final comp = e['comparacaoSeries'];
      if (comp is! Map || comp['status'] != 'caindo') continue;
      final sessoes = (e['sessoes'] as List)
          .cast<Map>()
          .where((x) => x['series'] is List)
          .toList();
      if (sessoes.isEmpty) continue;
      sugestoes.add({
        'id': 's${++n}',
        'acao': 'observar',
        'exercicioId': e['exercicioId'],
        'titulo': 'Observar ${e['nome']}',
        'motivo': 'As repetições caíram em relação à sessão anterior com a '
            'mesma carga. Uma queda isolada não basta para mudar nada.',
        'evidencia': [
          {
            'sessaoId': sessoes.last['sessaoId'],
            'exercicioId': e['exercicioId'],
            'texto': 'Sessão de ${sessoes.last['data']}: '
                '${_repsTexto(sessoes.last)}.',
          },
        ],
        'confianca': 'baixa',
      });
    }

    if (sugestoes.isEmpty) {
      for (final e in exs.reversed) {
        final sessoes = (e['sessoes'] as List)
            .cast<Map>()
            .where((x) => x['series'] is List)
            .toList();
        if (sessoes.isEmpty) continue;
        sugestoes.add({
          'id': 's${++n}',
          'acao': 'manter',
          'exercicioId': e['exercicioId'],
          'titulo': 'Manter o treino como está',
          'motivo': 'Não há evidência suficiente para mudar nada nesta semana.',
          'evidencia': [
            {
              'sessaoId': sessoes.last['sessaoId'],
              'exercicioId': e['exercicioId'],
              'texto': 'Sessão de ${sessoes.last['data']}: '
                  '${_repsTexto(sessoes.last)}.',
            },
          ],
          'confianca': 'media',
        });
        break;
      }
    }

    if (devida) {
      final atual = (rev['divisaoAtual'] as List?) ?? const [];
      final nomes = atual.map((x) => (x as Map)['ficha']).join(', ');
      sugestoes.add({
        'id': 's${++n}',
        'acao': 'revisar_divisao',
        'exercicioId': null,
        'titulo': 'Revisar a divisão do treino',
        'motivo': 'Já passou o prazo de revisão da divisão ($nomes). '
            'Veja se cada músculo está sendo treinado na frequência que você '
            'quer e decida se mantém.',
        'evidencia': [
          {
            'dado': 'revisaoDivisao',
            'texto': 'Fichas em uso: $nomes.',
          },
        ],
        'confianca': 'media',
      });
    }

    final sessoesSemana = periodo['sessoesNaSemanaAtual'];
    return {
      'versao': 1,
      'avaliacaoId': id,
      'tipo': tipoSemanal,
      'demonstracao': true,
      'resumo': sessoesSemana == 0
          ? 'Demonstração: nenhum treino registrado na semana atual.'
          : 'Demonstração: $sessoesSemana treino(s) na semana atual, '
              '${(pedido['fichas'] as List).length} ficha(s) analisadas juntas.',
      'recomendacao':
          sugestoes.every((x) => x['acao'] == 'manter') ? 'manter' : 'observar',
      'sugestoes': sugestoes,
      'perguntas': <String>[],
    };
  }

  static _J _avaliar(_J pedido) {
    final tipo = pedido['tipo'] as String;
    final sugestoes = <_J>[];
    final perguntas = <String>[];
    var n = 0;

    String id() => 's${++n}';

    for (final e in (pedido['exercicios'] as List).cast<Map>()) {
      final exId = e['exercicioId'] as String;
      final nome = e['nome'] as String;
      final plano = e['plano'] is Map ? e['plano'] as Map : null;
      final planejado = e['planejadoFicha'] as Map;
      final sessoes = (e['sessoes'] as List)
          .cast<Map>()
          .where((s) => s['series'] is List)
          .toList();
      final tend = e['tendencia'] as Map;

      if (sessoes.length < 2) {
        if (sessoes.isEmpty) continue;
        sugestoes.add({
          'id': id(),
          'acao': 'observar',
          'exercicioId': exId,
          'titulo': 'Observar $nome por mais uma sessão',
          'motivo':
              'Só há uma sessão com séries detalhadas; é pouco para comparar.',
          'evidencia': [
            {
              'sessaoId': sessoes.last['sessaoId'],
              'exercicioId': exId,
              'texto': 'Sessão de ${sessoes.last['data']}: '
                  '${_repsTexto(sessoes.last)}.',
            },
          ],
          'confianca': 'baixa',
        });
        continue;
      }

      final a = sessoes[sessoes.length - 2];
      final b = sessoes[sessoes.length - 1];
      final alvoMax = _int(plano?['repsMax']) ?? _int(planejado['reps']) ?? 0;
      final seriesB = (b['series'] as List).cast<Map>();
      final todasNoTopo = alvoMax > 0 &&
          seriesB.every((s) => (_int(s['reps']) ?? 0) >= alvoMax);
      final carga = _num(seriesB.isEmpty ? null : seriesB.last['cargaKg']);
      final rirB = rirComoNumero(b['rirUltimaSerie'] as String?);
      final desconforto = b['desconfortoUltimaSerie'];

      final evid = [
        {
          'sessaoId': a['sessaoId'],
          'exercicioId': exId,
          'texto': 'Sessão de ${a['data']}: ${_repsTexto(a)}.',
        },
        {
          'sessaoId': b['sessaoId'],
          'exercicioId': exId,
          'texto': 'Sessão de ${b['data']}: ${_repsTexto(b)}.',
        },
      ];

      if (desconforto == 'forte' || desconforto == 'moderado') {
        sugestoes.add({
          'id': id(),
          'acao': 'observar',
          'exercicioId': exId,
          'titulo': 'Atenção ao desconforto em $nome',
          'motivo': 'Você registrou desconforto $desconforto na última série. '
              'Se persistir, procure um profissional antes de aumentar carga.',
          'evidencia': evid.sublist(1),
          'confianca': 'media',
        });
        continue;
      }

      final estavelOuSubindo =
          tend['status'] == 'estavel' || tend['status'] == 'subindo';
      if (todasNoTopo && carga != null && carga > 0 && estavelOuSubindo) {
        final incremento = _num(plano?['incrementoMinimoKg']);
        if (rirB == 0) {
          sugestoes.add({
            'id': id(),
            'acao': 'manter',
            'exercicioId': exId,
            'titulo': 'Manter ${fmtNum(carga)} kg em $nome',
            'motivo': 'Você chegou ao topo da faixa, mas a última série foi '
                'até o limite (0 repetições sobrando). Vale repetir antes de subir.',
            'evidencia': evid,
            'confianca': 'media',
          });
        } else if (incremento == null) {
          perguntas.add(
              'Qual é o menor incremento de carga disponível em $nome?');
          sugestoes.add({
            'id': id(),
            'acao': 'manter',
            'exercicioId': exId,
            'titulo': 'Manter ${fmtNum(carga)} kg em $nome por enquanto',
            'motivo': 'Você está no topo da faixa de repetições, mas não sei o '
                'menor incremento disponível. Informe no planejamento do exercício.',
            'evidencia': evid,
            'confianca': 'baixa',
          });
        } else {
          sugestoes.add({
            'id': id(),
            'acao': 'sugerir_carga',
            'exercicioId': exId,
            'titulo': 'Subir para ${fmtNum(carga + incremento)} kg em $nome',
            'motivo': 'Topo da faixa de repetições em todas as séries'
                '${rirB == null ? ' (esforço da última série não informado)' : ''}. '
                'Sugestão para a próxima sessão, no menor incremento informado.',
            'evidencia': evid,
            'confianca': rirB == null ? 'baixa' : 'media',
            'alteracao': {
              'cargaAtualKg': carga,
              'cargaSugeridaKg': carga + incremento,
            },
          });
        }
        continue;
      }

      if (tend['status'] == 'caindo') {
        sugestoes.add({
          'id': id(),
          'acao': 'observar',
          'exercicioId': exId,
          'titulo': 'Repetições caíram em $nome',
          'motivo': '${tend['detalhe']} Uma queda isolada não justifica mudar '
              'a ficha; observe mais uma sessão.',
          'evidencia': evid,
          'confianca': 'baixa',
        });
        continue;
      }

      sugestoes.add({
        'id': id(),
        'acao': 'manter',
        'exercicioId': exId,
        'titulo': 'Manter $nome como está',
        'motivo': 'Ainda não chegou ao topo da faixa em todas as séries. '
            '${tend['detalhe'] ?? ''}',
        'evidencia': evid,
        'confianca': 'media',
      });
    }

    final resumo = sugestoes.isEmpty
        ? 'Não há sessões com séries detalhadas suficientes para sugerir '
            'ajustes. Continue treinando e informe o esforço da última série.'
        : (tipo == 'semana'
            ? 'Análise de demonstração da sua semana, exercício por exercício.'
            : 'Revisão de demonstração do período completo da ficha.');

    return {
      'versao': 1,
      'avaliacaoId': pedido['avaliacaoId'],
      'tipo': tipo,
      'demonstracao': true,
      'resumo': resumo,
      'recomendacao': sugestoes.any((s) => acoesAplicaveis.contains(s['acao']))
          ? 'ajustar'
          : 'manter',
      'sugestoes': sugestoes,
      'perguntas': perguntas.take(5).toList(),
      if (tipo == 'revisao')
        'explicacao': {
          'progressao':
              'Mantenha a carga enquanto houver repetições a ganhar; ao '
                  'completar o topo da faixa com folga, tente mais uma '
                  'repetição e só então use o menor incremento disponível.',
          'encerrarSerie':
              'Encerre a série quando a técnica começar a piorar ou quando '
                  'sobrarem poucas repetições. Não é preciso chegar à falha '
                  'em toda série.',
        },
    };
  }

  static String _repsTexto(Map sessao) {
    final series = (sessao['series'] as List).cast<Map>();
    final reps = series.map((s) => '${s['reps']}').join('/');
    final carga = series.isEmpty ? null : _num(series.last['cargaKg']);
    return '$reps reps${carga == null ? '' : ' com ${fmtNum(carga)} kg'}';
  }

  // ---- Montar ficha (rascunho de demonstração) ----

  static const _catalogo = <Map<String, dynamic>>[
    {'n': 'Supino reto com barra', 'm': 'peito', 'e': 'barras', 'c': true},
    {'n': 'Supino inclinado com halteres', 'm': 'peito', 'e': 'halteres', 'c': true},
    {'n': 'Peck deck', 'm': 'peito', 'e': 'maquinas', 'c': false},
    {'n': 'Flexão de braços', 'm': 'peito', 'e': 'corporal', 'c': true},
    {'n': 'Puxada frente', 'm': 'costas', 'e': 'cabos', 'c': true},
    {'n': 'Remada baixa', 'm': 'costas', 'e': 'cabos', 'c': true},
    {'n': 'Remada curvada', 'm': 'costas', 'e': 'barras', 'c': true},
    {'n': 'Barra fixa', 'm': 'costas', 'e': 'corporal', 'c': true},
    {'n': 'Desenvolvimento com halteres', 'm': 'ombros', 'e': 'halteres', 'c': true},
    {'n': 'Elevação lateral', 'm': 'ombros', 'e': 'halteres', 'c': false},
    {'n': 'Rosca direta', 'm': 'biceps', 'e': 'barras', 'c': false},
    {'n': 'Rosca alternada', 'm': 'biceps', 'e': 'halteres', 'c': false},
    {'n': 'Tríceps corda', 'm': 'triceps', 'e': 'cabos', 'c': false},
    {'n': 'Mergulho no banco', 'm': 'triceps', 'e': 'corporal', 'c': false},
    {'n': 'Agachamento livre', 'm': 'quadriceps', 'e': 'barras', 'c': true},
    {'n': 'Leg press', 'm': 'quadriceps', 'e': 'maquinas', 'c': true},
    {'n': 'Cadeira extensora', 'm': 'quadriceps', 'e': 'maquinas', 'c': false},
    {'n': 'Agachamento com peso do corpo', 'm': 'quadriceps', 'e': 'corporal', 'c': true},
    {'n': 'Mesa flexora', 'm': 'posteriores', 'e': 'maquinas', 'c': false},
    {'n': 'Stiff com halteres', 'm': 'posteriores', 'e': 'halteres', 'c': true},
    {'n': 'Elevação pélvica', 'm': 'gluteos', 'e': 'corporal', 'c': true},
    {'n': 'Panturrilha em pé', 'm': 'panturrilhas', 'e': 'maquinas', 'c': false},
    {'n': 'Panturrilha com peso do corpo', 'm': 'panturrilhas', 'e': 'corporal', 'c': false},
    {'n': 'Abdominal no solo', 'm': 'abdomen', 'e': 'corporal', 'c': false},
  ];

  static const _divisoes = <int, List<List<String>>>{
    1: [['peito', 'costas', 'quadriceps', 'ombros', 'posteriores', 'abdomen']],
    2: [
      ['peito', 'costas', 'quadriceps', 'ombros', 'abdomen'],
      ['costas', 'peito', 'posteriores', 'gluteos', 'biceps', 'triceps'],
    ],
    3: [
      ['peito', 'ombros', 'triceps'],
      ['costas', 'biceps', 'abdomen'],
      ['quadriceps', 'posteriores', 'gluteos', 'panturrilhas'],
    ],
    4: [
      ['peito', 'ombros', 'triceps'],
      ['costas', 'biceps'],
      ['quadriceps', 'posteriores', 'panturrilhas'],
      ['peito', 'costas', 'ombros', 'abdomen'],
    ],
    5: [
      ['peito', 'triceps'],
      ['costas', 'biceps'],
      ['quadriceps', 'gluteos', 'panturrilhas'],
      ['ombros', 'abdomen'],
      ['posteriores', 'gluteos', 'peito', 'costas'],
    ],
  };

  static _J _montar(_J pedido) {
    final r = (pedido['respostas'] as Map?) ?? const {};
    final faltando = (pedido['faltando'] as List?) ?? const [];
    if (faltando.isNotEmpty) {
      throw RespostaInvalida('faltam respostas: ${faltando.join(', ')}.');
    }

    final dias = (_int(r['diasDisponiveis']) ?? 3).clamp(1, 5);
    final minutos = _int(r['minutosPorSessao']) ?? 60;
    final equip = {
      for (final e in (r['equipamentos'] as List)) '$e',
      'corporal',
    };
    final prioritarios = {
      for (final m in (r['musculosPrioritarios'] as List? ?? const [])) '$m',
    };
    final nivel = '${r['experiencia']}';
    final qtdPorFicha = minutos <= 45 ? 4 : (minutos <= 75 ? 5 : 6);
    final seriesBase = nivel == 'Iniciante' ? 2 : 3;

    final divisao = _divisoes[dias]!;
    final fichas = <_J>[];
    final usados = <String>{};

    for (var d = 0; d < divisao.length; d++) {
      final grupos = divisao[d];
      final escolhidos = <Map<String, dynamic>>[];

      // Compostos primeiro, depois isoladores.
      for (final composto in [true, false]) {
        for (final m in grupos) {
          if (escolhidos.length >= qtdPorFicha) break;
          final candidatos = _catalogo.where((x) =>
              x['m'] == m &&
              x['c'] == composto &&
              equip.contains(x['e']) &&
              !escolhidos.contains(x));
          if (candidatos.isEmpty) continue;
          // Prefere equipamento que o usuário marcou (não só peso do corpo).
          final lista = candidatos.toList()
            ..sort((a, b) {
              final pa = a['e'] == 'corporal' ? 1 : 0;
              final pb = b['e'] == 'corporal' ? 1 : 0;
              return pa.compareTo(pb);
            });
          escolhidos.add(lista.first);
        }
      }

      if (escolhidos.isEmpty) continue;
      usados.addAll(escolhidos.map((e) => '${e['m']}'));

      fichas.add({
        'nome': 'Treino ${String.fromCharCode(65 + d)}',
        'exercicios': [
          for (var i = 0; i < escolhidos.length; i++)
            _exercicioRascunho(
              escolhidos[i],
              i,
              prioritarios.contains(escolhidos[i]['m'])
                  ? seriesBase + 1
                  : seriesBase,
            ),
        ],
      });
    }

    if (fichas.isEmpty) {
      throw RespostaInvalida(
          'nenhum exercício combina com os equipamentos informados.');
    }

    return {
      'versao': 1,
      'avaliacaoId': pedido['avaliacaoId'],
      'tipo': 'montar',
      'demonstracao': true,
      'resumo': 'Rascunho de DEMONSTRAÇÃO: ${fichas.length} treino(s) '
          'para $dias dia(s) por semana, montado por regras locais, sem IA. '
          'Revise tudo antes de adicionar.',
      'sugestoes': <_J>[],
      'perguntas': <String>[],
      'explicacao': {
        'volumeEDescanso':
            'Séries distribuídas entre os dias para que cada músculo grande '
                'apareça ao menos uma vez por semana. Descanso maior nos '
                'compostos, menor nos isoladores.',
        'faixaReps':
            'Compostos em 6 a 10 repetições e isoladores em 10 a 15, '
                'terminando as séries com 1 a 3 repetições sobrando.',
        'encerrarSerie':
            'Pare a série quando sobrarem poucas repetições boas ou a técnica '
                'piorar. Falha não é exigida em toda série.',
        'progressao':
            'Mantenha a carga até completar o topo da faixa em todas as '
                'séries; então suba o menor incremento disponível.',
        'forca':
            'Sem trabalho específico de força neste rascunho: o objetivo '
                'informado é hipertrofia.',
      },
      'rascunho': {'fichas': fichas},
    };
  }

  static _J _exercicioRascunho(Map<String, dynamic> x, int posicao, int series) {
    final composto = x['c'] == true;
    return {
      'nome': x['n'],
      'series': series,
      'repsMin': composto ? 6 : 10,
      'repsMax': composto ? 10 : 15,
      'descansoS': composto ? 120 : 60,
      'rirAlvo': composto ? 2 : 1,
      'execucao': composto
          ? 'Controle a descida e mantenha a técnica em todas as repetições.'
          : 'Movimento controlado, sem balançar.',
      'progressao': 'Complete o topo da faixa em todas as séries antes de subir a carga.',
      'musculoPrincipal': x['m'],
      'objetivoSecundario': null,
      'porque': posicao == 0
          ? 'Exercício composto no início, quando há mais energia.'
          : (composto
              ? 'Composto de apoio para o mesmo grupo.'
              : 'Isolador no fim para completar o volume do músculo.'),
    };
  }
}
