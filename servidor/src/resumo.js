// Cálculo dos números do relatório semanal, no servidor.
//
// Port fiel de ResumoIA.montarSemanal (app Flutter, ia_nucleo.dart). O código
// calcula tudo; o Hermes só interpreta. Os testes comparam a saída deste
// arquivo com a do app, dado o mesmo histórico (paridade Dart x JS).
//
// Datas: o app usa o fuso do celular; aqui o fuso é `fusoHoras` (FUSO_HORAS).
// Internamente "local" = instante real + fuso, lido com getUTC*.

const DIA_MS = 86_400_000;
const SEMANAS_REVISAO_DIVISAO = 6;

const MUSCULOS_IA = new Set([
  'peito', 'costas', 'ombros', 'biceps', 'triceps', 'quadriceps',
  'posteriores', 'gluteos', 'panturrilhas', 'abdomen',
]);

// nome normalizado: [diretos, indiretos]
const MAPA_MUSCULOS = {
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

export function normalizarNome(s) {
  const de = 'ÁÀÂÃÄáàâãäÉÈÊËéèêëÍÌÎÏíìîïÓÒÔÕÖóòôõöÚÙÛÜúùûüÇçÑñ';
  const para = 'AAAAAaaaaaEEEEeeeeIIIIiiiiOOOOOoooooUUUUuuuuCcNn';
  let r = '';
  for (const c of String(s)) {
    const i = de.indexOf(c);
    r += i >= 0 ? para[i] : c;
  }
  return r.toUpperCase().replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const int = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : null);
const arred2 = (v) => Number(v.toFixed(2));

function fmtNum(v) {
  if (v === Math.round(v)) return String(Math.trunc(v));
  return String(v).replace('.', ',');
}

function rirComoNumero(r) {
  return { 0: 0, 1: 1, 2: 2, '3+': 3 }[r] ?? null;
}

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0); // como String.compareTo do Dart
const p2 = (n) => String(n).padStart(2, '0');

/** Ferramentas de calendário num fuso fixo. */
export function calendario(fusoHoras) {
  const off = fusoHoras * 3600_000;
  const loc = (ms) => new Date(ms + off);
  const dia = (ms) => {
    const d = loc(ms);
    return `${String(d.getUTCFullYear()).padStart(4, '0')}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`;
  };
  /** Instante real da meia-noite local da segunda-feira da semana de ms. */
  const segunda = (ms) => {
    const d = loc(ms);
    const meiaNoite = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    const diaSemana = d.getUTCDay() === 0 ? 7 : d.getUTCDay(); // 1=segunda..7=domingo
    return meiaNoite - (diaSemana - 1) * DIA_MS - off;
  };
  return { dia, segunda };
}

export function musculosDoExercicio(exId, nome, confirmados) {
  const confirmado = confirmados[exId];
  const padrao = MAPA_MUSCULOS[normalizarNome(nome)];
  if (confirmado != null && MUSCULOS_IA.has(confirmado)) {
    return {
      diretos: [confirmado],
      indiretos: padrao == null ? [] : padrao[1].filter((m) => m !== confirmado),
      origem: 'planejamento',
    };
  }
  if (padrao != null) {
    return { diretos: [...padrao[0]], indiretos: [...padrao[1]], origem: 'nome_do_exercicio' };
  }
  return 'desconhecido';
}

const PLANO_CAMPOS = [
  'objetivoPrincipal', 'objetivoSecundario', 'musculoPrincipal', 'repsMin', 'repsMax',
  'series', 'descansoPlanejadoS', 'rirAlvo', 'execucao', 'progressao',
  'incrementoMinimoKg', 'cargaSugeridaKg',
];
const planoPublico = (p) => Object.fromEntries(PLANO_CAMPOS.filter((k) => p[k] != null).map((k) => [k, p[k]]));

// ---------------------------------------------------------------------------
// Comparação série a série
// ---------------------------------------------------------------------------
const paraLinha = (s) => ({ reps: int(s.reps) ?? 'desconhecido', cargaKg: num(s.cargaKg) ?? 'desconhecido' });

