// Validação do pedido (o que o app manda) e da resposta (o que a IA devolve).
// A validação da resposta espelha ValidacaoIA.validarResposta do app Flutter
// (ia_nucleo.dart): o app confere de novo, mas o servidor não deixa passar
// nada fora do contrato.

export const MUSCULOS = [
  'peito', 'costas', 'ombros', 'biceps', 'triceps', 'quadriceps',
  'posteriores', 'gluteos', 'panturrilhas', 'abdomen',
];
export const ACOES = [
  'manter', 'ajustar_series', 'sugerir_carga', 'ajustar_plano',
  'trocar_exercicio', 'revisar_divisao', 'observar',
];
// Números agregados que uma evidência pode citar além de sessão/exercício.
export const DADOS_EVIDENCIA = [
  'volumeSemanalPorMusculo', 'frequenciaPorMusculo', 'tendenciaMedidas',
  'revisaoDivisao', 'equivalentes',
];
export const MAX_SUGESTOES_SEMANAL = 3;
export const ACOES_APLICAVEIS = ['ajustar_series', 'sugerir_carga', 'ajustar_plano'];
export const CAMPOS_PLANO = ['repsMin', 'repsMax', 'rirAlvo', 'descansoPlanejadoS'];
export const TIPOS = ['semana', 'revisao', 'montar', 'semanal'];

export class Invalido extends Error {
  constructor(mensagem) {
    super(mensagem);
    this.name = 'Invalido';
  }
}

const ehObjeto = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function texto(v, campo, max, obrigatorio = true) {
  if (v == null && !obrigatorio) return '';
  if (typeof v !== 'string') throw new Invalido(`${campo} deve ser texto.`);
  const t = v.trim();
  if (obrigatorio && t.length === 0) throw new Invalido(`${campo} vazio.`);
  if (t.length > max) throw new Invalido(`${campo} muito longo.`);
  return t;
}

function inteiro(v, campo, min, max) {
  if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v)) {
    throw new Invalido(`${campo} deve ser inteiro.`);
  }
  if (v < min || v > max) throw new Invalido(`${campo} fora do limite (${min} a ${max}).`);
  return v;
}

function decimal(v, campo, min, max) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new Invalido(`${campo} deve ser número.`);
  }
  if (v < min || v > max) throw new Invalido(`${campo} fora do limite.`);
  return v;
}

// ---------------------------------------------------------------------------
// Pedido
// ---------------------------------------------------------------------------

// Dados que o app NUNCA deve mandar. Se aparecerem, o servidor recusa.
const CHAVES_PROIBIDAS = new Set([
  'nome', 'nascimento', 'observacoes', 'observacao', 'fotos', 'foto',
  'email', 'telefone', 'amostras', 'acelerometro', 'gravacoes',
]);

export function procurarProibida(v, caminho = '', profundidade = 0) {
  if (profundidade > 12) return null;
  if (Array.isArray(v)) {
    for (const item of v) {
      const r = procurarProibida(item, caminho, profundidade + 1);
      if (r) return r;
    }
  } else if (ehObjeto(v)) {
    for (const [k, x] of Object.entries(v)) {
      // "nome" é permitido em fichaEmAnalise e em exercícios (nome do exercício).
      const permitido = k === 'nome' && /(fichaEmAnalise|ficha|exercicios|fichas|equivalentes)$/.test(caminho);
      if (CHAVES_PROIBIDAS.has(k.toLowerCase()) && !permitido) return `${caminho}.${k}`;
      const r = procurarProibida(x, `${caminho}.${k}`.replace(/\.\d+/g, ''), profundidade + 1);
      if (r) return r;
    }
  }
  return null;
}

export function validarPedido(p) {
  if (!ehObjeto(p)) throw new Invalido('O pedido deve ser um objeto JSON.');
  if (p.versao !== 1) throw new Invalido('Versão do pedido não suportada.');
  if (typeof p.avaliacaoId !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(p.avaliacaoId)) {
    throw new Invalido('avaliacaoId inválido.');
  }
  if (!TIPOS.includes(p.tipo)) throw new Invalido('tipo inválido.');
  if (!Array.isArray(p.exercicios) || p.exercicios.length > 60) {
    throw new Invalido('exercicios inválido.');
  }
  if (!Array.isArray(p.sessoes) || p.sessoes.length > 400) {
    throw new Invalido('sessoes inválido.');
  }
  for (const e of p.exercicios) {
    if (!ehObjeto(e) || typeof e.exercicioId !== 'string' || e.exercicioId.length > 80) {
      throw new Invalido('exercício do pedido inválido.');
    }
    if (!ehObjeto(e.planejadoFicha)) throw new Invalido('planejadoFicha ausente.');
  }
  for (const s of p.sessoes) {
    if (!ehObjeto(s) || typeof s.id !== 'string') throw new Invalido('sessão do pedido inválida.');
  }
  const proibida = procurarProibida(p);
  if (proibida) throw new Invalido(`O pedido traz um campo que não pode ser enviado (${proibida}).`);
  return p;
}

