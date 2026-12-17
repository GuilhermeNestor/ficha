// As quatro ferramentas que o Hermes usa para consultar os treinos do usuário.
//
// Só leitura. Cada ferramenta consulta o banco de histórico do servidor e devolve
// datas, valores e IDs de sessão: nunca o banco inteiro, nunca nome, nascimento,
// observações de saúde, fotos ou sensor (nada disso existe aqui). O usuário vem
// do token do agente, não de um argumento: o agente não escolhe de quem lê.
import {
  calendario, volumeSemanal, frequenciaMusculos, tendenciaMedida, versaoEm, normalizarNome,
} from './resumo.js';

const DIA_MS = 86_400_000;
const MAX_TEXTO = 24_000; // teto da resposta de uma ferramenta (caracteres)

class ErroFerramenta extends Error {}
const int = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : null);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// Texto livre que vem do app (nomes, títulos): sem caracteres de controle e com teto de 80 caracteres.
// Motivo/evidência usam teto maior (300) porque precisam ser lidos pelo modelo para fazer sentido.
// eslint-disable-next-line no-control-regex
const limpar = (t, max = 80) => (typeof t === 'string' ? t.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : t);
const limparEvidencias = (l) => (Array.isArray(l) ? l.map((e) => (e && typeof e === 'object' && !Array.isArray(e) ? { ...e, ...(typeof e.texto === 'string' ? { texto: limpar(e.texto, 300) } : {}) } : e)) : l);

/** Esquema estrito: só as chaves declaradas, com tipo, faixa, enum e tamanho. Mensagens fixas (não ecoam o valor). */
function validarArgs(schema, args) {
  const props = schema.properties ?? {};
  for (const k of Object.keys(args)) if (!(k in props)) throw new ErroFerramenta('Argumento desconhecido: use só os campos do esquema da ferramenta.');
  for (const k of schema.required ?? []) if (args[k] == null) throw new ErroFerramenta(`${k} é obrigatório.`);
  for (const [k, p] of Object.entries(props)) {
    const v = args[k];
    if (v == null) continue;
    if (p.type === 'integer') {
      if (!Number.isInteger(v) || (p.minimum != null && v < p.minimum) || (p.maximum != null && v > p.maximum)) throw new ErroFerramenta(`${k} deve ser inteiro de ${p.minimum ?? '-∞'} a ${p.maximum ?? '∞'}.`);
    } else if (p.type === 'string') {
      if (typeof v !== 'string' || (p.maxLength != null && v.length > p.maxLength)) throw new ErroFerramenta(`${k} deve ser texto de até ${p.maxLength ?? 'N'} caracteres.`);
      if (p.enum && !p.enum.includes(v)) throw new ErroFerramenta(`${k} fora das opções permitidas.`);
      if (p.pattern && !new RegExp(p.pattern).test(v)) throw new ErroFerramenta(`${k} em formato inválido.`);
      args[k] = limpar(v, p.maxLength ?? 120);
    } else if (p.type === 'boolean' && typeof v !== 'boolean') throw new ErroFerramenta(`${k} deve ser verdadeiro/falso.`);
  }
}
const DATA = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', maxLength: 10 };

function dataParaMs(v, nome, fuso, fimDoDia = false) {
  if (v == null) return null;
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new ErroFerramenta(`${nome} deve ser uma data AAAA-MM-DD.`);
  const t = Date.parse(`${v}T00:00:00Z`);
  if (Number.isNaN(t)) throw new ErroFerramenta(`${nome} inválida.`);
  return t - fuso * 3600_000 + (fimDoDia ? DIA_MS - 1 : 0);
}
function inteiroEntre(v, padrao, min, max, nome) {
  if (v == null) return padrao;
  if (!Number.isInteger(v) || v < min || v > max) throw new ErroFerramenta(`${nome} deve ser inteiro de ${min} a ${max}.`);
  return v;
}