function compararSeries(sessoes) {
  if (sessoes.length < 2) {
    return { status: 'insuficiente', detalhe: 'Menos de 2 sessões com séries detalhadas.' };
  }
  const a = sessoes[sessoes.length - 2];
  const b = sessoes[sessoes.length - 1];
  const sa = a.series;
  const sb = b.series;
  const n = Math.max(sa.length, sb.length);
  const linhas = [];
  let melhores = 0; let piores = 0; let iguais = 0; let semComparar = 0;

  for (let i = 0; i < n; i++) {
    const x = i < sa.length ? sa[i] : null;
    const y = i < sb.length ? sb[i] : null;
    if (x == null || y == null) {
      semComparar++;
      linhas.push({
        n: i + 1,
        antes: x == null ? 'ausente' : paraLinha(x),
        agora: y == null ? 'ausente' : paraLinha(y),
        resultado: 'serie_ausente',
      });
      continue;
    }
    const ra = int(x.reps); const rb = int(y.reps);
    const ca = num(x.cargaKg); const cb = num(y.cargaKg);
    let resultado;
    if (ra == null || rb == null || ca == null || cb == null) {
      resultado = 'desconhecido'; semComparar++;
    } else if (Math.abs(ca - cb) > 0.01) {
      resultado = cb > ca ? 'carga_maior' : 'carga_menor'; semComparar++;
    } else if (rb > ra) {
      resultado = 'mais_reps'; melhores++;
    } else if (rb < ra) {
      resultado = 'menos_reps'; piores++;
    } else {
      resultado = 'igual'; iguais++;
    }
    const linha = { n: i + 1, antes: paraLinha(x), agora: paraLinha(y) };
    if (ra != null && rb != null) linha.variacaoReps = rb - ra;
    if (ca != null && cb != null) linha.variacaoCargaKg = arred2(cb - ca);
    linha.resultado = resultado;
    linhas.push(linha);
  }

  let status;
  if (melhores + piores + iguais === 0) status = 'nao_comparavel';
  else if (melhores > 0 && piores === 0) status = 'subindo';
  else if (piores > 0 && melhores === 0) status = 'caindo';
  else if (melhores > 0 && piores > 0) status = 'misto';
  else status = 'estavel';

  return {
    status,
    sessaoAnterior: { sessaoId: a.sessaoId, data: a.data },
    sessaoAtual: { sessaoId: b.sessaoId, data: b.data },
    series: linhas,
    seriesMaisReps: melhores,
    seriesMenosReps: piores,
    seriesIguais: iguais,
    seriesNaoComparaveis: semComparar,
    rirUltimaSerieAnterior: a.rirUltimaSerie ?? 'desconhecido',
    rirUltimaSerieAtual: b.rirUltimaSerie ?? 'desconhecido',
  };
}

function tendencia(sessoes) {
  const com = sessoes.filter((s) => Array.isArray(s.series));
  if (com.length < 2) {
    return { status: 'insuficiente', detalhe: 'Menos de 2 sessões com séries detalhadas.', esforcoConhecido: false };
  }
  const a = com[com.length - 2];
  const b = com[com.length - 1];
  const sa = a.series; const sb = b.series;
  const cargaMax = (l) => l.reduce((m, s) => Math.max(m, num(s.cargaKg) ?? 0), 0);
  const total = (l) => l.reduce((n, s) => n + (int(s.reps) ?? 0), 0);
  const conhecido = rirComoNumero(a.rirUltimaSerie) != null && rirComoNumero(b.rirUltimaSerie) != null;

  if (Math.abs(cargaMax(sa) - cargaMax(sb)) > 0.01) {
    return {
      status: 'carga_mudou',
      detalhe: `Carga ${fmtNum(cargaMax(sa))} kg -> ${fmtNum(cargaMax(sb))} kg.`,
      esforcoConhecido: conhecido,
    };
  }
  if (sa.length !== sb.length) {
    return { status: 'insuficiente', detalhe: 'Número de séries diferente entre as sessões.', esforcoConhecido: conhecido };
  }
  const ta = total(sa); const tb = total(sb);
  return {
    status: tb > ta ? 'subindo' : (tb < ta ? 'caindo' : 'estavel'),
    detalhe: `Total de repetições ${ta} -> ${tb} com ${fmtNum(cargaMax(sb))} kg.`,
    esforcoConhecido: conhecido,
  };
}

