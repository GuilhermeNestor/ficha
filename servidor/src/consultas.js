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
        sessaoId: r.id, data: dia(r.inicio), fichaId: r.fichaId, ficha: nomeFicha[r.fichaId] ?? 'ficha removida',
        duracaoMin: Math.round((r.duracaoMs ?? 0) / 60000),
        seriesRegistradas: Array.isArray(r.seriesRealizadas) ? r.seriesRealizadas.length : 'desconhecido',
      })),
      treinosPorSemana: [...porSemana].sort().map(([semanaInicio, sessoes]) => ({ semanaInicio, sessoes })),
      volumeSemanalPorMusculo: volumeSemanal({ resultados: d.resultados, agora: ate, confirmados: d.confirmados, semanas, cal }),
      frequenciaPorMusculo: freq,
      fichasEmUso: d.fichas.map((f) => ({ fichaId: f.id, nome: f.nome, exercicios: (f.exercicios ?? []).length })),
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
      exercicio: { ids: [...ids], nomes: [...nomes] },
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
        id: g.id, criadaEm: g.criadoEm == null ? 'desconhecido' : dia(g.criadoEm), acao: g.acao, titulo: g.titulo,
        exercicioId: g.exercicioId, exercicio: nomes[g.exercicioId] ?? null, fichaId: g.fichaId,
        motivo: g.motivo, evidencia: g.evidencia, alteracao: g.alteracao,
        estado: g.estado, decididaEm: g.decididoEm == null ? null : dia(g.decididoEm),
        ciclo: ciclo(g),
        treinosDepoisDaMudanca: g.treinos.map((t) => ({
          sessaoId: t.sessaoId, aderencia: t.aderencia, detalhe: t.detalhe,
          data: dia(d.resultados.find((r) => r.id === t.sessaoId)?.inicio ?? 0),
        })),
      })),
    };
  }

  const tabela = {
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