// ---------------------------------------------------------------------------
// Resposta
// ---------------------------------------------------------------------------

/** Todos os "sessaoId" que aparecem em qualquer profundidade de `v`. */
export function idsDeSessaoEm(v, saida = new Set()) {
  if (Array.isArray(v)) for (const x of v) idsDeSessaoEm(x, saida);
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (k === 'sessaoId' && typeof x === 'string') saida.add(x);
      else idsDeSessaoEm(x, saida);
    }
  }
  return saida;
}

const canonNumero = (t) => String(Number(String(t).replace(',', '.')));

/** Todos os números que aparecem no pedido (para conferir evidências). */
function numerosDoPedido(pedido) {
  return new Set((JSON.stringify(pedido).match(/\d+(?:\.\d+)?/g) ?? []).map(canonNumero));
}

/**
 * No relatório semanal, todo número relevante citado numa evidência precisa
 * existir nos dados enviados (a IA não inventa cifras). Relevante = decimal
 * ou maior que 12. Espelha _conferirNumeros do app.
 */
function conferirNumeros(t, ctx) {
  if (!ctx.semanal) return;
  for (const bruto of t.match(/\d+(?:[.,]\d+)?/g) ?? []) {
    const decimalNum = /[.,]/.test(bruto);
    const v = Number(bruto.replace(',', '.'));
    if (!decimalNum && v <= 12) continue;
    if (!ctx.numeros.has(canonNumero(bruto))) {
      throw new Invalido(`a evidência cita o número ${bruto}, que não está nos dados enviados.`);
    }
  }
}

/** Chaves que significariam "a IA aplicou/mudou a ficha sozinha": nunca aceitas (a IA só sugere). */
const CHAVES_APLICACAO = ['aplicar', 'aplicado', 'aplicada', 'autoAplicar', 'aplicarAgora', 'aplicadoAutomaticamente'];

const canonNum = (v) => String(v);
/**
 * O que realmente aconteceu em cada (exercício, sessão), vindo do pedido e das consultas do agente.
 * Impede "12 repetições com 50 kg" num exercício que nem estava naquela sessão. Porte de _fatosDeSessoes (Dart).
 */
export function fatosDeSessoes(pedido) {
  const fatos = new Map(); // exId -> Map(sessaoId -> fato)
  const reg = (exId, item) => {
    if (!fatos.has(exId)) fatos.set(exId, new Map());
    const m = fatos.get(exId);
    const k = `${item.sessaoId}`;
    if (!m.has(k)) m.set(k, { data: null, cargas: new Set(), reps: new Set(), cargaMax: 0 });
    const f = m.get(k);
    if (typeof item.data === 'string') f.data = item.data;
    const carga = (x) => { if (typeof x === 'number' && Number.isFinite(x)) { f.cargas.add(canonNum(x)); if (x > f.cargaMax) f.cargaMax = x; } };
    const rep = (x) => { if (typeof x === 'number' && Number.isFinite(x)) f.reps.add(canonNum(x)); };
    for (const x of item.series) if (ehObjeto(x)) { rep(x.reps); carga(x.cargaKg); }
    carga(item.ultimaCargaKg);
    const pf = item.planejadoVsFeito;
    if (ehObjeto(pf)) {
      carga(pf.cargaMaxUsadaKg); carga(pf.cargaPlanejadaKg);
      if (Array.isArray(pf.repsFeitas)) for (const r of pf.repsFeitas) rep(r);
    }
  };
  const visitar = (x, exCtx) => {
    if (Array.isArray(x)) { for (const i of x) visitar(i, exCtx); return; }
    if (!ehObjeto(x)) return;
    const exId = typeof x.exercicioId === 'string' ? x.exercicioId : exCtx;
    if (typeof x.sessaoId === 'string' && Array.isArray(x.series) && exId != null) reg(exId, x);
    for (const i of Object.values(x)) visitar(i, exId);
  };
  visitar(pedido.exercicios, null);
  visitar(pedido.consultas, null);
  return fatos;
}