export const FERRAMENTAS = [
  {
    name: 'resumo_do_periodo',
    description: 'Resumo dos treinos de um período (padrão: últimas 4 semanas): sessões com ID e data, '
      + 'treinos por semana, volume direto/indireto por músculo, dias por músculo, fichas em uso e '
      + 'até quando os dados foram sincronizados. Use para ter o panorama antes de olhar um exercício.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        semanas: { type: 'integer', minimum: 1, maximum: 26, description: 'Quantas semanas de calendário, contando a atual. Padrão 4.' },
      },
    },
  },
  {
    name: 'historico_do_exercicio',
    description: 'Histórico de um exercício, série a série (reps e carga), com o ID de cada sessão, a data, '
      + 'o RIR da última série e o que a ficha previa NAQUELE dia. Sempre devolve a primeira sessão e as mais '
      + 'recentes, para comparar o começo com o agora. Aceita o ID do exercício ou o nome (ex.: "SUPINO RETO"); '
      + 'o nome junta o mesmo exercício de fichas diferentes.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['exercicio'],
      properties: {
        exercicio: { type: 'string', maxLength: 120, description: 'ID ou nome do exercício.' },
        desde: { type: 'string', description: 'Só sessões a partir desta data (AAAA-MM-DD). A primeira sessão vem sempre.' },
        limite: { type: 'integer', minimum: 1, maximum: 30, description: 'Quantas sessões recentes devolver. Padrão 6.' },
      },
    },
  },
  {
    name: 'historico_de_medidas',
    description: 'Evolução de uma medida corporal (peso, gordura ou cintura): datas, valores e tendência. '
      + 'Se o usuário não autorizou o compartilhamento de medidas, informa isso e não devolve valores.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['tipo'],
      properties: {
        tipo: { type: 'string', enum: ['peso', 'gordura', 'cintura'] },
        desde: { type: 'string', description: 'Só medidas a partir desta data (AAAA-MM-DD).' },
      },
    },
  },
  {
    name: 'consultar_recomendacoes',
    description: 'Recomendações já feitas ao usuário e o que aconteceu com elas: motivo, sessões usadas como evidência, '
      + 'se ele aceitou ou ignorou e, para as aceitas, os treinos feitos DEPOIS da mudança e se seguiram o sugerido. '
      + '"aceita_sem_treino" significa que a ficha mudou mas ainda não houve treino com a mudança: não conclua que funcionou.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        estado: { type: 'string', enum: ['pendente', 'aceita', 'ignorada', 'obsoleta', 'todas'], description: 'Padrão: todas.' },
        exercicio: { type: 'string', maxLength: 120, description: 'ID ou nome do exercício, para filtrar.' },
        limite: { type: 'integer', minimum: 1, maximum: 30, description: 'Padrão 10.' },
      },
    },
  },
  {
    name: 'desempenho_do_exercicio',
    description: 'Desempenho de um exercício por período, desde o primeiro treino, sem trazer tudo: por semana (séries, repetições, '
      + 'volume em kg, maior carga, melhor série estimada) ou por sessão (série a série: reps e carga). Pagina do mais antigo para o mais novo.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['exercicio'],
      properties: {
        exercicio: { type: 'string', maxLength: 120, description: 'ID ou nome do exercício.' },
        desde: { ...DATA, description: 'AAAA-MM-DD (opcional).' },
        ate: { ...DATA, description: 'AAAA-MM-DD (opcional).' },
        agrupar: { type: 'string', enum: ['semana', 'sessao'], description: 'Padrão: semana.' },
        limite: { type: 'integer', minimum: 1, maximum: 60, description: 'Itens por página. Padrão 12.' },
        pagina: { type: 'integer', minimum: 0, maximum: 500, description: 'Página, a partir de 0.' },
      },
    },
  },
  {
    name: 'fichas_e_versoes',
    description: 'Fichas atuais (exercícios, séries, repetições, carga da ficha) e as versões anteriores de cada uma, com o que mudou '
      + 'entre uma versão e a seguinte.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        fichaId: { type: 'string', maxLength: 120, description: 'Só esta ficha (opcional).' },
        versoes: { type: 'integer', minimum: 1, maximum: 20, description: 'Quantas versões recentes por ficha. Padrão 5.' },
      },
    },
  },
  {
    name: 'volume_por_musculo',
    description: 'Volume (séries diretas/indiretas) e frequência (dias) por grupo muscular, semana a semana, desde o primeiro treino. '
      + 'Calculado pelo servidor sobre semanas completas.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        musculo: { type: 'string', enum: ['peito', 'costas', 'ombros', 'biceps', 'triceps', 'quadriceps', 'posteriores', 'gluteos', 'panturrilhas', 'abdomen'] },
        desde: { ...DATA, description: 'Segunda-feira inicial (opcional).' },
        limite: { type: 'integer', minimum: 1, maximum: 52, description: 'Semanas mais recentes. Padrão 12.' },
      },
    },
  },
  {
    name: 'resumos_semanais_e_ciclos',
    description: 'Resumos determinísticos já calculados: por semana (sessões, volume, esforço, faltas, deload) ou por ciclo de 6 semanas '
      + '(progressão por exercício, estagnação, volume médio, recomendações e resultados).',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['tipo'],
      properties: {
        tipo: { type: 'string', enum: ['semana', 'ciclo'] },
        desde: { ...DATA },
        limite: { type: 'integer', minimum: 1, maximum: 26, description: 'Padrão 6.' },
      },
    },
  },
  {
    name: 'resultado_das_recomendacoes',
    description: 'Recomendações anteriores com o ciclo completo (sugerida, aceita/recusada, aplicada, acompanhamento, resultado), a sessão que testou a '
      + 'mudança e o resultado observado. "aceita_sem_treino", "treino_sem_alteracao" e "alteracao_executada" são situações diferentes: não confunda.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        estado: { type: 'string', enum: ['sugerida', 'aceita', 'recusada', 'aplicada', 'acompanhamento', 'resultado', 'obsoleta'] },
        exercicio: { type: 'string', maxLength: 120 },
        limite: { type: 'integer', minimum: 1, maximum: 30, description: 'Padrão 10.' },
      },
    },
  },
  {
    name: 'consultar_memoria',
    description: 'Fatos e decisões estáveis registrados pelo servidor a partir das decisões do usuário (aceitou/recusou, não repetir antes de..., '
      + 'resultados observados, última revisão da divisão). Não contém texto livre.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        tipo: { type: 'string', enum: ['decisao', 'preferencia', 'aprendizado', 'divisao'] },
        limite: { type: 'integer', minimum: 1, maximum: 50, description: 'Padrão 30.' },
      },
    },
  },
  {
    name: 'consultar_restricoes',
    description: 'Restrições informadas pelo usuário (lista curta de rótulos), somente se ele autorizou compartilhá-las. Nunca diagnostique nem trate.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
];

