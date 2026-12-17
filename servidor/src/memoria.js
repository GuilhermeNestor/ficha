// Memória do Hermes como agente: tudo em SQLite, tudo calculado pelo servidor.
//
// - recomendacoes: ciclo sugerida -> aceita/recusada -> aplicada -> acompanhamento -> resultado,
//   com ligação explícita à sessão que testou a mudança. Distingue "aceita sem treino posterior",
//   "treino sem a alteração" e "alteração executada".
// - resumos: semana (calendário) e ciclo (6 semanas), gerados de forma determinística (sem modelo).
// - memoria: fatos/decisões estáveis registrados A PARTIR de decisões do usuário e de resultados
//   calculados. O modelo não escreve nada aqui.
import { calendario, musculosDoExercicio, volumeSemanal, frequenciaMusculos } from './resumo.js';

const DIA_MS = 86_400_000;
const SEMANAS_CICLO = 6;
const ACOES_RASTREAVEIS = ['ajustar_series', 'sugerir_carga', 'ajustar_plano'];
const MIN_SESSOES_RESULTADO = 3;
const arr1 = (v) => Math.round(v * 10) / 10;
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function avaliarAderencia(acao, alt, series) {
  const maxCarga = series.reduce((m, x) => Math.max(m, Number.isFinite(x.carga) ? x.carga : 0), 0);
  if (!alt) return ['nao_avaliavel', { motivo: 'sem_alteracao' }];
  if (acao === 'ajustar_series' || (acao === 'ajustar_plano' && alt.campo === 'series')) {
    const feitas = series.length;
    return [feitas === alt.para ? 'seguiu' : 'nao_seguiu', { planejado: alt.para, feito: feitas }];
  }
  if (acao === 'sugerir_carga') {
    const alvo = alt.cargaSugeridaKg; const atual = alt.cargaAtualKg;
    const sobe = !(Number.isFinite(atual) && alvo < atual);
    const ok = sobe ? maxCarga >= alvo - 0.01 : maxCarga <= alvo + 0.01;
    return [ok ? 'seguiu' : 'nao_seguiu', { sugeridaKg: alvo, cargaMaxUsadaKg: maxCarga }];
  }
  return ['nao_avaliavel', { campo: alt.campo ?? null, para: alt.para ?? null, repsFeitas: series.map((x) => x.repeticoes ?? null) }];
}

/** Melhor série estimada (Epley) e volume de um exercício numa sessão. */
function desempenhoDaSessao(series) {
  let e1rm = 0; let cargaMax = 0; let volume = 0; let reps = 0;
  for (const s of series) {
    const c = num(s.carga); const r = num(s.repeticoes);
    if (c != null && c > cargaMax) cargaMax = c;
    if (r != null) reps += r;
    if (c != null && r != null && c > 0 && r > 0) {
      volume += c * r;
      e1rm = Math.max(e1rm, c * (1 + r / 30));
    }
  }
  return { series: series.length, reps, cargaMaxKg: cargaMax, volumeKg: arr1(volume), e1rmKg: arr1(e1rm) };
}
const media = (l) => (l.length ? l.reduce((a, b) => a + b, 0) / l.length : null);