// ---------------------------------------------------------------------------
// Resumo de um exercício
// ---------------------------------------------------------------------------
function resumoExercicio({ ex, plano, sessoes, esforco, dia }) {
  const exId = ex.id;
  const nomeAtual = normalizarNome(ex.nome);
  let nomeDiferente = 0; let semSeries = 0;
  const saida = [];

  for (const r of sessoes) {
    const rid = r.id;
    const todas = r.seriesRealizadas;
    const lista = [];
    let nomeOutro = false;
    if (Array.isArray(todas)) {
      for (const s of todas) {
        if (s == null || typeof s !== 'object' || s.exercicioId !== exId) continue;
        if (normalizarNome(`${s.exercicioNome}`) !== nomeAtual) { nomeOutro = true; continue; }
        lista.push({ ...s });
      }
    }
    if (nomeOutro && lista.length === 0) { nomeDiferente++; continue; }

    let ultimaCarga = null;
    if (Array.isArray(r.cargas)) {
      for (const c of r.cargas) {
        if (c && typeof c === 'object' && c.exercicioId === exId) ultimaCarga = num(c.ultimaCarga);
      }
    }

    if (lista.length === 0) {
      if (!Array.isArray(todas)) semSeries++;
      if (ultimaCarga != null || !Array.isArray(todas)) {
        saida.push({
          sessaoId: rid, data: dia(int(r.inicio) ?? 0), series: 'desconhecido',
          ultimaCargaKg: ultimaCarga ?? 'desconhecido',
          rirUltimaSerie: 'desconhecido', desconfortoUltimaSerie: 'desconhecido',
        });
      }
      continue;
    }

    lista.sort((a, b) => (int(a.serie) ?? 0) - (int(b.serie) ?? 0));
    const ultimo = int(lista[lista.length - 1].serie) ?? 0;
    const reg = esforco.get(`${rid}|${exId}|${ultimo}`);
    saida.push({
      sessaoId: rid,
      data: dia(int(r.inicio) ?? 0),
      series: lista.map((s) => ({
        n: int(s.serie), reps: int(s.repeticoes), cargaKg: num(s.carga),
        meta: int(s.meta), motivoFim: s.motivo ?? null,
      })),
      ultimaCargaKg: ultimaCarga ?? 'desconhecido',
      rirUltimaSerie: typeof reg?.resposta === 'string' ? reg.resposta : 'desconhecido',
      desconfortoUltimaSerie: typeof reg?.desconforto === 'string' ? reg.desconforto : 'nenhum_registrado',
    });
  }

  return {
    exercicioId: exId,
    nome: ex.nome,
    planejadoFicha: {
      series: ex.series ?? null, reps: ex.reps ?? null,
      cargaKg: ex.carga ?? null, descansoS: ex.descanso ?? null,
    },
    plano: plano == null ? 'desconhecido' : planoPublico(plano),
    sessoes: saida,
    sessoesComNomeDiferente: nomeDiferente,
    sessoesSemSeriesDetalhadas: semSeries,
    origemContagem: 'desconhecida',
    tendencia: tendencia(saida),
  };
}

export function versaoEm(versoes, inicioMs) {
  let achada = null;
  for (const v of versoes ?? []) if ((int(v.desde) ?? 0) <= inicioMs) achada = v;
  return achada;
}

