// Adaptador do Hermes. ATENÇÃO: o modo "openai" assume uma API compatível com
// POST /v1/chat/completions (é o que vLLM, Ollama, OpenRouter e similares
// expõem). Se o seu Hermes tiver outro formato, só esta função muda.
import { mensagensIniciais, mensagemDeReparo } from './prompt.js';
import { validarResposta, Invalido } from './validar.js';
import { responderMock } from './mock.js';
import { estimarTokens } from './uso.js';

export class ErroProvedor extends Error {
  constructor(codigo, mensagem, uso = null) {
    super(mensagem);
    this.codigo = codigo; // provedor_indisponivel | provedor_timeout | resposta_invalida
    this.uso = uso; // tokens já gastos antes da falha, se houver
  }
}

/** Tira cercas de markdown e pega o primeiro objeto JSON do texto. */
export function extrairJson(textoBruto) {
  if (typeof textoBruto !== 'string') throw new Invalido('a IA não devolveu texto.');
  let t = textoBruto.trim();
  // Modelos com raciocínio podem deixar o bloco <think>...</think> no texto.
  t = t.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    return JSON.parse(t);
  } catch {
    const a = t.indexOf('{');
    const b = t.lastIndexOf('}');
    if (a >= 0 && b > a) {
      try {
        return JSON.parse(t.slice(a, b + 1));
      } catch { /* cai no erro abaixo */ }
    }
    throw new Invalido('a resposta da IA não é um JSON válido.');
  }
}

async function chamarChatCompletions(cfg, mensagens, restanteMs, fetchImpl) {
  const ctl = new AbortController();
  const prazo = Math.min(cfg.timeoutMs, restanteMs);
  const timer = setTimeout(() => ctl.abort(), prazo);
  try {
    const corpo = {
      model: cfg.modelo,
      messages: mensagens,
      temperature: cfg.temperatura,
      max_tokens: cfg.maxTokens,
      // Alguns provedores (NVIDIA) respondem em streaming por padrão.
      stream: false,
      ...(cfg.jsonMode ? { response_format: { type: 'json_object' } } : {}),
      // Campos específicos do provedor, ex.: {"reasoning_effort":"low"}
      ...cfg.corpoExtra,
    };
    const resp = await fetchImpl(cfg.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(cfg.chave ? { Authorization: `Bearer ${cfg.chave}` } : {}),
      },
      body: JSON.stringify(corpo),
      signal: ctl.signal,
    });
    if (!resp.ok) {
      // Não lemos nem registramos o corpo do erro.
      throw new ErroProvedor('provedor_indisponivel', `Hermes respondeu ${resp.status}.`);
    }
    const dados = await resp.json();
    const conteudo = dados?.choices?.[0]?.message?.content;
    if (typeof conteudo !== 'string') {
      throw new ErroProvedor('provedor_indisponivel', 'Resposta do Hermes sem conteúdo.');
    }
    const u = dados?.usage;
    const real = Number.isFinite(u?.prompt_tokens) && Number.isFinite(u?.completion_tokens);
    return {
      conteudo,
      uso: real
        ? { entrada: u.prompt_tokens, saida: u.completion_tokens, estimado: false }
        : {
            entrada: estimarTokens(JSON.stringify(mensagens)),
            saida: estimarTokens(conteudo),
            estimado: true,
          },
    };
  } catch (e) {
    if (e instanceof ErroProvedor) throw e;
    if (e?.name === 'AbortError') throw new ErroProvedor('provedor_timeout', 'Hermes demorou demais.');
    throw new ErroProvedor('provedor_indisponivel', 'Não consegui falar com o Hermes.');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Cria a função `avaliar(pedido, {restanteMs})` que devolve
 * { resposta, tentativas, uso } com a resposta JÁ validada.
 */
export function criarHermes(config, { fetchImpl = fetch, agora = Date.now } = {}) {
  // Simulador SÓ no modo demo (HERMES_MODO=demo, que config.js chama de "mock"). Em modo agente
  // sem provedor de /avaliar, indisponibilidade é erro claro: nunca resposta inventada.
  if (config.modo === 'agente' && !config.hermes.url) {
    return async function avaliarSemProvedor() {
      throw new ErroProvedor('provedor_indisponivel', 'Nenhum provedor configurado para /avaliar no modo agente.');
    };
  }
  if (config.modo === 'mock') {
    return async function avaliarMock(pedido) {
      const resposta = validarResposta(responderMock(pedido), pedido);
      resposta.demonstracao = true;
      resposta.simulada = true;
      return { resposta, tentativas: 0, uso: { entrada: 0, saida: 0, estimado: false } };
    };
  }

  return async function avaliar(pedido, { restanteMs = config.prazoTotalMs } = {}) {
    const inicio = agora();
    const mensagens = mensagensIniciais(pedido);
    const maxTentativas = config.hermes.reparo ? 2 : 1;
    let ultimoErro = 'resposta inválida.';
    const gasto = { entrada: 0, saida: 0, estimado: false };

    for (let tentativa = 1; tentativa <= maxTentativas; tentativa++) {
      const sobra = restanteMs - (agora() - inicio);
      // Só tenta de novo se ainda houver tempo útil.
      if (sobra < (tentativa === 1 ? 1000 : 15000)) break;

      let chamada;
      try {
        chamada = await chamarChatCompletions(config.hermes, mensagens, sobra, fetchImpl);
      } catch (e) {
        if (e instanceof ErroProvedor) e.uso = gasto.entrada || gasto.saida ? { ...gasto } : null;
        throw e;
      }
      const bruto = chamada.conteudo;
      gasto.entrada += chamada.uso.entrada;
      gasto.saida += chamada.uso.saida;
      gasto.estimado ||= chamada.uso.estimado;
      try {
        const resposta = validarResposta(extrairJson(bruto), pedido);
        resposta.demonstracao = false;
        return { resposta, tentativas: tentativa, uso: { ...gasto } };
      } catch (e) {
        if (!(e instanceof Invalido)) throw e;
        ultimoErro = e.message;
        mensagens.push({ role: 'assistant', content: bruto }, mensagemDeReparo(e.message));
      }
    }
    throw new ErroProvedor('resposta_invalida', `A IA não devolveu uma resposta válida (${ultimoErro})`, { ...gasto });
  };
}
