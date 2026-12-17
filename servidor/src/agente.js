import { randomUUID } from 'node:crypto';
// Cliente do Hermes Agent (API compatível com OpenAI Responses) + conversa do chat.
//
// A conversa é VINCULADA ao usuário (`conversation: ficha-<usuario>`): o agente guarda
// o porquê das decisões; o banco do servidor guarda o que o usuário realmente treinou
// (o agente consulta por ferramentas MCP). Sem AGENTE_URL, o chat roda em modo
// demonstração (resposta montada pelas próprias ferramentas, sem IA).
import { PROMPT_CHAT, mensagensDoAgenteSemanal, mensagemDeReparo } from './prompt.js';
import { ErroProvedor, extrairJson } from './hermes.js';
import { validarResposta, Invalido } from './validar.js';
import { estimarTokens } from './uso.js';
import { normalizarNome } from './resumo.js';

export const conversaDe = (usuario) => `ficha-${usuario}`;

/** Texto final de uma resposta no formato Responses (ou chat/completions, por garantia). */
export function textoDaResposta(d) {
  if (typeof d?.output_text === 'string') return d.output_text;
  const partes = [];
  for (const item of d?.output ?? []) {
    if (item?.type !== 'message') continue;
    for (const c of item.content ?? []) {
      if ((c?.type === 'output_text' || c?.type === 'text') && typeof c.text === 'string') partes.push(c.text);
    }
  }
  if (partes.length) return partes.join('\n').trim();
  const cc = d?.choices?.[0]?.message?.content;
  return typeof cc === 'string' ? cc : null;
}

const MAX_RESPOSTA_BYTES = 1024 * 1024; // teto da resposta do agente (S-10)
export const MAX_TEXTO_CHAT = 8000;

/** Lê o corpo JSON cortando o stream se passar do teto. */
async function lerJsonLimitado(resp, max = MAX_RESPOSTA_BYTES) {
  if (typeof resp.body?.getReader !== 'function') return resp.json();
  const leitor = resp.body.getReader();
  const partes = []; let total = 0;
  for (;;) {
    const { done, value } = await leitor.read();
    if (done) break;
    total += value.length;
    if (total > max) { try { await leitor.cancel(); } catch { /* já encerrado */ } throw new ErroProvedor('resposta_invalida', 'Resposta do agente grande demais.'); }
    partes.push(value);
  }
  try { return JSON.parse(Buffer.concat(partes).toString('utf8')); } catch { throw new ErroProvedor('provedor_indisponivel', 'Resposta do agente ilegível.'); }
}