function planejadoVsFeito(sessoes, exId, versoes, inicios, plano, dia) {
  for (const s of sessoes) {
    if (!Array.isArray(s.series)) { s.planejadoVsFeito = 'desconhecido'; continue; }
    const lista = s.series;
    const cargas = lista.map((x) => num(x.cargaKg)).filter((v) => v != null);
    const ini = inicios.get(`${s.sessaoId}`);
    const versao = ini == null ? null : versaoEm(versoes, ini);
    let exVersao = null;
    if (versao != null) {
      for (const e of versao.ficha.exercicios ?? []) if (e.id === exId) exVersao = e;
    }
    s.planejadoVsFeito = {
      fichaVigenteDesde: versao == null ? 'desconhecido' : dia(int(versao.desde) ?? 0),
      seriesPlanejadas: exVersao == null ? 'desconhecido' : (int(exVersao.series) ?? 'desconhecido'),
      repsPlanejadas: exVersao == null ? 'desconhecido' : (int(exVersao.reps) ?? 'desconhecido'),
      cargaPlanejadaKg: exVersao == null ? 'desconhecido' : (num(exVersao.carga) ?? 'desconhecido'),
      seriesFeitas: lista.length,
      repsFeitas: lista.map((x) => int(x.reps) ?? 'desconhecido'),
      cargaMaxUsadaKg: cargas.length === 0 ? 'desconhecido' : cargas.reduce((a, b) => (a > b ? a : b)),
      faixaDoPlanoAtual: plano != null && int(plano.repsMin) != null && int(plano.repsMax) != null
        ? { min: int(plano.repsMin), max: int(plano.repsMax) }
        : 'desconhecido',
    };
  }
}

// ---------------------------------------------------------------------------
// Volume, frequência, divisão, medidas
// ---------------------------------------------------------------------------
export function volumeSemanal({ resultados, agora, confirmados, semanas, cal }) {
  const inicioJanela = cal.segunda(agora) - 7 * (semanas - 1) * DIA_MS;
  const porSemana = new Map();
  let mapeadas = 0; let semMapa = 0; let total = 0;

  for (const r of resultados) {
    const ini = int(r.inicio);
    if (ini == null || !Array.isArray(r.seriesRealizadas)) continue;
    if (ini < inicioJanela) continue;
    const chave = cal.dia(cal.segunda(ini));
    for (const s of r.seriesRealizadas) {
      if (s == null || typeof s !== 'object') continue;
      total++;
      const exId = `${s.exercicioId}`;
      let diretos; let indiretos;
      const confirmado = confirmados[exId];
      const padrao = MAPA_MUSCULOS[normalizarNome(`${s.exercicioNome}`)];
      if (confirmado != null && MUSCULOS_IA.has(confirmado)) {
        diretos = [confirmado];
        indiretos = padrao == null ? [] : padrao[1].filter((m) => m !== confirmado);
      } else if (padrao != null) {
        diretos = padrao[0]; indiretos = padrao[1];
      } else { semMapa++; continue; }
      mapeadas++;
      if (!porSemana.has(chave)) porSemana.set(chave, new Map());
      const mapa = porSemana.get(chave);
      const cont = (m) => { if (!mapa.has(m)) mapa.set(m, [0, 0]); return mapa.get(m); };
      for (const m of diretos) cont(m)[0]++;
      for (const m of indiretos) cont(m)[1]++;
    }
  }

  if (total === 0 || mapeadas === 0) {
    return {
      status: 'indisponivel',
      motivo: total === 0 ? 'Sem séries detalhadas no período.' : 'Nenhum exercício com músculo conhecido.',
    };
  }
  const chaves = [...porSemana.keys()].sort();
  return {
    status: semMapa === 0 ? 'ok' : 'parcial',
    seriesSemMapeamento: semMapa,
    seriesMapeadas: mapeadas,
    semanas: chaves.map((c) => ({
      semanaInicio: c,
      musculos: Object.fromEntries([...porSemana.get(c)].map(([m, v]) => [m, { direto: v[0], indireto: v[1] }])),
    })),
  };
}

