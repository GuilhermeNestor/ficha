// Perfil FICTÍCIO de hipertrofia: 26 semanas (6 meses) de treino de uma pessoa que não existe.
// Determinístico: a mesma seed dá exatamente o mesmo resultado (nenhum Date.now/Math.random).
//
// Realismo:
//   - semanas 1-12: divisão ABC (seg/qua/sex); semanas 13-26: ABCD (seg/ter/qui/sex), com troca de exercício
//     na ficha A e a ficha D (ombros) criada; cada mudança é uma nova VERSÃO da ficha (fichasVersoes).
//   - dupla progressão: reps de 8 a 12; ao bater 12 reps em todas as séries, sobe a carga e volta para 8.
//   - deload nas semanas 7, 14 e 21 (menos séries, cargas a 85%); faltas aleatórias (~10%) e uma semana ruim (17).
//   - RIR (campo "resposta" do esforço) da última série de cada exercício, 0 a 3.
//   - medidas mensais (peso, gordura, cintura) e restrições NÃO são enviadas aqui (dependem de consentimento).
//   - 4 recomendações com desfechos diferentes (ver `recomendacoes`): resultado observado, recusada,
//     aceita sem treino e treino sem a alteração.
//
// Uso:  import { gerarPerfil } from './gerar.js';   |   node gerar.js [seed]  -> imprime o resumo.
import { fileURLToPath } from 'node:url';

export const SEED_PADRAO = 20260613;
const DIA = 86_400_000;
const SEMANA = 7 * DIA;
// Domingo 13/12/2026 21:00 UTC = 18:00 em America/Sao_Paulo (UTC-3): o horário da avaliação semanal.
export const FIM_MS = Date.UTC(2026, 11, 13, 21, 0);
export const SEMANAS = 26;
// Segunda-feira da semana 1 (00:00 UTC; os treinos saem às 12:00 UTC = 09:00 locais).
export const INICIO_MS = Date.UTC(2026, 11, 14) - SEMANAS * SEMANA;

function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// id, nome, séries, carga inicial, incremento, "alto" = ocupa carga alta (pernas)
const EX = {
  a1: ['SUPINO RETO', 4, 40, 2.5], a2: ['SUPINO INCLINADO', 3, 30, 2.5], a3: ['CRUCIFIXO', 3, 14, 1],
  a3b: ['CRUZAMENTO DE CABOS', 3, 15, 2.5], a4: ['TRICEPS CORDA', 3, 25, 2.5], a5: ['TRICEPS TESTA', 3, 20, 2.5],
  b1: ['PUXADA FRENTE', 4, 45, 2.5], b2: ['REMADA CURVADA', 4, 40, 2.5], b3: ['REMADA BAIXA', 3, 40, 2.5],
  b4: ['ROSCA DIRETA', 3, 14, 1], b5: ['ROSCA MARTELO', 3, 10, 1],
  c1: ['AGACHAMENTO', 4, 60, 5], c2: ['LEG PRESS', 4, 140, 10], c3: ['MESA FLEXORA', 3, 35, 2.5],
  c4: ['STIFF', 3, 50, 5], c5: ['PANTURRILHA EM PE', 4, 50, 5],
  d1: ['DESENVOLVIMENTO', 4, 20, 2], d2: ['ELEVACAO LATERAL', 4, 8, 1], d3: ['ABDOMINAL', 3, 0, 0],
};
const nomeEx = (id) => EX[id][0];

// Fichas por fase. Fase 1 = ABC (semanas 1-12); fase 2 = ABCD (13-26).
const FICHAS = {
  1: {
    A: ['a1', 'a2', 'a3', 'a4', 'a5'],
    B: ['b1', 'b2', 'b3', 'b4', 'b5'],
    C: ['c1', 'c2', 'c3', 'c4', 'c5'],
  },
  2: {
    A: ['a1', 'a2', 'a3b', 'a4', 'a5'], // troca CRUCIFIXO por CRUZAMENTO DE CABOS
    B: ['b1', 'b2', 'b3', 'b4', 'b5'],
    C: ['c1', 'c2', 'c3', 'c4', 'c5'],
    D: ['d1', 'd2', 'd3'],
  },
};
// Em ABC o ombro não existia: DESENVOLVIMENTO/ELEVACAO LATERAL entram só na fase 2 (ficha D).
const NOME_FICHA = { A: 'PEITO E TRICEPS', B: 'COSTAS E BICEPS', C: 'PERNAS', D: 'OMBROS E ABDOMEN' };
const DIAS_SEMANA = { 1: { A: 0, B: 2, C: 4 }, 2: { A: 0, B: 1, C: 3, D: 4 } }; // offset a partir da segunda
const DELOADS = new Set([7, 14, 21]);
const SEMANA_RUIM = 17;
const FICHA_ID = (letra) => `ficha_${letra.toLowerCase()}`;
const EX_ID = (id) => `ex_${id}`;