export function criarConsultas({ historico, config }) {
  const fuso = config.fusoHoras;
  const { dia } = calendario(fuso);

  const dadosAte = (d) => {
    let ms = null;
    for (const r of d.resultados) if (ms == null || r.inicio > ms) ms = r.inicio;
    return ms == null ? 'desconhecido' : dia(ms);
  };

  function resumoDoPeriodo(usuario, args, ate) {
    const semanas = inteiroEntre(args.semanas, 4, 1, 26, 'semanas');
    const d = historico.dados(usuario, ate);
    const cal = calendario(fuso);
    const inicioJanela = cal.segunda(ate) - 7 * (semanas - 1) * DIA_MS;
    const naJanela = d.resultados.filter((r) => r.inicio >= inicioJanela).sort((a, b) => a.inicio - b.inicio);
    const nomeFicha = Object.fromEntries(d.fichas.map((f) => [f.id, f.nome]));
    const porSemana = new Map();
    for (const r of naJanela) {
      const k = cal.dia(cal.segunda(r.inicio));
      porSemana.set(k, (porSemana.get(k) ?? 0) + 1);
    }
    const freq = frequenciaMusculos({ resultados: naJanela, confirmados: d.confirmados, cal });
    if (freq.mediaDiasPorSemana) delete freq.mediaDiasPorSemana; // a média é de 4 semanas; aqui vale por semana
    const sugs = historico.sugestoesDe(usuario, ate);
    return {
      periodo: { inicio: dia(inicioJanela), fim: dia(ate), semanas },
      dadosSincronizadosAte: dadosAte(d),
      sessoes: naJanela.slice(-60).map((r) => ({
        sessaoId: r.id, data: dia(r.inicio), fichaId: r.fichaId, ficha: limpar(nomeFicha[r.fichaId]) ?? 'ficha removida',
        duracaoMin: Math.round((r.duracaoMs ?? 0) / 60000),
        seriesRegistradas: Array.isArray(r.seriesRealizadas) ? r.seriesRealizadas.length : 'desconhecido',
      })),
      treinosPorSemana: [...porSemana].sort().map(([semanaInicio, sessoes]) => ({ semanaInicio, sessoes })),
      volumeSemanalPorMusculo: volumeSemanal({ resultados: d.resultados, agora: ate, confirmados: d.confirmados, semanas, cal }),
      frequenciaPorMusculo: freq,
      fichasEmUso: d.fichas.map((f) => ({ fichaId: f.id, nome: limpar(f.nome), exercicios: (f.exercicios ?? []).length })),
      recomendacoesPendentes: sugs.filter((x) => x.estado === 'pendente').length,
    };
  }

  function combina(q, exId, exNome) {
    const alvo = normalizarNome(q);
    return exId === q || normalizarNome(exNome ?? '') === alvo;
  }

  function historicoDoExercicio(usuario, args, ate) {
    if (typeof args.exercicio !== 'string' || !args.exercicio.trim()) throw new ErroFerramenta('exercicio é obrigatório.');
    const q = args.exercicio.trim();
    const limite = inteiroEntre(args.limite, 6, 1, 30, 'limite');
    const desde = dataParaMs(args.desde, 'desde', fuso);
    const d = historico.dados(usuario, ate);
    const esf = new Map(d.esforco.map((e) => [`${e.resultadoId}|${e.exercicioId}|${e.serie}`, e]));
    const ids = new Set(); const nomes = new Set();
    const sessoes = [];
    for (const r of [...d.resultados].sort((a, b) => a.inicio - b.inicio)) {
      if (!Array.isArray(r.seriesRealizadas)) continue;
      const series = r.seriesRealizadas
        .filter((s) => s && typeof s === 'object' && combina(q, s.exercicioId, s.exercicioNome))
        .sort((a, b) => (int(a.serie) ?? 0) - (int(b.serie) ?? 0));
      if (series.length === 0) continue;
      const exId = series[0].exercicioId;
      ids.add(exId); nomes.add(normalizarNome(series[0].exercicioNome ?? ''));
      const ultima = int(series[series.length - 1].serie) ?? 0;
      const reg = esf.get(`${r.id}|${exId}|${ultima}`);
      const versao = versaoEm(d.versoes[r.fichaId], r.inicio);
      const exFicha = versao?.ficha.exercicios?.find((e) => e.id === exId);
      sessoes.push({
        sessaoId: r.id, data: dia(r.inicio), fichaId: r.fichaId, exercicioId: exId,
        series: series.map((s) => ({ n: int(s.serie), reps: int(s.repeticoes), cargaKg: num(s.carga), meta: int(s.meta) })),
        rirUltimaSerie: typeof reg?.resposta === 'string' ? reg.resposta : 'desconhecido',
        planejadoNoDia: exFicha
          ? { series: int(exFicha.series), reps: int(exFicha.reps), cargaKg: num(exFicha.carga), fichaVigenteDesde: dia(versao.desde) }
          : 'desconhecido',
      });
    }
    if (sessoes.length === 0) {
      const parecidos = new Set();
      for (const f of d.fichas) for (const e of f.exercicios ?? []) {
        if (normalizarNome(e.nome ?? '').includes(normalizarNome(q)) || normalizarNome(q).includes(normalizarNome(e.nome ?? ''))) parecidos.add(`${e.id} (${e.nome})`);
      }
      return { encontrado: false, dadosSincronizadosAte: dadosAte(d), observacao: 'Nenhuma sessão com séries registradas para esse exercício.', exerciciosParecidosNasFichas: [...parecidos].slice(0, 8) };
    }
    const filtradas = desde == null ? sessoes : sessoes.filter((x, i) => i === 0 || Date.parse(`${x.data}T00:00:00Z`) - fuso * 3600_000 >= desde);
    const recentes = filtradas.slice(-limite);
    const primeira = sessoes[0];
    const mostradas = recentes.some((x) => x.sessaoId === primeira.sessaoId) ? recentes : [primeira, ...recentes];
    let melhor = null;
    for (const x of sessoes) for (const s of x.series) {
      if (s.cargaKg != null && (melhor == null || s.cargaKg > melhor.cargaKg || (s.cargaKg === melhor.cargaKg && (s.reps ?? 0) > (melhor.reps ?? 0)))) {
        melhor = { cargaKg: s.cargaKg, reps: s.reps, sessaoId: x.sessaoId, data: x.data };
      }
    }
    return {
      encontrado: true,
      exercicio: { ids: [...ids], nomes: [...nomes].map((n) => limpar(n)) },
      dadosSincronizadosAte: dadosAte(d),
      totalSessoes: sessoes.length,
      primeiraSessao: primeira,
      sessoes: mostradas,
      omitidas: Math.max(0, filtradas.length - recentes.length),
      melhorSerieDeCarga: melhor,
    };
  }

  function historicoDeMedidas(usuario, args, ate) {
    const chave = { peso: 'pesoKg', gordura: 'gorduraPct', cintura: 'cinturaCm' }[args.tipo];
    if (!chave) throw new ErroFerramenta('tipo deve ser peso, gordura ou cintura.');
    const d = historico.dados(usuario, ate);
    if (!d.medidasAutorizadas) return { status: 'nao_autorizado', observacao: 'O usuário não compartilha medidas corporais. Não tente inferi-las.' };
    const desde = dataParaMs(args.desde, 'desde', fuso);
    const pontos = d.medidas.filter((m) => num(m[chave]) != null && (desde == null || m.data >= desde))
      .sort((a, b) => a.data - b.data).map((m) => ({ data: dia(m.data), valor: m[chave] }));
    if (pontos.length === 0) return { status: 'desconhecido', observacao: 'Sem medidas desse tipo no período.' };
    return { status: 'ok', tipo: args.tipo, pontos: pontos.slice(-60), tendencia: tendenciaMedida(pontos) };
  }

  function ciclo(g) {
    if (g.estado !== 'aceita') return g.estado;
    if (g.treinos.length === 0) return 'aceita_sem_treino';
    if (g.treinos.some((t) => t.aderencia === 'seguiu')) return 'aceita_e_treinou';
    if (g.treinos.every((t) => t.aderencia === 'nao_avaliavel')) return 'aceita_treinou_nao_avaliavel';
    return 'aceita_treinou_sem_seguir';
  }

  function consultarRecomendacoes(usuario, args, ate) {
    const estado = args.estado ?? 'todas';
    if (!['pendente', 'aceita', 'ignorada', 'obsoleta', 'todas'].includes(estado)) throw new ErroFerramenta('estado inválido.');
    const limite = inteiroEntre(args.limite, 10, 1, 30, 'limite');
    const d = historico.dados(usuario, ate);
    const nomes = {};
    for (const f of d.fichas) for (const e of f.exercicios ?? []) nomes[e.id] = e.nome;
    let lista = historico.sugestoesDe(usuario, ate).filter((g) => estado === 'todas' || g.estado === estado);
    if (typeof args.exercicio === 'string' && args.exercicio.trim()) {
      const q = args.exercicio.trim();
      lista = lista.filter((g) => g.exercicioId === q || normalizarNome(nomes[g.exercicioId] ?? '') === normalizarNome(q));
    }
    return {
      dadosSincronizadosAte: dadosAte(d),
      total: lista.length,
      recomendacoes: lista.slice(0, limite).map((g) => ({
        id: g.id, criadaEm: g.criadoEm == null ? 'desconhecido' : dia(g.criadoEm), acao: g.acao, titulo: limpar(g.titulo),
        exercicioId: g.exercicioId, exercicio: limpar(nomes[g.exercicioId]) ?? null, fichaId: g.fichaId,
        motivo: limpar(g.motivo, 300), evidencia: limparEvidencias(g.evidencia), alteracao: g.alteracao,
        estado: g.estado, decididaEm: g.decididoEm == null ? null : dia(g.decididoEm),
        ciclo: ciclo(g),
        treinosDepoisDaMudanca: g.treinos.map((t) => ({
          sessaoId: t.sessaoId, aderencia: t.aderencia, detalhe: t.detalhe,
          data: dia(d.resultados.find((r) => r.id === t.sessaoId)?.inicio ?? 0),
        })),
      })),
    };
  }

  const resumoDeSessao = (r, exId) => {
    const series = (Array.isArray(r.seriesRealizadas) ? r.seriesRealizadas : []).filter((s) => s && s.exercicioId === exId);
    return { series, des: historico.memoria.desempenhoDaSessao(series) };
  };

  function acharExercicio(d, q) {
    const ids = new Set();
    for (const r of d.resultados) for (const s of r.seriesRealizadas ?? []) if (s && combina(q, s.exercicioId, s.exercicioNome)) ids.add(s.exercicioId);
    return ids;
  }

  function desempenhoDoExercicio(usuario, args, ate) {
    const q = args.exercicio.trim();
    if (!q) throw new ErroFerramenta('exercicio é obrigatório.');
    const desde = dataParaMs(args.desde, 'desde', fuso);
    const ateArg = dataParaMs(args.ate, 'ate', fuso, true);
    const limite = args.limite ?? 12; const pagina = args.pagina ?? 0;
    const d = historico.dados(usuario, ate);
    const ids = acharExercicio(d, q);
    if (ids.size === 0) return { encontrado: false, dadosSincronizadosAte: dadosAte(d), observacao: 'Nenhuma sessão com séries registradas para esse exercício.' };
    const esf = new Map(d.esforco.map((e) => [`${e.resultadoId}|${e.exercicioId}|${e.serie}`, e.resposta]));
    const cal = calendario(fuso);
    const sess = [];
    for (const r of [...d.resultados].sort((a, b) => a.inicio - b.inicio)) {
      if ((desde != null && r.inicio < desde) || (ateArg != null && r.inicio > ateArg)) continue;
      for (const exId of ids) {
        const { series, des } = resumoDeSessao(r, exId);
        if (series.length === 0) continue;
        series.sort((a, b) => (int(a.serie) ?? 0) - (int(b.serie) ?? 0));
        const ultima = int(series[series.length - 1].serie) ?? 0;
        sess.push({ r, exId, series, des, rir: esf.get(`${r.id}|${exId}|${ultima}`) ?? 'desconhecido' });
      }
    }
    const agrupar = args.agrupar ?? 'semana';
    let itens;
    if (agrupar === 'sessao') {
      itens = sess.map((x) => ({
        sessaoId: x.r.id, data: dia(x.r.inicio), exercicioId: x.exId, ...x.des, rirUltimaSerie: x.rir,
        seriesDetalhe: x.series.map((s) => ({ n: int(s.serie), reps: int(s.repeticoes), cargaKg: num(s.carga) })),
      }));
    } else {
      const por = new Map();
      for (const x of sess) {
        const k = cal.dia(cal.segunda(x.r.inicio));
        const a = por.get(k) ?? { semanaInicio: k, sessoes: 0, series: 0, reps: 0, volumeKg: 0, cargaMaxKg: 0, e1rmKg: 0, sessaoIds: [] };
        a.sessoes++; a.series += x.des.series; a.reps += x.des.reps; a.volumeKg += x.des.volumeKg;
        a.cargaMaxKg = Math.max(a.cargaMaxKg, x.des.cargaMaxKg); a.e1rmKg = Math.max(a.e1rmKg, x.des.e1rmKg); a.sessaoIds.push(x.r.id);
        por.set(k, a);
      }
      itens = [...por.values()].map((a) => ({ ...a, volumeKg: Math.round(a.volumeKg * 10) / 10 }));
    }
    const fatia = itens.slice(pagina * limite, (pagina + 1) * limite);
    return {
      encontrado: true, exercicioIds: [...ids], agrupar, dadosSincronizadosAte: dadosAte(d),
      primeiraData: sess.length ? dia(sess[0].r.inicio) : null, totalItens: itens.length,
      pagina, temMais: (pagina + 1) * limite < itens.length, itens: fatia,
    };
  }

  function mudancas(ant, atual) {
    const a = new Map((ant?.exercicios ?? []).map((e) => [e.id, e]));
    const b = new Map((atual.exercicios ?? []).map((e) => [e.id, e]));
    const nome = (e) => limpar(e.nome);
    return {
      adicionados: [...b.values()].filter((e) => !a.has(e.id)).map(nome),
      removidos: [...a.values()].filter((e) => !b.has(e.id)).map(nome),
      alterados: [...b.values()].filter((e) => a.has(e.id)).flatMap((e) => {
        const o = a.get(e.id); const campos = [];
        for (const k of ['series', 'reps', 'carga']) if (o[k] !== e[k]) campos.push({ campo: k === 'carga' ? 'cargaKg' : k, de: o[k] ?? null, para: e[k] ?? null });
        return campos.length ? [{ exercicio: nome(e), exercicioId: e.id, campos }] : [];
      }),
    };
  }

  function fichasEVersoes(usuario, args, ate) {
    const d = historico.dados(usuario, ate);
    const n = args.versoes ?? 5;
    const ids = Object.keys(d.versoes).filter((id) => args.fichaId == null || id === args.fichaId);
    const atuais = new Set(d.fichas.map((f) => f.id));
    return {
      dadosSincronizadosAte: dadosAte(d),
      fichas: ids.map((id) => {
        const vs = d.versoes[id];
        const atual = vs[vs.length - 1];
        return {
          fichaId: id, nome: limpar(atual.ficha.nome), emUso: atuais.has(id), versaoAtualDesde: dia(atual.desde), totalVersoes: vs.length,
          exercicios: (atual.ficha.exercicios ?? []).map((e) => ({ exercicioId: e.id, nome: limpar(e.nome), series: int(e.series), reps: int(e.reps), cargaKg: num(e.carga) })),
          versoesAnteriores: vs.slice(0, -1).slice(-n).reverse().map((v, i, arr) => {
            const idx = vs.indexOf(v);
            return { desde: dia(v.desde), exercicios: (v.ficha.exercicios ?? []).length, mudouParaEstaVersao: mudancas(vs[idx - 1], v.ficha) };
          }),
        };
      }),
    };
  }

  function semanasResumidas(usuario, ate) {
    historico.memoria.garantirResumos(usuario, { ate, fusoHoras: fuso });
  }

  function volumePorMusculo(usuario, args, ate) {
    semanasResumidas(usuario, ate);
    const limite = args.limite ?? 12;
    const todas = historico.memoria.resumosDe(usuario, { tipo: 'semana', desde: args.desde ?? null, limite: 520 }).slice(-limite);
    const semanas = todas.map((s) => {
      const vol = s.volumePorMusculo === 'desconhecido' ? 'desconhecido' : args.musculo ? (s.volumePorMusculo[args.musculo] ?? { direto: 0, indireto: 0 }) : s.volumePorMusculo;
      const dias = s.diasPorMusculo === 'desconhecido' ? 'desconhecido' : args.musculo ? (s.diasPorMusculo[args.musculo] ?? 0) : s.diasPorMusculo;
      return { semanaInicio: s.semanaInicio, sessoes: s.sessoes, series: vol, diasComTreino: dias, deload: s.deload };
    });
    return { dadosSincronizadosAte: dadosAte(historico.dados(usuario, ate)), observacao: 'Só semanas completas.', musculo: args.musculo ?? 'todos', semanas };
  }

  function resumosTool(usuario, args, ate) {
    semanasResumidas(usuario, ate);
    const lista = historico.memoria.resumosDe(usuario, { tipo: args.tipo, desde: args.desde ?? null, limite: args.limite ?? 6 });
    return { tipo: args.tipo, total: lista.length, resumos: lista, observacao: lista.length ? 'Gerado pelo servidor, determinístico.' : 'Ainda não há semanas/ciclos completos.' };
  }

  function resultadoDasRecomendacoes(usuario, args, ate) {
    const d = historico.dados(usuario, ate);
    const nomes = {};
    for (const f of d.fichas) for (const e of f.exercicios ?? []) nomes[e.id] = e.nome;
    let lista = historico.memoria.recomendacoesDe(usuario, { estado: args.estado ?? null, limite: 200, ate });
    if (args.exercicio) {
      const qn = args.exercicio.trim();
      lista = lista.filter((g) => g.exercicioId === qn || normalizarNome(nomes[g.exercicioId] ?? '') === normalizarNome(qn));
    }
    return {
      dadosSincronizadosAte: dadosAte(d), total: lista.length,
      recomendacoes: lista.slice(0, args.limite ?? 10).map((g) => ({
        id: g.id, acao: g.acao, titulo: limpar(g.titulo), exercicioId: g.exercicioId, exercicio: limpar(nomes[g.exercicioId]) ?? null,
        motivo: limpar(g.motivo, 300), confianca: g.confianca, alteracao: g.alteracao, evidencia: limparEvidencias(g.evidencia),
        estado: g.estado, situacao: g.situacao, criadaEm: g.criadaEm == null ? 'desconhecido' : dia(g.criadaEm),
        decididaEm: g.decididaEm == null ? null : dia(g.decididaEm), sessaoQueTestouAMudanca: g.sessaoTesteId, resultadoObservado: g.resultado,
      })),
    };
  }

  const consultarMemoria = (usuario, args) => ({ fatos: historico.memoria.fatos(usuario, { tipo: args.tipo ?? null, limite: args.limite ?? 30 }) });

  function consultarRestricoes(usuario, _args, ate) {
    const d = historico.dados(usuario, ate);
    if (d.restricoes == null) return { status: 'nao_autorizado', observacao: 'O usuário não compartilha restrições. Não tente inferi-las.' };
    return { status: 'ok', restricoes: d.restricoes.map((x) => limpar(x, 60)), observacao: 'Rótulos informados pelo usuário. Não diagnostique nem trate.' };
  }

  const tabela = {
    desempenho_do_exercicio: desempenhoDoExercicio,
    fichas_e_versoes: fichasEVersoes,
    volume_por_musculo: volumePorMusculo,
    resumos_semanais_e_ciclos: resumosTool,
    resultado_das_recomendacoes: resultadoDasRecomendacoes,
    consultar_memoria: consultarMemoria,
    consultar_restricoes: consultarRestricoes,
    resumo_do_periodo: resumoDoPeriodo,
    historico_do_exercicio: historicoDoExercicio,
    historico_de_medidas: historicoDeMedidas,
    consultar_recomendacoes: consultarRecomendacoes,
  };

  /**
   * Executa uma ferramenta para `usuario`. `ate` (ms) limita o que ela enxerga:
   * numa revisão semanal é o instante agendado, não o "agora" (período certo).
   * Devolve { texto, dados } ou lança ErroFerramenta (mensagem segura para o agente).
   */
  function executar(usuario, nome, args = {}, ate = Date.now()) {
    const f = tabela[nome];
    if (!f) throw new ErroFerramenta(`Ferramenta desconhecida: ${nome}.`);
    if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new ErroFerramenta('Os argumentos devem ser um objeto.');
    args = { ...args };
    validarArgs(FERRAMENTAS.find((x) => x.name === nome).inputSchema, args);
    const dados = f(usuario, args, ate);
    let texto = JSON.stringify(dados);
    if (texto.length > MAX_TEXTO) {
      texto = JSON.stringify({ ...dados, aviso: 'Resposta cortada por tamanho. Peça um período ou exercício mais específico.' }).slice(0, MAX_TEXTO);
      // Corte seguro: devolve um JSON válido e curto em vez de um pedaço quebrado.
      texto = JSON.stringify({ aviso: 'Resposta grande demais. Use semanas menores, limite menor ou filtre por exercício.', dadosSincronizadosAte: dados.dadosSincronizadosAte ?? 'desconhecido' });
    }
    return { texto, dados };
  }

  return { executar, ErroFerramenta, FERRAMENTAS, historico };
}

export { ErroFerramenta };