export function frequenciaMusculos({ resultados, confirmados, cal }) {
  const semanas = new Map();
  let total = 0; let mapeadas = 0;
  for (const r of resultados) {
    const ini = int(r.inicio);
    if (ini == null || !Array.isArray(r.seriesRealizadas)) continue;
    const dia = cal.dia(ini);
    const sem = cal.dia(cal.segunda(ini));
    for (const s of r.seriesRealizadas) {
      if (s == null || typeof s !== 'object') continue;
      total++;
      const mus = musculosDoExercicio(`${s.exercicioId}`, `${s.exercicioNome}`, confirmados);
      if (typeof mus !== 'object') continue;
      mapeadas++;
      for (const m of mus.diretos) {
        if (!semanas.has(sem)) semanas.set(sem, new Map());
        const mm = semanas.get(sem);
        if (!mm.has(m)) mm.set(m, new Set());
        mm.get(m).add(dia);
      }
    }
  }
  if (total === 0 || mapeadas === 0) {
    return {
      status: 'indisponivel',
      motivo: total === 0 ? 'Sem séries detalhadas no período.' : 'Nenhum exercício com músculo conhecido.',
    };
  }
  const chaves = [...semanas.keys()].sort();
  const musculos = new Set();
  for (const mm of semanas.values()) for (const m of mm.keys()) musculos.add(m);
  const media = {};
  for (const m of musculos) {
    const soma = chaves.reduce((a, c) => a + (semanas.get(c).get(m)?.size ?? 0), 0);
    media[m] = arred2(soma / 4);
  }
  return {
    status: 'ok',
    semanas: chaves.map((c) => ({
      semanaInicio: c,
      diasPorMusculo: Object.fromEntries([...semanas.get(c)].map(([m, set]) => [m, set.size])),
    })),
    mediaDiasPorSemana: media,
  };
}

function revisaoDivisao({ agora, ultimaRevisaoMs, primeiroTreinoMs, fichas }) {
  let semanasDesde = null; let devida = false; let motivo = 'em_dia';
  const limite = SEMANAS_REVISAO_DIVISAO * 7;
  const dias = (de) => Math.trunc((agora - de) / DIA_MS);
  if (ultimaRevisaoMs != null) {
    const d = dias(ultimaRevisaoMs);
    semanasDesde = Math.trunc(d / 7);
    if (d >= limite) { devida = true; motivo = 'prazo'; }
  } else if (primeiroTreinoMs != null) {
    if (dias(primeiroTreinoMs) >= limite) { devida = true; motivo = 'nunca_revisada'; }
  }
  return {
    devida, motivo,
    semanasDesdeUltima: semanasDesde ?? 'desconhecido',
    intervaloSemanas: SEMANAS_REVISAO_DIVISAO,
    divisaoAtual: fichas.map((f) => ({ ficha: f.nome, musculosDiretos: f.musculosDiretos })),
  };
}

export function tendenciaMedida(serie) {
  if (serie.length < 2) return 'desconhecido';
  const a = serie[0]; const b = serie[serie.length - 1];
  const va = num(a.valor); const vb = num(b.valor);
  const da = Date.parse(`${a.data}T00:00:00Z`); const db = Date.parse(`${b.data}T00:00:00Z`);
  if (va == null || vb == null || Number.isNaN(da) || Number.isNaN(db)) return 'desconhecido';
  const dias = Math.trunc((db - da) / DIA_MS);
  const delta = arred2(vb - va);
  return {
    primeiro: { data: a.data, valor: va },
    ultimo: { data: b.data, valor: vb },
    variacao: delta,
    dias,
    variacaoPorSemana: dias > 0 ? arred2((delta / dias) * 7) : 'desconhecido',
    medidas: serie.length,
  };
}

function perfilSeguro(p) {
  const d = (v) => v ?? 'desconhecido';
  return {
    idade: d(p?.idade), sexo: d(p?.sexo), alturaCm: d(p?.alturaCm), objetivo: d(p?.objetivo),
    nivel: d(p?.nivel), diasPorSemana: d(p?.diasPorSemana),
    pesoMetaKg: d(p?.pesoMetaKg), gorduraMetaPct: d(p?.gorduraMetaPct),
  };
}

function corpoDe(medidas, cal) {
  const ordenadas = [...medidas].sort((a, b) => (int(a.data) ?? 0) - (int(b.data) ?? 0));
  const serie = (chave) => {
    const r = [];
    for (const m of ordenadas) {
      const v = num(m[chave]);
      if (v != null) r.push({ data: cal.dia(int(m.data) ?? 0), valor: v });
    }
    return r.length > 6 ? r.slice(r.length - 6) : r;
  };
  const peso = serie('pesoKg'); const gordura = serie('gorduraPct'); const cintura = serie('cinturaCm');
  const corpo = {
    pesoKg: peso.length === 0 ? 'desconhecido' : peso,
    gorduraPct: gordura.length === 0 ? 'desconhecido' : gordura,
    cinturaCm: cintura.length === 0 ? 'desconhecido' : cintura,
  };
  corpo.tendencia = Object.fromEntries(['pesoKg', 'gorduraPct', 'cinturaCm']
    .map((k) => [k, Array.isArray(corpo[k]) ? tendenciaMedida(corpo[k]) : 'desconhecido']));
  return corpo;
}

