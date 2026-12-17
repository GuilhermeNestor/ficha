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

export function criarAgente({ config, fetchImpl = fetch }) {
  const cfg = config.agente;
  const conectado = !!cfg.url;

  async function conversar({ usuario, texto, instrucoes, restanteMs = cfg.timeoutMs, idempotencia = null }) {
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
      const d = await resp.json();
      const t = textoDaResposta(d);
      if (typeof t !== 'string' || !t.trim()) throw new ErroProvedor('provedor_indisponivel', 'O agente não devolveu texto.');
      const u = d.usage;
      const real = Number.isFinite(u?.input_tokens) && Number.isFinite(u?.output_tokens);
      return {
        texto: t.trim(),
        uso: real ? { entrada: u.input_tokens, saida: u.output_tokens, estimado: false }
          : { entrada: estimarTokens(texto + (instrucoes ?? '')), saida: estimarTokens(t), estimado: true },
      };
    } catch (e) {
      if (e instanceof ErroProvedor) throw e;
      if (e?.name === 'AbortError') throw new ErroProvedor('provedor_timeout', 'O agente demorou demais.');
      throw new ErroProvedor('provedor_indisponivel', 'Não consegui falar com o agente.');
    } finally {
      clearTimeout(timer);
    }
  }

  /** Mensagem do chat do app. */
  async function responderChat({ usuario, mensagem, consultas, idempotencia }) {
    if (conectado) return conversar({ usuario, texto: mensagem, instrucoes: PROMPT_CHAT, idempotencia });
    return { texto: respostaDemonstracao(usuario, mensagem, consultas), uso: { entrada: 0, saida: 0, estimado: false }, demonstracao: true };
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
      const cap = mcp.iniciarCaptura(usuario, ate ?? Date.now());
      const gasto = { entrada: 0, saida: 0, estimado: false };
      const inicio = Date.now();
      try {
        let { instrucoes, texto } = mensagensDoAgenteSemanal(pedido);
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
    };
  }

  return { conectado, conversar, responderChat, criarRevisao };
}
