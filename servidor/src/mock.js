// Respostas de DEMONSTRAÇÃO (sem IA). Servem para testar o app e o servidor
// sem Hermes. O servidor marca "demonstracao: true".

const CATALOGO = [
  ['Supino máquina', 'peito', 'maquinas', 1], ['Supino com halteres', 'peito', 'halteres', 1],
  ['Crucifixo no cabo', 'peito', 'cabos', 0], ['Flexão de braços', 'peito', 'corporal', 1],
  ['Puxada na frente', 'costas', 'cabos', 1], ['Remada máquina', 'costas', 'maquinas', 1],
  ['Remada com halteres', 'costas', 'halteres', 1], ['Barra fixa', 'costas', 'corporal', 1],
  ['Desenvolvimento com halteres', 'ombros', 'halteres', 1], ['Elevação lateral', 'ombros', 'halteres', 0],
  ['Elevação lateral no cabo', 'ombros', 'cabos', 0], ['Desenvolvimento máquina', 'ombros', 'maquinas', 1],
  ['Rosca direta com barra', 'biceps', 'barras', 0], ['Rosca no cabo', 'biceps', 'cabos', 0],
  ['Rosca alternada', 'biceps', 'halteres', 0], ['Tríceps corda', 'triceps', 'cabos', 0],
  ['Tríceps testa', 'triceps', 'barras', 0], ['Mergulho no banco', 'triceps', 'corporal', 0],
  ['Leg press', 'quadriceps', 'maquinas', 1], ['Agachamento livre', 'quadriceps', 'barras', 1],
  ['Cadeira extensora', 'quadriceps', 'maquinas', 0], ['Agachamento com peso do corpo', 'quadriceps', 'corporal', 1],
  ['Mesa flexora', 'posteriores', 'maquinas', 0], ['Stiff com halteres', 'posteriores', 'halteres', 1],
  ['Elevação pélvica', 'gluteos', 'barras', 1], ['Glúteo no cabo', 'gluteos', 'cabos', 0],
  ['Panturrilha em pé', 'panturrilhas', 'maquinas', 0], ['Panturrilha com halteres', 'panturrilhas', 'halteres', 0],
  ['Abdominal na polia', 'abdomen', 'cabos', 0], ['Prancha', 'abdomen', 'corporal', 0],
];

const DIVISAO = {
  1: [['peito', 'costas', 'ombros', 'quadriceps', 'posteriores', 'biceps', 'triceps']],
  2: [['peito', 'costas', 'ombros', 'biceps', 'triceps'], ['quadriceps', 'posteriores', 'gluteos', 'panturrilhas', 'abdomen']],
  3: [['peito', 'ombros', 'triceps'], ['costas', 'biceps', 'abdomen'], ['quadriceps', 'posteriores', 'gluteos', 'panturrilhas']],
  4: [['peito', 'triceps'], ['costas', 'biceps'], ['quadriceps', 'gluteos', 'panturrilhas'], ['ombros', 'posteriores', 'abdomen']],
  5: [['peito'], ['costas'], ['quadriceps', 'panturrilhas'], ['ombros', 'biceps', 'triceps'], ['posteriores', 'gluteos', 'abdomen']],
};

function montarRascunho(pedido) {
  const r = pedido.respostas ?? {};
  const dias = Math.min(5, Math.max(1, Number(r.diasDisponiveis) || 3));
  const equip = Array.isArray(r.equipamentos) && r.equipamentos.length ? r.equipamentos : ['maquinas'];
  const prio = new Set(Array.isArray(r.musculosPrioritarios) ? r.musculosPrioritarios : []);
  const maxEx = Math.max(3, Math.min(10, Math.floor((Number(r.minutosPorSessao) || 60) / 10)));
  const usados = new Set();

  const fichas = DIVISAO[dias].map((musculos, i) => {
    const exercicios = [];
    for (const m of musculos) {
      const daqui = CATALOGO.filter(([, mus]) => mus === m);
      const compat = daqui.filter(([, , eq]) => equip.includes(eq));
      const escolha = (compat.length ? compat : daqui).filter(([n]) => !usados.has(n));
      const vezes = prio.has(m) ? 2 : 1;
      for (const [nome, , , composto] of escolha.slice(0, vezes)) {
        usados.add(nome);
        exercicios.push({
          nome,
          series: prio.has(m) ? 4 : 3,
          repsMin: composto ? 6 : 10,
          repsMax: composto ? 10 : 15,
          descansoS: composto ? 120 : 75,
          rirAlvo: composto ? 2 : 1,
          execucao: 'Controle a descida e mantenha a técnica estável em todas as repetições.',
          progressao: 'Ao completar o topo da faixa em todas as séries, tente uma repetição a mais antes de subir a carga.',
          musculoPrincipal: m,
          objetivoSecundario: null,
          porque: `Trabalha ${m} diretamente. Rascunho de demonstração, sem IA.`,
        });
      }
    }
    return { nome: `TREINO ${String.fromCharCode(65 + i)}`, exercicios: exercicios.slice(0, maxEx) };
  });
  return { fichas };
}