export function criarMemoria({ db, q, tx, getEstado, hashDe }) {
  let dadosDe = null;
  const ligar = ({ dados }) => { dadosDe = dados; };

  const ESTADO_DA_SUGESTAO = { pendente: 'sugerida', aceita: 'aceita', ignorada: 'recusada', obsoleta: 'obsoleta' };

  // ---------------------------------------------------------------------------
  // Recomendações
  // ---------------------------------------------------------------------------
  function registrarRecomendacoes(usuario, { relatorioId, semana, criadoEm, sugestoes }) {
    for (const s of sugestoes) {
      const id = `${relatorioId}:${s.id}`;
      q('INSERT OR IGNORE INTO recomendacoes (usuario,id,relatorio_id,semana,acao,exercicio_id,ficha_id,estado,criada_em,conteudo,atualizado_em) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
        usuario, id, relatorioId, semana ?? null, s.acao, s.exercicioId ?? null, s.fichaId ?? null, 'sugerida', criadoEm ?? null,
        JSON.stringify({ titulo: s.titulo ?? null, motivo: s.motivo ?? null, confianca: s.confianca ?? null, evidencia: s.evidencia ?? [], alteracao: s.alteracao ?? null }),
        criadoEm ?? 0);
    }
    atualizarCiclo(usuario, criadoEm ?? Date.now());
  }

  const sessoesDoExercicio = (usuario, exercicioId, fichaId) => {
    const lista = [];
    for (const l of q('SELECT id, ficha_id, inicio, conteudo FROM sessoes WHERE usuario=? ORDER BY inicio').all(usuario)) {
      if (fichaId && l.ficha_id !== fichaId) continue;
      const todas = JSON.parse(l.conteudo).seriesRealizadas;
      const series = Array.isArray(todas) ? todas.filter((x) => x && x.exercicioId === exercicioId) : [];
      if (series.length) lista.push({ id: l.id, inicio: l.inicio, series });
    }
    return lista;
  };

  function calcularResultado(antes, executadas) {
    const depois = executadas.slice(0, MIN_SESSOES_RESULTADO);
    const base = antes.slice(-MIN_SESSOES_RESULTADO);
    const eA = media(base.map((x) => desempenhoDaSessao(x.series).e1rmKg).filter((v) => v > 0));
    const eD = media(depois.map((x) => desempenhoDaSessao(x.series).e1rmKg).filter((v) => v > 0));
    const r = {
      metodo: 'media_da_melhor_serie_estimada_epley',
      sessoesAntes: base.map((x) => x.id), sessoesDepois: depois.map((x) => x.id),
      e1rmAntesKg: eA == null ? null : arr1(eA), e1rmDepoisKg: eD == null ? null : arr1(eD),
    };
    if (eA == null || eD == null || eA <= 0) return { ...r, variacaoPct: null, veredito: 'sem_base_de_comparacao' };
    const pct = arr1(((eD - eA) / eA) * 100);
    return { ...r, variacaoPct: pct, veredito: pct >= 2 ? 'melhorou' : pct <= -2 ? 'piorou' : 'manteve' };
  }

  /** Recalcula estado/situação de todas as recomendações do usuário a partir do que o servidor tem. */
  function atualizarCiclo(usuario, agora = Date.now()) {
    // 1) recomendações que só existem como sugestão sincronizada pelo app
    for (const g of q('SELECT * FROM sugestoes WHERE usuario=?').all(usuario)) {
      q('INSERT OR IGNORE INTO recomendacoes (usuario,id,relatorio_id,semana,acao,exercicio_id,ficha_id,estado,criada_em,conteudo,atualizado_em) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
        usuario, g.id, g.avaliacao_id, null, g.acao, g.exercicio_id, g.ficha_id, 'sugerida', g.criado_em, g.conteudo, agora);
    }
    for (const r of q('SELECT * FROM recomendacoes WHERE usuario=?').all(usuario)) {
      const g = q('SELECT estado, decidido_em, conteudo FROM sugestoes WHERE usuario=? AND id=?').get(usuario, r.id);
      let estado = g ? ESTADO_DA_SUGESTAO[g.estado] ?? r.estado : r.estado;
      const decidida = g ? g.decidido_em : r.decidida_em;
      let situacao = null; let aplicadaEm = null; let sessaoTeste = null; let resultado = null;
      if (estado === 'aceita' && ACOES_RASTREAVEIS.includes(r.acao) && r.exercicio_id && decidida != null) {
        const alt = JSON.parse(g?.conteudo ?? r.conteudo).alteracao ?? JSON.parse(r.conteudo).alteracao;
        const todas = sessoesDoExercicio(usuario, r.exercicio_id, r.ficha_id);
        const depois = todas.filter((x) => x.inicio >= decidida);
        const antes = todas.filter((x) => x.inicio < decidida);
        const avaliadas = depois.map((x) => ({ ...x, ad: avaliarAderencia(r.acao, alt, x.series)[0] }));
        const executadas = avaliadas.filter((x) => x.ad === 'seguiu');
        if (depois.length === 0) situacao = 'aceita_sem_treino';
        else if (executadas.length > 0) situacao = 'alteracao_executada';
        else if (avaliadas.every((x) => x.ad === 'nao_avaliavel')) situacao = 'treino_nao_avaliavel';
        else situacao = 'treino_sem_alteracao';
        if (executadas.length > 0) {
          sessaoTeste = executadas[0].id;
          aplicadaEm = executadas[0].inicio;
          estado = executadas.length >= MIN_SESSOES_RESULTADO ? 'resultado' : executadas.length >= 2 ? 'acompanhamento' : 'aplicada';
          if (estado === 'resultado') resultado = calcularResultado(antes, executadas.map((x) => ({ id: x.id, series: x.series })));
        }
      } else if (estado === 'aceita' && !ACOES_RASTREAVEIS.includes(r.acao)) {
        situacao = 'nao_rastreavel';
      }
      q('UPDATE recomendacoes SET estado=?, situacao=?, decidida_em=?, aplicada_em=?, sessao_teste_id=?, resultado=?, atualizado_em=? WHERE usuario=? AND id=?').run(
        estado, situacao, decidida ?? null, aplicadaEm, sessaoTeste, resultado ? JSON.stringify(resultado) : null, agora, usuario, r.id);
    }
  }

  const linhaRec = (l) => {
    const c = JSON.parse(l.conteudo);
    return {
      id: l.id, relatorioId: l.relatorio_id, semana: l.semana, acao: l.acao, exercicioId: l.exercicio_id, fichaId: l.ficha_id,
      estado: l.estado, situacao: l.situacao, criadaEm: l.criada_em, decididaEm: l.decidida_em, aplicadaEm: l.aplicada_em,
      sessaoTesteId: l.sessao_teste_id, resultado: l.resultado ? JSON.parse(l.resultado) : null,
      titulo: c.titulo, motivo: c.motivo, confianca: c.confianca, evidencia: c.evidencia, alteracao: c.alteracao,
    };
  };
  function recomendacoesDe(usuario, { estado = null, exercicioId = null, limite = 20, ate = Infinity } = {}) {
    const l = q('SELECT * FROM recomendacoes WHERE usuario=? AND (criada_em IS NULL OR criada_em<=?) ORDER BY criada_em DESC, id').all(usuario, Math.min(ate, 9e15)).map(linhaRec);
    return l.filter((x) => (estado == null || x.estado === estado) && (exercicioId == null || x.exercicioId === exercicioId)).slice(0, limite);
  }

  // ---------------------------------------------------------------------------
  // Memória (fatos registrados pelo servidor)
  // ---------------------------------------------------------------------------
  const TIPOS_GERIDOS = ['decisao', 'preferencia', 'aprendizado', 'divisao'];
  function sincronizar(usuario, agora = Date.now()) {
    atualizarCiclo(usuario, agora);
    const fatos = new Map();
    const poe = (chave, tipo, fonte, valor) => fatos.set(chave, { tipo, fonte, valor });
    for (const r of recomendacoesDe(usuario, { limite: 500 })) {
      if (r.decididaEm == null || r.estado === 'sugerida' || r.estado === 'obsoleta') continue;
      poe(`decisao:${r.id}`, 'decisao', 'decisao_do_usuario', {
        recomendacaoId: r.id, estado: r.estado, acao: r.acao, exercicioId: r.exercicioId, decididaEm: r.decididaEm, situacao: r.situacao,
      });
      if (r.estado === 'recusada' && r.exercicioId) {
        poe(`nao_repetir:${r.acao}:${r.exercicioId}`, 'preferencia', 'decisao_do_usuario', {
          acao: r.acao, exercicioId: r.exercicioId, naoRepetirAteMs: r.decididaEm + 6 * 7 * DIA_MS,
        });
      }
      if (r.estado === 'resultado' && r.resultado) {
        poe(`resultado:${r.id}`, 'aprendizado', 'calculado_pelo_servidor', {
          recomendacaoId: r.id, exercicioId: r.exercicioId, veredito: r.resultado.veredito, variacaoPct: r.resultado.variacaoPct,
        });
      }
    }
    const ultimaRev = getEstado(usuario, 'ultimaRevisaoDivisaoMs');
    if (ultimaRev != null) poe('divisao:ultima_revisao', 'divisao', 'decisao_do_usuario', { ultimaRevisaoMs: ultimaRev });
    for (const [chave, f] of fatos) {
      q(`INSERT INTO memoria (usuario,chave,tipo,valor,fonte,criado_em,atualizado_em,ativo) VALUES (?,?,?,?,?,?,?,1)
         ON CONFLICT(usuario,chave) DO UPDATE SET valor=excluded.valor, tipo=excluded.tipo, fonte=excluded.fonte, ativo=1,
         atualizado_em=CASE WHEN memoria.valor=excluded.valor THEN memoria.atualizado_em ELSE excluded.atualizado_em END`).run(
        usuario, chave, f.tipo, JSON.stringify(f.valor), f.fonte, agora, agora);
    }
    for (const l of q(`SELECT chave FROM memoria WHERE usuario=? AND ativo=1 AND tipo IN (${TIPOS_GERIDOS.map(() => '?').join(',')})`).all(usuario, ...TIPOS_GERIDOS)) {
      if (!fatos.has(l.chave)) q('UPDATE memoria SET ativo=0, atualizado_em=? WHERE usuario=? AND chave=?').run(agora, usuario, l.chave);
    }
  }
  function fatos(usuario, { tipo = null, limite = 50 } = {}) {
    return q('SELECT chave, tipo, valor, fonte, criado_em, atualizado_em FROM memoria WHERE usuario=? AND ativo=1 ORDER BY atualizado_em DESC, chave').all(usuario)
      .filter((l) => tipo == null || l.tipo === tipo).slice(0, limite)
      .map((l) => ({ chave: l.chave, tipo: l.tipo, fonte: l.fonte, valor: JSON.parse(l.valor), criadoEm: l.criado_em, atualizadoEm: l.atualizado_em }));
  }

  // ---------------------------------------------------------------------------
  // Resumos determinísticos
  // ---------------------------------------------------------------------------
  function resumoDaSemana({ inicioSemana, resultadosDaSemana, d, cal, diasPlanejados }) {
    const porFicha = {};
    const exMap = new Map();
    const esf = new Map(d.esforco.map((e) => [`${e.resultadoId}|${e.exercicioId}|${e.serie}`, e.resposta]));
    const rirContagem = {};
    let series = 0; let duracao = 0; let volumeKg = 0;
    for (const r of resultadosDaSemana) {
      porFicha[r.fichaId] = (porFicha[r.fichaId] ?? 0) + 1;
      duracao += Math.round((r.duracaoMs ?? 0) / 60000);
      const porEx = new Map();
      for (const s of Array.isArray(r.seriesRealizadas) ? r.seriesRealizadas : []) {
        if (!s || typeof s !== 'object') continue;
        series++;
        const k = `${s.exercicioId}`;
        if (!porEx.has(k)) porEx.set(k, { nome: `${s.exercicioNome ?? ''}`.slice(0, 80), series: [] });
        porEx.get(k).series.push(s);
        const resp = esf.get(`${r.id}|${k}|${s.serie}`);
        if (resp != null) rirContagem[resp] = (rirContagem[resp] ?? 0) + 1;
      }
      for (const [k, v] of porEx) {
        const des = desempenhoDaSessao(v.series);
        volumeKg += des.volumeKg;
        const acc = exMap.get(k) ?? { exercicioId: k, nome: v.nome, sessoes: 0, series: 0, reps: 0, volumeKg: 0, cargaMaxKg: 0, e1rmKg: 0 };
        acc.sessoes++; acc.series += des.series; acc.reps += des.reps; acc.volumeKg += des.volumeKg;
        acc.cargaMaxKg = Math.max(acc.cargaMaxKg, des.cargaMaxKg); acc.e1rmKg = Math.max(acc.e1rmKg, des.e1rmKg);
        exMap.set(k, acc);
      }
    }
    const vol = volumeSemanal({ resultados: resultadosDaSemana, agora: inicioSemana, confirmados: d.confirmados, semanas: 1, cal });
    const freq = frequenciaMusculos({ resultados: resultadosDaSemana, confirmados: d.confirmados, cal });
    const musculos = vol.status === 'indisponivel' ? 'desconhecido' : (vol.semanas[0]?.musculos ?? {});
    const dias = freq.status === 'indisponivel' ? 'desconhecido' : (freq.semanas[0]?.diasPorMusculo ?? {});
    const feitas = resultadosDaSemana.length;
    return {
      semanaInicio: cal.dia(inicioSemana), semanaFim: cal.dia(inicioSemana + 6 * DIA_MS),
      sessoes: feitas, sessoesPorFicha: porFicha, duracaoMinTotal: duracao, seriesTotais: series, volumeKgTotal: arr1(volumeKg),
      volumePorMusculo: musculos, diasPorMusculo: dias,
      exercicios: [...exMap.values()].slice(0, 40).map((e) => ({ ...e, volumeKg: arr1(e.volumeKg) })),
      rirDasSeries: rirContagem,
      aderencia: {
        diasPlanejados: diasPlanejados ?? 'desconhecido', sessoesFeitas: feitas,
        faltas: diasPlanejados == null ? 'desconhecido' : Math.max(0, diasPlanejados - feitas),
      },
    };
  }

  /**
   * Gera (ou atualiza, se os dados da semana mudaram) os resumos das semanas COMPLETAS até `ate`
   * e dos ciclos de 6 semanas completos. Determinístico: só depende do que está no banco.
   */
  function garantirResumos(usuario, { ate = Date.now(), fusoHoras = -3 } = {}) {
    if (!dadosDe) return { semanas: 0, ciclos: 0 };
    const d = dadosDe(usuario, ate);
    const cal = calendario(fusoHoras);
    const ordenadas = [...d.resultados].sort((a, b) => a.inicio - b.inicio);
    if (ordenadas.length === 0) return { semanas: 0, ciclos: 0 };
    const primeira = cal.segunda(ordenadas[0].inicio);
    const diasPlanejados = Number.isInteger(d.perfil?.diasPorSemana) ? d.perfil.diasPorSemana : null;
    const semanas = [];
    for (let ini = primeira; ini + 7 * DIA_MS <= ate; ini += 7 * DIA_MS) {
      const rs = ordenadas.filter((r) => r.inicio >= ini && r.inicio < ini + 7 * DIA_MS);
      const s = resumoDaSemana({ inicioSemana: ini, resultadosDaSemana: rs, d, cal, diasPlanejados });
      semanas.push(s);
    }
    // deload: volume bem abaixo da média das 3 semanas anteriores COM a frequência normal (treinou os mesmos dias
    // com menos carga/séries). Volume baixo porque faltou treino é outra coisa: semanaComFalta.
    semanas.forEach((s, i) => {
      const prev = semanas.slice(Math.max(0, i - 3), i);
      const ant = prev.map((x) => x.volumeKgTotal).filter((v) => v > 0);
      const m = media(ant);
      const freqNormal = media(prev.map((x) => x.sessoes));
      const baixo = m != null && ant.length >= 2 && s.volumeKgTotal < m * 0.7;
      s.deload = baixo && freqNormal != null && s.sessoes >= Math.floor(freqNormal);
      s.semanaComFalta = baixo && !s.deload;
      s.semFalta = s.sessoes > 0;
    });
    const agora = ate;
    let escritas = 0;
    const gravar = (tipo, chave, dados) => {
      const h = hashDe(dados);
      const ex = q('SELECT hash FROM resumos WHERE usuario=? AND tipo=? AND chave=?').get(usuario, tipo, chave);
      if (ex?.hash === h) return;
      q('INSERT OR REPLACE INTO resumos VALUES (?,?,?,?,?,?)').run(usuario, tipo, chave, agora, h, JSON.stringify(dados));
      escritas++;
    };
    tx(() => {
      for (const s of semanas) gravar('semana', s.semanaInicio, s);
      const ciclos = Math.floor(semanas.length / SEMANAS_CICLO);
      for (let c = 0; c < ciclos; c++) {
        gravar('ciclo', semanas[c * SEMANAS_CICLO].semanaInicio, resumoDoCiclo(usuario, semanas.slice(c * SEMANAS_CICLO, (c + 1) * SEMANAS_CICLO), c + 1, ate));
      }
    });
    return { semanas: semanas.length, ciclos: Math.floor(semanas.length / SEMANAS_CICLO), escritas };
  }

  function resumoDoCiclo(usuario, semanas, numero, ate) {
    const sessoesPorSemana = semanas.map((s) => s.sessoes);
    const mediaSessoes = arr1(media(sessoesPorSemana));
    const musculos = {};
    for (const s of semanas) {
      if (s.volumePorMusculo === 'desconhecido') continue;
      for (const [m, v] of Object.entries(s.volumePorMusculo)) {
        const a = (musculos[m] ??= { direto: 0, indireto: 0 });
        a.direto += v.direto; a.indireto += v.indireto;
      }
    }
    for (const v of Object.values(musculos)) { v.diretoPorSemana = arr1(v.direto / semanas.length); v.indiretoPorSemana = arr1(v.indireto / semanas.length); }
    const porEx = new Map();
    semanas.forEach((s, i) => {
      for (const e of s.exercicios) {
        const a = porEx.get(e.exercicioId) ?? { exercicioId: e.exercicioId, nome: e.nome, pontos: [] };
        a.pontos.push({ semana: i, e1rm: e.e1rmKg, carga: e.cargaMaxKg });
        porEx.set(e.exercicioId, a);
      }
    });
    const progressao = []; const estagnados = [];
    for (const a of porEx.values()) {
      if (a.pontos.length < 2) continue;
      const ini = a.pontos.slice(0, 2); const fim = a.pontos.slice(-2);
      const eI = media(ini.map((p) => p.e1rm)); const eF = media(fim.map((p) => p.e1rm));
      const pct = eI > 0 ? arr1(((eF - eI) / eI) * 100) : null;
      progressao.push({
        exercicioId: a.exercicioId, nome: a.nome, semanasComDado: a.pontos.length,
        e1rmInicioKg: arr1(eI), e1rmFimKg: arr1(eF), variacaoPct: pct,
        cargaMaxInicioKg: Math.max(...ini.map((p) => p.carga)), cargaMaxFimKg: Math.max(...fim.map((p) => p.carga)),
      });
      if (pct != null && a.pontos.length >= 4 && Math.abs(pct) < 1) estagnados.push(a.exercicioId);
    }
    const inicio = Date.parse(`${semanas[0].semanaInicio}T00:00:00Z`);
    const fim = Date.parse(`${semanas[semanas.length - 1].semanaFim}T23:59:59Z`);
    const recs = recomendacoesDe(usuario, { limite: 500, ate }).filter((r) => r.criadaEm != null && r.criadaEm >= inicio - DIA_MS && r.criadaEm <= fim + DIA_MS);
    return {
      ciclo: numero, cicloInicio: semanas[0].semanaInicio, cicloFim: semanas[semanas.length - 1].semanaFim,
      semanas: semanas.map((s) => s.semanaInicio), sessoesPorSemana, mediaSessoesPorSemana: mediaSessoes,
      sessoes: sessoesPorSemana.reduce((a, b) => a + b, 0),
      faltas: semanas.map((s) => (s.aderencia.faltas === 'desconhecido' ? 0 : s.aderencia.faltas)).reduce((a, b) => a + b, 0),
      semanasDeDeload: semanas.filter((s) => s.deload).map((s) => s.semanaInicio),
      volumePorMusculo: musculos, progressao, exerciciosEstagnados: estagnados,
      recomendacoes: {
        total: recs.length,
        aceitas: recs.filter((r) => ['aceita', 'aplicada', 'acompanhamento', 'resultado'].includes(r.estado)).length,
        recusadas: recs.filter((r) => r.estado === 'recusada').length,
        resultados: recs.filter((r) => r.estado === 'resultado').map((r) => ({ id: r.id, exercicioId: r.exercicioId, veredito: r.resultado.veredito })),
      },
    };
  }

  function resumosDe(usuario, { tipo, desde = null, ate = null, limite = 12 } = {}) {
    const l = q('SELECT chave, dados FROM resumos WHERE usuario=? AND tipo=? ORDER BY chave DESC').all(usuario, tipo)
      .filter((x) => (desde == null || x.chave >= desde) && (ate == null || x.chave <= ate)).slice(0, limite);
    return l.map((x) => JSON.parse(x.dados)).reverse();
  }

  return {
    ligar, registrarRecomendacoes, atualizarCiclo, recomendacoesDe, sincronizar, fatos, garantirResumos, resumosDe,
    desempenhoDaSessao, musculosDoExercicio,
  };
}