// ---------------------------------------------------------------------------
// Pedido semanal
// ---------------------------------------------------------------------------
/**
 * @param {object} p
 * @param {string} p.avaliacaoId
 * @param {number} p.agora            instante (ms)
 * @param {number} p.fusoHoras
 * @param {object[]} p.fichas         fichas atuais, na ordem do app
 * @param {object[]} p.resultados     sessões {id,fichaId,inicio,duracaoMs,cargas,seriesRealizadas}
 * @param {object[]} p.esforco        [{resultadoId,exercicioId,serie,resposta,desconforto}]
 * @param {object}   p.planosPorFicha {fichaId:{exercicioId:plano}}
 * @param {object}   p.versoes        {fichaId:[{desde,ficha}]} em ordem
 * @param {object}   p.confirmados    {exercicioId: musculo}
 * @param {object|null} p.perfil
 * @param {object[]} p.medidas
 * @param {number|null} p.ultimaRevisaoDivisaoMs
 */
export function montarSemanal({
  avaliacaoId, agora, fusoHoras = -3, fichas, resultados, esforco: esforcoLista,
  planosPorFicha, versoes, confirmados, perfil, medidas, ultimaRevisaoDivisaoMs = null,
}) {
  const cal = calendario(fusoHoras);
  const { dia } = cal;
  const inicioJanela = cal.segunda(agora) - 21 * DIA_MS;

  const esf = new Map();
  for (const e of esforcoLista) esf.set(`${e.resultadoId}|${e.exercicioId}|${e.serie}`, e);

  const naJanela = resultados
    .filter((r) => (int(r.inicio) ?? 0) >= inicioJanela)
    .sort((a, b) => (int(a.inicio) ?? 0) - (int(b.inicio) ?? 0));

  const semanas = [];
  for (let i = 0; i < 4; i++) {
    const ini = inicioJanela + 7 * i * DIA_MS;
    const fim = ini + 7 * DIA_MS;
    const dela = naJanela.filter((r) => { const t = int(r.inicio) ?? 0; return t >= ini && t < fim; });
    const porFicha = {};
    for (const r of dela) porFicha[`${r.fichaId}`] = (porFicha[`${r.fichaId}`] ?? 0) + 1;
    semanas.push({ inicio: dia(ini), sessoes: dela.length, sessoesPorFicha: porFicha, atual: i === 3 });
  }

  const inicios = new Map(naJanela.map((r) => [`${r.id}`, int(r.inicio) ?? 0]));
  const sessoesPedido = []; const exercicios = []; const fichasResumo = [];
  const idsVistos = new Set();
  let idsRepetidos = 0; let truncado = false;

  for (const f of fichas) {
    const fid = f.id;
    const doFicha = naJanela.filter((r) => r.fichaId === fid);
    const usadas = doFicha.length > 8 ? doFicha.slice(doFicha.length - 8) : doFicha;
    for (const r of usadas) {
      sessoesPedido.push({
        id: r.id, fichaId: fid, data: dia(int(r.inicio) ?? 0),
        duracaoMin: Math.round((int(r.duracaoMs) ?? 0) / 60000),
        semanaInicio: dia(cal.segunda(int(r.inicio) ?? 0)),
      });
    }
    const diretos = new Set();
    let semMusculo = 0;
    const limiteAtual = inicioJanela + 21 * DIA_MS;
    const naSemana = doFicha.filter((r) => (int(r.inicio) ?? 0) >= limiteAtual).length;

    for (const ex of f.exercicios ?? []) {
      const exId = ex.id;
      if (idsVistos.has(exId)) { idsRepetidos++; continue; }
      idsVistos.add(exId);
      if (exercicios.length >= 60) { truncado = true; continue; }
      const resumo = resumoExercicio({ ex, plano: planosPorFicha[fid]?.[exId], sessoes: usadas, esforco: esf, dia });
      const mus = musculosDoExercicio(exId, `${ex.nome}`, confirmados);
      if (typeof mus === 'object') mus.diretos.forEach((m) => diretos.add(m)); else semMusculo++;
      const sess = resumo.sessoes;
      planejadoVsFeito(sess, exId, versoes[fid], inicios,
        resumo.plano && typeof resumo.plano === 'object' ? resumo.plano : null, dia);
      resumo.fichaId = fid;
      resumo.musculos = mus;
      resumo.comparacaoSeries = compararSeries(sess.filter((x) => Array.isArray(x.series)));
      exercicios.push(resumo);
    }

    fichasResumo.push({
      id: fid,
      nome: f.nome,
      sessoesNaSemanaAtual: naSemana,
      sessoesNas4Semanas: doFicha.length,
      versoesDaFichaNaJanela: (versoes[fid] ?? []).filter((v) => (int(v.desde) ?? 0) >= inicioJanela).length,
      musculosDiretos: [...diretos].sort(),
      exerciciosSemMusculoConhecido: semMusculo,
    });
  }

  const porNome = new Map();
  for (const e of exercicios) {
    const k = normalizarNome(`${e.nome}`);
    if (!porNome.has(k)) porNome.set(k, []);
    porNome.get(k).push(e);
  }
  const equivalentes = [];
  for (const [nome, grupo] of porNome) {
    const fichasDoGrupo = new Set(grupo.map((e) => e.fichaId));
    if (grupo.length < 2 || fichasDoGrupo.size < 2) continue;
    const juntas = [];
    for (const e of grupo) {
      for (const x of e.sessoes) if (Array.isArray(x.series)) juntas.push({ ...x, fichaId: e.fichaId });
    }
    juntas.sort((a, b) => {
      const c = cmp(`${a.data}`, `${b.data}`);
      return c !== 0 ? c : cmp(`${a.sessaoId}`, `${b.sessaoId}`);
    });
    equivalentes.push({
      nome,
      criterio: 'mesmo_nome',
      aviso: 'Mesmo nome em fichas diferentes; o app não confirma que seja o mesmo equipamento.',
      exercicios: grupo.map((e) => ({ exercicioId: e.exercicioId, fichaId: e.fichaId })),
      comparacaoSeries: compararSeries(juntas),
    });
  }

  let ultimoMs = null; let primeiroMs = null;
  for (const r of resultados) {
    const t = int(r.inicio);
    if (t == null) continue;
    if (ultimoMs == null || t > ultimoMs) ultimoMs = t;
    if (primeiroMs == null || t < primeiroMs) primeiroMs = t;
  }

  return {
    versao: 1,
    avaliacaoId,
    tipo: 'semanal',
    geradoEm: new Date(agora).toISOString(),
    ultimoTreino: ultimoMs == null ? 'desconhecido' : dia(ultimoMs),
    perfil: perfilSeguro(perfil),
    corpo: corpoDe(medidas, cal),
    periodo: {
      tipo: 'quatro_semanas_de_calendario',
      inicio: dia(inicioJanela),
      fim: dia(agora),
      sessoesNaJanela: naJanela.length,
      sessoesNaSemanaAtual: semanas[3].sessoes,
      semanas,
      truncado,
      exerciciosIgnoradosPorIdRepetido: idsRepetidos,
    },
    fichas: fichasResumo,
    sessoes: sessoesPedido,
    exercicios,
    equivalentes,
    volumeSemanalPorMusculo: volumeSemanal({ resultados, agora, confirmados, semanas: 4, cal }),
    frequenciaPorMusculo: frequenciaMusculos({ resultados: naJanela, confirmados, cal }),
    revisaoDivisao: revisaoDivisao({ agora, ultimaRevisaoMs: ultimaRevisaoDivisaoMs, primeiroTreinoMs: primeiroMs, fichas: fichasResumo }),
  };
}