export function responderMock(pedido) {
  const base = {
    versao: 1,
    avaliacaoId: pedido.avaliacaoId,
    tipo: pedido.tipo,
    demonstracao: true,
  };

  if (pedido.tipo === 'montar') {
    return {
      ...base,
      resumo: 'Rascunho de demonstração do servidor (sem IA). Revise antes de adicionar.',
      sugestoes: [],
      perguntas: [],
      explicacao: {
        volumeEDescanso: 'Dias divididos por grupos musculares, com mais exercícios nos músculos prioritários.',
        faixaReps: 'Compostos em faixa mais baixa e isoladores em faixa mais alta.',
        encerrarSerie: 'Encerre quando a técnica piorar ou sobrarem poucas repetições; não é preciso chegar à falha.',
        progressao: 'Mantenha a carga até completar o topo da faixa; então tente mais uma repetição e só depois o menor incremento.',
      },
      rascunho: montarRascunho(pedido),
    };
  }

  if (pedido.tipo === 'semanal') return mockSemanal(pedido, base);

  const sugestoes = [];
  let n = 0;
  for (const e of pedido.exercicios ?? []) {
    const comSeries = (e.sessoes ?? []).filter((s) => Array.isArray(s.series) && s.series.length);
    if (!comSeries.length) continue;
    const ult = comSeries[comSeries.length - 1];
    sugestoes.push({
      id: `s${++n}`,
      acao: 'observar',
      exercicioId: e.exercicioId,
      titulo: `Observar ${e.nome ?? 'o exercício'}`,
      motivo: 'Resposta de demonstração do servidor, sem IA. Observe mais uma sessão antes de mudar algo.',
      evidencia: [{
        sessaoId: ult.sessaoId,
        exercicioId: e.exercicioId,
        texto: `Sessão de ${ult.data}: ${ult.series.map((s) => s.reps).join('/')} repetições.`,
      }],
      confianca: 'baixa',
    });
    if (n >= 12) break;
  }

  return {
    ...base,
    resumo: sugestoes.length
      ? 'Análise de demonstração do servidor (sem IA).'
      : 'Sem sessões com séries detalhadas para analisar. Continue treinando e informe o esforço da última série.',
    recomendacao: 'manter',
    sugestoes,
    perguntas: [],
  };
}


const comSeriesDe = (e) => (e.sessoes ?? []).filter((s) => Array.isArray(s.series) && s.series.length);
const repsTexto = (s) => {
  const ult = s.series[s.series.length - 1];
  const carga = typeof ult.cargaKg === 'number' ? ` com ${ult.cargaKg} kg` : '';
  return `${s.series.map((x) => x.reps).join('/')} reps${carga}`;
};

// Relatório semanal de demonstração: só regras simples sobre os números do pedido.
function mockSemanal(pedido, base) {
  const exs = pedido.exercicios ?? [];
  const devida = pedido.revisaoDivisao?.devida === true;
  const limite = devida ? 2 : 3;
  const sugestoes = [];
  let n = 0;

  for (const e of exs) {
    if (sugestoes.length >= limite) break;
    if (e.comparacaoSeries?.status !== 'caindo') continue;
    const ss = comSeriesDe(e);
    if (!ss.length) continue;
    const ult = ss[ss.length - 1];
    sugestoes.push({
      id: `s${++n}`,
      acao: 'observar',
      exercicioId: e.exercicioId,
      titulo: `Observar ${e.nome}`,
      motivo: 'As repetições caíram em relação à sessão anterior com a mesma carga. Uma queda isolada não basta para mudar nada.',
      evidencia: [{ sessaoId: ult.sessaoId, exercicioId: e.exercicioId, texto: `Sessão de ${ult.data}: ${repsTexto(ult)}.` }],
      confianca: 'baixa',
    });
  }

  if (!sugestoes.length) {
    for (const e of [...exs].reverse()) {
      const ss = comSeriesDe(e);
      if (!ss.length) continue;
      const ult = ss[ss.length - 1];
      sugestoes.push({
        id: `s${++n}`,
        acao: 'manter',
        exercicioId: e.exercicioId,
        titulo: 'Manter o treino como está',
        motivo: 'Não há evidência suficiente para mudar nada nesta semana.',
        evidencia: [{ sessaoId: ult.sessaoId, exercicioId: e.exercicioId, texto: `Sessão de ${ult.data}: ${repsTexto(ult)}.` }],
        confianca: 'media',
      });
      break;
    }
  }

  if (devida) {
    const nomes = (pedido.revisaoDivisao.divisaoAtual ?? []).map((x) => x.ficha).join(', ');
    sugestoes.push({
      id: `s${++n}`,
      acao: 'revisar_divisao',
      exercicioId: null,
      titulo: 'Revisar a divisão do treino',
      motivo: `Já passou o prazo de revisão da divisão (${nomes}). Veja se cada músculo está sendo treinado na frequência que você quer e decida se mantém.`,
      evidencia: [{ dado: 'revisaoDivisao', texto: `Fichas em uso: ${nomes}.` }],
      confianca: 'media',
    });
  }

  const naSemana = pedido.periodo?.sessoesNaSemanaAtual;
  return {
    ...base,
    resumo: naSemana === 0
      ? 'Demonstração: nenhum treino registrado na semana atual.'
      : `Demonstração: ${naSemana} treino(s) na semana atual, ${(pedido.fichas ?? []).length} ficha(s) analisadas juntas.`,
    recomendacao: sugestoes.every((x) => x.acao === 'manter') ? 'manter' : 'observar',
    sugestoes,
    perguntas: [],
  };
}