/** Números "kg", "reps" e datas ISO do texto precisam bater com A MESMA sessão e exercício. Porte de _conferirFato. */
function conferirFato(t, f, exId, sessaoId) {
  for (const m of t.matchAll(/(\d+(?:[.,]\d+)?)\s*kg\b/gi)) {
    if (!f.cargas.has(canonNumero(m[1]))) throw new Invalido(`a evidência cita ${m[1]} kg, mas essa carga não foi usada em ${exId} na sessão ${sessaoId}.`);
  }
  for (const m of t.matchAll(/(\d+)\s*(?:reps?\b|repeti)/gi)) {
    if (!f.reps.has(canonNumero(m[1]))) throw new Invalido(`a evidência cita ${m[1]} repetições, mas nenhuma série de ${exId} na sessão ${sessaoId} teve isso.`);
  }
  for (const m of t.matchAll(/\b(\d{4}-\d{2}-\d{2})\b/g)) {
    if (f.data != null && m[1] !== f.data) throw new Invalido(`a evidência cita a data ${m[1]}, mas a sessão ${sessaoId} é de ${f.data}.`);
  }
}

function sugestao(s, ids, sessoes, exercicios, ctx) {
  for (const k of CHAVES_APLICACAO) {
    if (k in s) throw new Invalido('a IA não pode aplicar alterações: só sugerir (o usuário aceita no app).');
  }
  const id = texto(s.id, 'id da sugestão', 40);
  if (ids.has(id)) throw new Invalido('id de sugestão repetido.');
  ids.add(id);

  const acao = s.acao;
  if (typeof acao !== 'string' || !ACOES.includes(acao)) throw new Invalido('ação desconhecida.');

  const confianca = s.confianca;
  if (!['alta', 'media', 'baixa'].includes(confianca)) throw new Invalido('confiança inválida.');

  if (acao === 'revisar_divisao') {
    const rev = ctx.pedido.revisaoDivisao;
    if (!ctx.semanal || !ehObjeto(rev) || rev.devida !== true) {
      throw new Invalido('revisar_divisao só vale no relatório semanal quando a revisão está devida.');
    }
  }

  const exId = s.exercicioId ?? null;
  let exPedido = null;
  if (exId != null) {
    if (typeof exId !== 'string' || !exercicios.has(exId)) {
      throw new Invalido('exercício inexistente na ficha enviada.');
    }
    exPedido = exercicios.get(exId);
  } else if (acao !== 'observar' && acao !== 'manter' && acao !== 'revisar_divisao') {
    throw new Invalido(`a ação ${acao} precisa de um exercício.`);
  }

  const evidencia = s.evidencia ?? [];
  if (!Array.isArray(evidencia) || evidencia.length > 6) throw new Invalido('evidência inválida.');
  const ev = [];
  for (const e of evidencia) {
    if (!ehObjeto(e)) throw new Invalido('evidência inválida.');
    if (e.dado != null) {
      if (typeof e.dado !== 'string' || !DADOS_EVIDENCIA.includes(e.dado)) {
        throw new Invalido('evidência cita um dado desconhecido.');
      }
      const fonte = ctx.pedido[e.dado];
      const vazio = fonte == null || fonte === 'desconhecido'
        || (ehObjeto(fonte) && fonte.status === 'indisponivel')
        || (Array.isArray(fonte) && fonte.length === 0);
      if (vazio) throw new Invalido(`evidência cita um dado que não foi enviado (${e.dado}).`);
      const t = texto(e.texto, 'texto da evidência', 300);
      conferirNumeros(t, ctx);
      ev.push({ dado: e.dado, texto: t });
      continue;
    }
    if (typeof e.sessaoId !== 'string' || !sessoes.has(e.sessaoId)) {
      throw new Invalido('evidência cita uma sessão desconhecida.');
    }
    if (typeof e.exercicioId !== 'string' || !exercicios.has(e.exercicioId)) {
      throw new Invalido('evidência cita um exercício desconhecido.');
    }
    const fato = ctx.fatos.get(e.exercicioId)?.get(e.sessaoId);
    if (!fato) throw new Invalido(`o exercício ${e.exercicioId} não aparece na sessão ${e.sessaoId}.`);
    const t = texto(e.texto, 'texto da evidência', 300);
    conferirNumeros(t, ctx);
    conferirFato(t, fato, e.exercicioId, e.sessaoId);
    ev.push({ sessaoId: e.sessaoId, exercicioId: e.exercicioId, texto: t });
  }
  if (acao !== 'observar' && ev.length === 0) {
    throw new Invalido('toda sugestão precisa de evidência do histórico.');
  }

  const saida = {
    id,
    acao,
    exercicioId: exId,
    titulo: texto(s.titulo, 'título', 120),
    motivo: texto(s.motivo, 'motivo', 500),
    evidencia: ev,
    confianca,
  };
  // A ficha do exercício vem do PEDIDO (calculada pelo app), nunca da IA.
  if (exPedido && typeof exPedido.fichaId === 'string') saida.fichaId = exPedido.fichaId;

  if (ACOES_APLICAVEIS.includes(acao)) {
    const a = s.alteracao;
    if (!ehObjeto(a)) throw new Invalido('falta a alteração proposta.');
    const planejado = exPedido.planejadoFicha;

    if (acao === 'ajustar_series') {
      const de = inteiro(a.de, 'séries atuais', 1, 50);
      const para = inteiro(a.para, 'séries propostas', 1, 50);
      if (de === para) throw new Invalido('alteração sem efeito.');
      if (Math.abs(para - de) > 2) throw new Invalido('mudança de séries grande demais.');
      if (planejado.series !== de) throw new Invalido('séries atuais não batem com a ficha.');
      saida.alteracao = { de, para };
    } else if (acao === 'sugerir_carga') {
      const de = decimal(a.cargaAtualKg, 'carga atual', 0, 500);
      const para = decimal(a.cargaSugeridaKg, 'carga sugerida', 0, 500);
      if (para === de) throw new Invalido('alteração sem efeito.');
      if (para <= 0) throw new Invalido('a carga sugerida precisa ser maior que zero.');
      // A carga atual é a da ficha (é com ela que o app confere ao aplicar).
      const cargaFicha = planejado.cargaKg;
      if (typeof cargaFicha !== 'number' || Math.abs(cargaFicha - de) > 0.01) throw new Invalido('carga atual não bate com a ficha.');
      // Limite: 25% sobre a maior carga que o histórico mostra (ou a da ficha). Sem referência não há base.
      let referencia = de;
      for (const f of ctx.fatos.get(exId)?.values() ?? []) if (f.cargaMax > referencia) referencia = f.cargaMax;
      if (referencia <= 0) throw new Invalido('sem carga de referência no histórico para sugerir uma carga.');
      if (para > referencia * 1.25) throw new Invalido('aumento de carga acima do limite de segurança.');
      saida.alteracao = { cargaAtualKg: de, cargaSugeridaKg: para };
    } else {
      const campo = a.campo;
      if (typeof campo !== 'string' || !CAMPOS_PLANO.includes(campo)) {
        throw new Invalido('campo do planejamento inválido.');
      }
      const max = campo === 'descansoPlanejadoS' ? 600 : campo === 'rirAlvo' ? 4 : 50;
      const min = campo === 'descansoPlanejadoS' ? 15 : campo === 'rirAlvo' ? 0 : 1;
      const de = a.de == null ? null : inteiro(a.de, 'valor atual', min, max);
      const para = inteiro(a.para, 'valor proposto', min, max);
      if (de === para) throw new Invalido('alteração sem efeito.');
      saida.alteracao = { campo, de, para };
    }
  } else if (s.alteracao != null) {
    throw new Invalido(`a ação ${acao} não aceita alteração.`);
  }

  return saida;
}