export function gerarPerfil({ seed = SEED_PADRAO, tamanhoLote = 80 } = {}) {
  const rnd = prng(seed);
  const estado = {}; // exercício -> { carga, reps }
  for (const id of Object.keys(EX)) estado[id] = { carga: EX[id][2], reps: 8 };

  const sessoes = [];
  const faltas = [];
  const progressaoApos = {}; // exercício -> lista { semana, carga }
  const aplicarCarga = []; // mudanças de carga vindas de recomendações aceitas: { semana, ex, carga }

  // Recomendações: ids estáveis; os números saem da simulação (ver abaixo).
  const recs = {};

  for (let semana = 1; semana <= SEMANAS; semana++) {
    const fase = semana <= 12 ? 1 : 2;
    const deload = DELOADS.has(semana);
    const dias = DIAS_SEMANA[fase];
    for (const [letra, offset] of Object.entries(dias)) {
      const perdeu = semana === SEMANA_RUIM ? letra !== 'A' : (rnd() < 0.1 && !deload);
      const inicio = INICIO_MS + (semana - 1) * SEMANA + offset * DIA + 12 * 3600_000 + Math.floor(rnd() * 40) * 60_000;
      if (perdeu) { faltas.push({ semana, ficha: letra }); continue; }
      const id = `sess_${String(semana).padStart(2, '0')}${letra}`;
      const series = []; const esforco = []; const cargas = [];
      let t = inicio;
      for (const exId of FICHAS[fase][letra]) {
        const [nome, nSeries0, , inc] = EX[exId];
        const st = estado[exId];
        // recomendação aceita que muda a carga: vale a partir da semana indicada
        for (const m of aplicarCarga) if (m.ex === exId && m.semana === semana) { st.carga = m.carga; st.reps = 8; }
        const nSeries = deload ? Math.max(2, nSeries0 - 2) : nSeries0;
        const carga = deload ? Math.round(st.carga * 0.85 * 2) / 2 : st.carga;
        const todasNoTopo = [];
        for (let s = 1; s <= nSeries; s++) {
          const queda = s === 1 ? 0 : Math.floor(rnd() * 2) + (s >= 4 ? 1 : 0); // fadiga entre séries
          const reps = deload ? 12 : Math.max(5, Math.min(12, st.reps - queda + (rnd() < 0.25 ? 1 : 0)));
          t += 150_000;
          series.push({ exercicioId: EX_ID(exId), exercicioNome: nome, serie: s, meta: 12, repeticoes: reps, carga, fim: t, motivo: 'pausa' });
          todasNoTopo.push(reps >= 12);
        }
        cargas.push({ exercicioId: EX_ID(exId), exercicioNome: nome, ultimaCarga: carga });
        const rir = deload ? 3 : Math.max(0, Math.min(3, 3 - Math.floor((st.reps - 8) / 2) - (rnd() < 0.3 ? 1 : 0)));
        esforco.push({ exercicioId: EX_ID(exId), serie: nSeries, resposta: String(rir), desconforto: null });
        // dupla progressão (fora do deload): reps +1 por vez; ao chegar em 12 em todas, sobe a carga
        if (!deload && inc > 0) {
          if (todasNoTopo.every(Boolean)) { st.carga = Math.round((st.carga + inc) * 2) / 2; st.reps = 8; (progressaoApos[exId] ??= []).push({ semana, carga: st.carga }); }
          else if (rnd() < 0.7) st.reps = Math.min(12, st.reps + 1);
        } else if (!deload && inc === 0) st.reps = Math.min(15, st.reps + 1);
        t += 60_000;
      }
      sessoes.push({
        id, fichaId: FICHA_ID(letra), inicio, fim: t, duracaoMs: t - inicio, cargas, seriesRealizadas: series, esforco,
        _semana: semana,
      });
    }
    // Desfechos das recomendações dependem do que a simulação mostrou até aqui.
    if (semana === 6) {
      // R1: subir a carga do supino reto em 2,5 kg; aceita no fim da semana 6 e EXECUTADA nas seguintes.
      const atual = estado.a1.carga;
      recs.r1 = { ex: 'a1', ficha: 'A', de: atual, para: atual + 2.5, semana, decididoEm: INICIO_MS + (semana - 1) * SEMANA + 6 * DIA + 21 * 3600_000 };
      aplicarCarga.push({ semana: semana + 1, ex: 'a1', carga: atual + 2.5 });
    }
    if (semana === 10) recs.r2 = { ex: 'b2', ficha: 'B', de: 4, para: 5, semana, decididoEm: INICIO_MS + (semana - 1) * SEMANA + 6 * DIA + 21 * 3600_000 };
    if (semana === 15) {
      // R3: aceita, mas o usuário continua treinando com a carga antiga (treino sem a alteração).
      const atual = estado.b4.carga;
      recs.r3 = { ex: 'b4', ficha: 'B', de: atual, para: atual + 5, semana, decididoEm: INICIO_MS + (semana - 1) * SEMANA + 6 * DIA + 21 * 3600_000 };
    }
    if (semana === SEMANAS) {
      // R4: aceita agora (domingo da avaliação): ainda não houve treino depois.
      const atual = estado.c2.carga;
      recs.r4 = { ex: 'c2', ficha: 'C', de: atual, para: atual + 10, semana, decididoEm: FIM_MS - 60_000 };
    }
  }

  // Versões das fichas (a ficha como estava em cada fase).
  const exFicha = (exId) => ({ id: EX_ID(exId), nome: nomeEx(exId), series: EX[exId][1], reps: 12, carga: EX[exId][2], descanso: exId.startsWith('c') ? 90 : 60 });
  const versao = (letra, fase, desde) => ({ fichaId: FICHA_ID(letra), desde, ficha: { id: FICHA_ID(letra), nome: NOME_FICHA[letra], exercicios: FICHAS[fase][letra].map(exFicha) } });
  const desde1 = INICIO_MS - DIA;
  const desde2 = INICIO_MS + 12 * SEMANA - DIA;
  const fichasVersoes = [versao('A', 1, desde1), versao('B', 1, desde1), versao('C', 1, desde1), versao('A', 2, desde2), versao('D', 2, desde2)];
  // Cargas das fichas refletem o estado no momento em que cada versão passou a valer (aproximação suficiente).
  const ativas = ['A', 'B', 'C', 'D'].map(FICHA_ID);

  const planos = [];
  for (const letra of ['A', 'B', 'C', 'D']) {
    for (const exId of FICHAS[2][letra]) {
      planos.push({
        fichaId: FICHA_ID(letra), exercicioId: EX_ID(exId),
        plano: { objetivoPrincipal: 'hipertrofia', repsMin: 8, repsMax: 12, series: EX[exId][1], rirAlvo: 2, descansoPlanejadoS: exId.startsWith('c') ? 90 : 60 },
      });
    }
  }
  const musculosConfirmados = {};

  // Medidas mensais (primeira segunda de cada mês do período), tendência de ganho lento de massa.
  const medidas = [];
  for (let m = 0; m < 6; m++) {
    const data = INICIO_MS + m * 4 * SEMANA + 6 * 3600_000;
    medidas.push({
      id: `medida_${String(m + 1).padStart(2, '0')}`, data,
      pesoKg: Math.round((76 + m * 0.7 + (rnd() - 0.5) * 0.4) * 10) / 10,
      gorduraPct: Math.round((17 - m * 0.2 + (rnd() - 0.5) * 0.3) * 10) / 10,
      cinturaCm: Math.round((82 + m * 0.2 + (rnd() - 0.5) * 0.4) * 10) / 10,
    });
  }

  // Sugestões (o app as envia com a decisão do usuário). Evidências referenciam sessões e exercícios que existem.
  const evid = (exId, semana) => {
    const s = [...sessoes].reverse().find((x) => x._semana <= semana && x.seriesRealizadas.some((y) => y.exercicioId === EX_ID(exId)));
    return [{ sessaoId: s.id, exercicioId: EX_ID(exId), texto: `Sessão ${s.id}.` }];
  };
  const montar = (chave, base) => {
    const r = recs[chave];
    return {
      id: `aval_${String(r.semana).padStart(2, '0')}:${chave}`, avaliacaoId: `aval_${String(r.semana).padStart(2, '0')}`, avaliacaoTipo: 'semanal',
      criadoEm: INICIO_MS + (r.semana - 1) * SEMANA + 6 * DIA + 18 * 3600_000, fichaId: FICHA_ID(r.ficha), exercicioId: EX_ID(r.ex),
      confianca: 'media', evidencia: evid(r.ex, r.semana), ...base,
    };
  };
  const sugestoes = [
    montar('r1', {
      acao: 'sugerir_carga', estado: 'aceita', decididoEm: recs.r1.decididoEm, titulo: 'Subir a carga do supino reto',
      motivo: 'Todas as séries no topo da faixa de repetições.', alteracao: { cargaAtualKg: recs.r1.de, cargaSugeridaKg: recs.r1.para },
    }),
    montar('r2', {
      acao: 'ajustar_series', estado: 'ignorada', decididoEm: recs.r2.decididoEm, titulo: 'Mais uma série de remada curvada',
      motivo: 'Volume de costas abaixo do restante.', alteracao: { campo: 'series', de: recs.r2.de, para: recs.r2.para },
    }),
    montar('r3', {
      acao: 'sugerir_carga', estado: 'aceita', decididoEm: recs.r3.decididoEm, titulo: 'Subir a carga da rosca direta',
      motivo: 'Progressão parada nas últimas semanas.', alteracao: { cargaAtualKg: recs.r3.de, cargaSugeridaKg: recs.r3.para },
    }),
    montar('r4', {
      acao: 'sugerir_carga', estado: 'aceita', decididoEm: recs.r4.decididoEm, titulo: 'Subir a carga do leg press',
      motivo: 'Cargas estáveis com RIR alto.', alteracao: { cargaAtualKg: recs.r4.de, cargaSugeridaKg: recs.r4.para },
    }),
  ];

  const sessoesLimpas = sessoes.map(({ _semana, ...s }) => s);
  const ultimoTreinoMs = sessoesLimpas.reduce((m, s) => Math.max(m, s.inicio), 0);
  const perfil = { idade: 30, sexo: 'desconhecido', alturaCm: 175, objetivo: 'hipertrofia', nivel: 'intermediario', diasPorSemana: 4 };

  // Envios para PUT /historico. 1º: tudo menos sessões; depois sessões em lotes; último: sugestões + declarado.
  const lotes = [{
    versao: 1, sessoes: [], fichasVersoes, fichasAtivas: ativas, planos, musculosConfirmados, medidasAutorizadas: true,
    medidas, perfil, ultimaRevisaoDivisaoMs: desde2 + DIA,
  }];
  for (let i = 0; i < sessoesLimpas.length; i += tamanhoLote) lotes.push({ versao: 1, sessoes: sessoesLimpas.slice(i, i + tamanhoLote) });
  lotes.push({ versao: 1, sessoes: [], sugestoes, declarado: { sessoes: sessoesLimpas.length, ultimoTreinoMs } });

  return {
    seed, agoraMs: FIM_MS, inicioMs: INICIO_MS, semanas: SEMANAS, lotes,
    sessoes: sessoesLimpas, fichasVersoes, medidas, sugestoes, faltas,
    deloads: [...DELOADS], semanaRuim: SEMANA_RUIM,
    ids: { supino: EX_ID('a1'), remada: EX_ID('b2'), rosca: EX_ID('b4'), legPress: EX_ID('c2'), crucifixo: EX_ID('a3'), cruzamento: EX_ID('a3b') },
    recomendacoes: {
      resultadoObservado: sugestoes[0].id, recusada: sugestoes[1].id, treinoSemAlteracao: sugestoes[2].id, aceitaSemTreino: sugestoes[3].id,
    },
    ultimoTreinoMs,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const p = gerarPerfil({ seed: process.argv[2] ? Number(process.argv[2]) : SEED_PADRAO });
  console.log(JSON.stringify({
    seed: p.seed, sessoes: p.sessoes.length, series: p.sessoes.reduce((n, s) => n + s.seriesRealizadas.length, 0),
    faltas: p.faltas.length, lotes: p.lotes.length, medidas: p.medidas.length, sugestoes: p.sugestoes.length,
  }));
}