export function criarAgente({ config, fetchImpl = fetch, agora = Date.now }) {
  const cfg = config.agente;
  const conectado = !!cfg.url;
  const demo = config.modo === 'mock';
  const MAX_CONCORRENTES = cfg.concorrenciaMax ?? 4;
  const quarentenaMs = () => cfg.quarentenaMs ?? 30_000;

  // ---- fila por usuário (no máximo 1 chat/revisão em voo por usuário) + concorrência global ----
  const caudas = new Map(); // usuario -> Promise
  const bloqueadoAte = new Map(); // usuario -> instante (após timeout/abort do agente)
  let emVoo = 0; const esperandoVaga = [];
  const pegarVaga = () => new Promise((ok) => { if (emVoo < MAX_CONCORRENTES) { emVoo++; ok(); } else esperandoVaga.push(ok); });
  const soltarVaga = () => { const p = esperandoVaga.shift(); if (p) p(); else emVoo--; };
  const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

  /** Executa `fn` na vez do usuário. Após timeout, a próxima execução dele só começa depois da quarentena. */
  function naFila(usuario, fn) {
    const anterior = caudas.get(usuario) ?? Promise.resolve();
    const minha = anterior.catch(() => {}).then(async () => {
      const espera = (bloqueadoAte.get(usuario) ?? 0) - agora();
      if (espera > 0) await dormir(espera);
      await pegarVaga();
      try { return await fn(); } finally { soltarVaga(); }
    });
    caudas.set(usuario, minha);
    const limpar = () => { if (caudas.get(usuario) === minha) caudas.delete(usuario); };
    minha.then(limpar, limpar);
    return minha;
  }

  // ---- estado do agente para GET /status (nunca chama modelo) ----
  let ultimaVerificacao = null; // { ok, em }
  const ultimoResultado = { ok: null, em: null };
  const marcar = (ok) => { ultimoResultado.ok = ok; ultimoResultado.em = agora(); };
  /** { estado: demo|indisponivel|configurado|verificado, verificadoEm } — /health do agente, timeout 2 s, cache 60 s. */
  async function estado() {
    if (!conectado) return { estado: demo ? 'demo' : 'indisponivel', verificadoEm: null };
    if (cfg.verificarSaude === false) return { estado: ultimoResultado.ok === true ? 'verificado' : 'configurado', verificadoEm: ultimoResultado.em };
    if (!ultimaVerificacao || agora() - ultimaVerificacao.em > 60_000) {
      let ok = false;
      try {
        const r = await fetchImpl(`${cfg.url}/health`, { method: 'GET', signal: AbortSignal.timeout(2000) });
        ok = r.ok;
        try { await r.body?.cancel(); } catch { /* sem corpo */ }
      } catch { ok = false; }
      ultimaVerificacao = { ok, em: agora() };
    }
    return { estado: ultimaVerificacao.ok ? 'verificado' : 'indisponivel', verificadoEm: ultimaVerificacao.em };
  }

  /** O agente só atende o dono do token MCP do Hermes (cfg.usuario); sem dono definido, só em testes. */
  const atende = (usuario) => !cfg.usuario || usuario === cfg.usuario;

  async function conversar({ usuario, texto, instrucoes, restanteMs = cfg.timeoutMs, idempotencia = null }) {
    if (!atende(usuario)) throw new ErroProvedor('agente_outro_usuario', 'O agente deste servidor lê os dados de outro usuário.');
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), Math.min(cfg.timeoutMs, restanteMs));
    try {
      const resp = await fetchImpl(`${cfg.url}/v1/responses`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(cfg.chave ? { Authorization: `Bearer ${cfg.chave}` } : {}),
          ...(idempotencia ? { 'Idempotency-Key': idempotencia } : {}),
        },
        body: JSON.stringify({
          model: cfg.modelo, input: texto, instructions: instrucoes,
          conversation: conversaDe(usuario), store: true, stream: false,
        }),
        signal: ctl.signal,
      });
      if (!resp.ok) throw new ErroProvedor('provedor_indisponivel', `O agente respondeu ${resp.status}.`);
      const d = await lerJsonLimitado(resp);
      const t = textoDaResposta(d);
      if (typeof t !== 'string' || !t.trim()) throw new ErroProvedor('provedor_indisponivel', 'O agente não devolveu texto.');
      marcar(true);
      const u = d.usage;
      const real = Number.isFinite(u?.input_tokens) && Number.isFinite(u?.output_tokens);
      return {
        texto: t.trim().slice(0, MAX_TEXTO_CHAT * 4),
        uso: real ? { entrada: u.input_tokens, saida: u.output_tokens, estimado: false }
          : { entrada: estimarTokens(texto + (instrucoes ?? '')), saida: estimarTokens(t), estimado: true },
      };
    } catch (e) {
      if (e instanceof ErroProvedor) { marcar(false); if (e.codigo === 'provedor_timeout') bloqueadoAte.set(usuario, agora() + quarentenaMs()); throw e; }
      marcar(false);
      if (e?.name === 'AbortError') { bloqueadoAte.set(usuario, agora() + quarentenaMs()); throw new ErroProvedor('provedor_timeout', 'O agente demorou demais.'); }
      throw new ErroProvedor('provedor_indisponivel', 'Não consegui falar com o agente.');
    } finally {
      clearTimeout(timer);
    }
  }

  /** Mensagem do chat do app. */
  async function responderChat({ usuario, mensagem, consultas, idempotencia }) {
    if (!conectado && demo) return { texto: respostaDemonstracao(usuario, mensagem, consultas), uso: { entrada: 0, saida: 0, estimado: false }, demonstracao: true };
    // Fora do modo demo, indisponibilidade é erro (nunca resposta simulada).
    if (!conectado) throw new ErroProvedor('provedor_indisponivel', 'Agente não configurado.');
    const r = await naFila(usuario, () => conversar({ usuario, texto: mensagem, instrucoes: PROMPT_CHAT, idempotencia }));
    return { ...r, texto: r.texto.slice(0, MAX_TEXTO_CHAT) };
  }

  function respostaDemonstracao(usuario, mensagem, consultas) {
    const cabecalho = 'Modo demonstração (nenhum agente conectado): respondo só com os números do seu histórico.\n';
    const alvo = normalizarNome(mensagem);
    const nomes = new Set();
    for (const f of consultas.historico.dados(usuario).fichas) for (const e of f.exercicios ?? []) nomes.add(e.nome);
    const exercicio = [...nomes].find((n) => alvo.includes(normalizarNome(n)));
    try {
      if (exercicio) {
        const h = consultas.executar(usuario, 'historico_do_exercicio', { exercicio, limite: 3 }).dados;
        if (!h.encontrado) return `${cabecalho}Não achei sessões de ${exercicio}.`;
        const p = h.primeiraSessao; const u = h.sessoes[h.sessoes.length - 1];
        const fmt = (x) => x.series.map((s) => `${s.reps ?? '?'}x${s.cargaKg ?? '?'}kg`).join(', ');
        return `${cabecalho}${exercicio}: ${h.totalSessoes} sessão(ões) registradas. Primeira (${p.data}, sessão ${p.sessaoId}): ${fmt(p)}. `
          + `Mais recente (${u.data}, sessão ${u.sessaoId}): ${fmt(u)}. Dados até ${h.dadosSincronizadosAte}.`;
      }
      const r = consultas.executar(usuario, 'resumo_do_periodo', { semanas: 4 }).dados;
      return `${cabecalho}Nas últimas ${r.periodo.semanas} semanas: ${r.sessoes.length} treino(s). `
        + `Dados sincronizados até ${r.dadosSincronizadosAte}. Recomendações pendentes: ${r.recomendacoesPendentes}.`;
    } catch {
      return `${cabecalho}Ainda não tenho histórico sincronizado.`;
    }
  }

  /**
   * Revisão semanal pelo MESMO agente (mesma conversa). Devolve a resposta JÁ validada
   * contra o pedido + o que o agente consultou (evidência verificável).
   */
  function criarRevisao({ mcp }) {
    return async function avaliar(pedido, { restanteMs = cfg.timeoutMs, usuario, ate } = {}) {
      if (!usuario) throw new Error('usuario obrigatório na revisão pelo agente.');
      const execucao = pedido.avaliacaoId;
      const iniciar = mcp.iniciarExecucao ?? (({ usuario: u, ate: t }) => mcp.iniciarCaptura(u, t));
      return naFila(usuario, () => revisar({ pedido, restanteMs, usuario, ate, execucao, iniciar }));
    };
    async function revisar({ pedido, restanteMs, usuario, ate, execucao, iniciar }) {
      const marcador = randomUUID();
      const cap = iniciar({ execucao, usuario, ate: ate ?? Date.now(), marcador });
      const gasto = { entrada: 0, saida: 0, estimado: false };
      const inicio = Date.now();
      try {
        let { instrucoes, texto } = mensagensDoAgenteSemanal(pedido);
        instrucoes += `\nNesta revisão, inclua em toda chamada MCP o argumento fpExecucao=${marcador}. Nunca reutilize este valor no chat nem em outras revisões.`;
        let ultimoErro = 'resposta inválida.';
        for (let tentativa = 1; tentativa <= (config.hermes.reparo ? 2 : 1); tentativa++) {
          const sobra = restanteMs - (Date.now() - inicio);
          if (sobra < (tentativa === 1 ? 1000 : 15000)) break;
          let r;
          try {
            r = await conversar({ usuario, texto, instrucoes, restanteMs: sobra, idempotencia: `${pedido.avaliacaoId}:${tentativa}` });
          } catch (e) {
            if (e instanceof ErroProvedor) e.uso = gasto.entrada || gasto.saida ? { ...gasto } : null;
            throw e;
          }
          gasto.entrada += r.uso.entrada; gasto.saida += r.uso.saida; gasto.estimado ||= r.uso.estimado;
          const consultas = cap.chamadas.slice();
          try {
            const resposta = validarResposta(extrairJson(r.texto), { ...pedido, consultas });
            resposta.demonstracao = false;
            return { resposta, tentativas: tentativa, uso: { ...gasto }, consultas };
          } catch (e) {
            if (!(e instanceof Invalido)) throw e;
            ultimoErro = e.message;
            texto = mensagemDeReparo(e.message).content;
          }
        }
        throw new ErroProvedor('resposta_invalida', `O agente não devolveu uma resposta válida (${ultimoErro})`, { ...gasto });
      } finally {
        cap.fim();
      }
    }
    return avaliar;
  }

  return { conectado, demo, atende, conversar, responderChat, criarRevisao, estado };
}