function rascunho(bruto) {
  if (!ehObjeto(bruto)) throw new Invalido('falta o rascunho da ficha.');
  const fichas = bruto.fichas;
  if (!Array.isArray(fichas) || fichas.length < 1 || fichas.length > 7) {
    throw new Invalido('o rascunho precisa de 1 a 7 fichas.');
  }
  return {
    fichas: fichas.map((f) => {
      if (!ehObjeto(f)) throw new Invalido('ficha inválida.');
      const exs = f.exercicios;
      if (!Array.isArray(exs) || exs.length < 1 || exs.length > 12) {
        throw new Invalido('cada ficha precisa de 1 a 12 exercícios.');
      }
      return {
        nome: texto(f.nome, 'nome da ficha', 100),
        exercicios: exs.map((e) => {
          if (!ehObjeto(e)) throw new Invalido('exercício inválido.');
          const min = inteiro(e.repsMin, 'reps mínimas', 1, 50);
          const max = inteiro(e.repsMax, 'reps máximas', 1, 50);
          if (max < min) throw new Invalido('faixa de reps invertida.');
          const musculo = e.musculoPrincipal ?? null;
          if (musculo != null && (typeof musculo !== 'string' || !MUSCULOS.includes(musculo))) {
            throw new Invalido('músculo desconhecido.');
          }
          const sec = e.objetivoSecundario ?? null;
          if (sec != null && sec !== 'forca') throw new Invalido('objetivo secundário inválido.');
          return {
            nome: texto(e.nome, 'nome do exercício', 100),
            series: inteiro(e.series, 'séries', 1, 10),
            repsMin: min,
            repsMax: max,
            descansoS: inteiro(e.descansoS, 'descanso', 15, 600),
            rirAlvo: inteiro(e.rirAlvo, 'RIR alvo', 0, 4),
            execucao: texto(e.execucao, 'execução', 200),
            progressao: texto(e.progressao, 'progressão', 200),
            musculoPrincipal: musculo,
            objetivoSecundario: sec,
            porque: texto(e.porque, 'por que o exercício', 400),
          };
        }),
      };
    }),
  };
}

/** Valida a resposta bruta da IA contra o pedido e devolve uma cópia limpa. */
export function validarResposta(bruta, pedido) {
  if (!ehObjeto(bruta)) throw new Invalido('formato inesperado.');
  const r = bruta;

  for (const k of CHAVES_APLICACAO) if (k in r) throw new Invalido('a IA não pode aplicar alterações: só sugerir (o usuário aceita no app).');
  if (r.versao !== 1) throw new Invalido('versão não suportada.');
  if (r.avaliacaoId !== pedido.avaliacaoId) throw new Invalido('avaliação diferente da pedida.');
  const tipo = pedido.tipo;
  if (r.tipo !== tipo) throw new Invalido('tipo diferente do pedido.');

  const sessoes = new Set((pedido.sessoes ?? []).map((s) => s.id));
  // Sessões que o agente consultou pelas ferramentas (histórico do exercício etc.)
  // também são evidência real: vieram do banco do usuário e ficam no pedido arquivado.
  for (const id of idsDeSessaoEm(pedido.consultas)) sessoes.add(id);
  const exercicios = new Map((pedido.exercicios ?? []).map((e) => [e.exercicioId, e]));

  const saida = {
    versao: 1,
    avaliacaoId: r.avaliacaoId,
    tipo,
    demonstracao: r.demonstracao === true,
    resumo: texto(r.resumo, 'resumo', 800),
  };

  const recomendacao = r.recomendacao;
  if (recomendacao != null) {
    if (!['ajustar', 'manter', 'observar'].includes(recomendacao)) {
      throw new Invalido('recomendação inválida.');
    }
    saida.recomendacao = recomendacao;
  }

  const semanal = tipo === 'semanal';
  const sug = r.sugestoes ?? [];
  if (!Array.isArray(sug) || sug.length > (semanal ? MAX_SUGESTOES_SEMANAL : 12)) {
    throw new Invalido(semanal
      ? `o relatório semanal aceita no máximo ${MAX_SUGESTOES_SEMANAL} ações.`
      : 'lista de sugestões inválida.');
  }
  const ctx = { pedido, semanal, numeros: semanal ? numerosDoPedido(pedido) : new Set(), fatos: fatosDeSessoes(pedido) };
  const ids = new Set();
  const limpas = sug.map((item) => {
    if (!ehObjeto(item)) throw new Invalido('sugestão inválida.');
    return sugestao(item, ids, sessoes, exercicios, ctx);
  });
  saida.sugestoes = limpas;

  if (semanal) {
    const rev = pedido.revisaoDivisao;
    const devida = ehObjeto(rev) && rev.devida === true;
    if (devida && !limpas.some((x) => x.acao === 'revisar_divisao')) {
      throw new Invalido('a revisão da divisão do treino está devida e faltou a ação revisar_divisao.');
    }
  }

  const perguntas = r.perguntas ?? [];
  if (!Array.isArray(perguntas) || perguntas.length > 5) throw new Invalido('perguntas inválidas.');
  saida.perguntas = perguntas.map((p) => texto(p, 'pergunta', 200));

  const exp = r.explicacao;
  if (exp != null) {
    if (!ehObjeto(exp)) throw new Invalido('explicação inválida.');
    saida.explicacao = {};
    for (const k of ['volumeEDescanso', 'faixaReps', 'encerrarSerie', 'progressao', 'forca']) {
      if (exp[k] != null) saida.explicacao[k] = texto(exp[k], `explicação ${k}`, 900);
    }
  }

  if (tipo === 'montar') {
    saida.rascunho = rascunho(r.rascunho);
  } else if (r.rascunho != null) {
    throw new Invalido('rascunho só é aceito ao montar uma ficha.');
  }

  if (tipo !== 'montar' && limpas.length === 0 && saida.perguntas.length === 0 && recomendacao !== 'manter') {
    throw new Invalido('sem sugestão, pergunta ou recomendação.');
  }

  return saida;
}
