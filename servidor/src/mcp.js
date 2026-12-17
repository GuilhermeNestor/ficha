// Servidor MCP (Streamable HTTP, só respostas JSON) com as ferramentas de consulta.
//
// O Hermes Agent se liga aqui pelo `mcp_servers` do config.yaml dele. O token do
// agente (AGENTE_TOKENS) identifica de QUEM são os dados: o agente nunca escolhe o
// usuário. Só leitura. Cada chamada é registrada no log (ferramenta e duração,
// nunca o conteúdo). Durante uma revisão semanal, o servidor "captura" o que o
// agente consultou: isso vira evidência verificável e fica no relatório.
// Limite do que fica guardado como evidência numa revisão (o agente pode consultar mais; só não vira evidência).
const MAX_CAPTURAS = 12;
const MAX_BYTES_CAPTURA = 150_000;
const VERSOES = ['2025-06-18', '2025-03-26', '2024-11-05'];

// Chamadas de ferramenta por execução (revisão): acima disso a ferramenta devolve isError (SEGURANCA §3.10).
export const MAX_CHAMADAS_EXECUCAO = 20;
const MAX_LOTE = 10;

export function criarMcp({ consultas, agora = Date.now, log = () => {} }) {
  // Capturas por ID DE EXECUÇÃO (avaliacaoId), não por usuário. `ativa` aponta, por usuário, a execução
  // em curso: o agente.js serializa as chamadas ao Hermes por usuário, então toda consulta MCP que chega
  // enquanto há execução ativa pertence a ela. Sem execução ativa: servida, não capturada.
  const execucoes = new Map(); // execucao -> { usuario, ate, chamadas, bytes, total }
  const ativa = new Map(); // usuario -> execucao

  function iniciarExecucao({ execucao, usuario, ate, marcador = null }) {
    if (typeof execucao !== 'string' || !execucao) throw new Error('execucao obrigatória.');
    if (typeof usuario !== 'string' || !usuario) throw new Error('usuario obrigatório.');
    const c = { marcador, usuario, ate: ate ?? agora(), chamadas: [], bytes: 0, total: 0 };
    execucoes.set(execucao, c);
    ativa.set(usuario, execucao);
    return {
      execucao,
      chamadas: c.chamadas,
      get total() { return c.total; },
      fim: () => {
        if (execucoes.get(execucao) === c) execucoes.delete(execucao);
        if (ativa.get(usuario) === execucao) ativa.delete(usuario);
      },
    };
  }
  /** Compatibilidade (testes antigos): captura com execução sintética. */
  function iniciarCaptura(usuario, ate) {
    return iniciarExecucao({ execucao: `cap:${usuario}:${agora()}:${Math.random()}`, usuario, ate });
  }

  function chamarFerramenta(usuario, nome, args) {
    const idExec = ativa.get(usuario);
    const c = idExec ? execucoes.get(idExec) : null;
    if (args && typeof args === 'object' && Object.hasOwn(args, 'fpExecucao')) {
      if (!c?.marcador || args.fpExecucao !== c.marcador) throw new consultas.ErroFerramenta('Execução expirada.');
      args = { ...args };
      delete args.fpExecucao;
    } else if (c?.marcador) {
      throw new consultas.ErroFerramenta('Informe fpExecucao desta revisão.');
    }
    if (c && c.usuario !== usuario) throw new Error('execução de outro usuário'); // não deve acontecer
    if (c) {
      c.total++;
      if (c.total > MAX_CHAMADAS_EXECUCAO) {
        throw new consultas.ErroFerramenta('Limite de consultas desta análise atingido. Responda com o que já tem.');
      }
    }
    const r = consultas.executar(usuario, nome, args, c?.ate ?? agora());
    if (c && c.chamadas.length < MAX_CAPTURAS && c.bytes + r.texto.length <= MAX_BYTES_CAPTURA) {
      c.bytes += r.texto.length;
      c.chamadas.push({ ferramenta: nome, argumentos: args ?? {}, resultado: r.dados });
    }
    if (!c) log('ferramenta', { usuario, ferramenta: String(nome).slice(0, 40), codigo: 'fora_de_execucao' });
    return r;
  }

  const erro = (id, codigo, mensagem) => ({ jsonrpc: '2.0', id: id ?? null, error: { code: codigo, message: mensagem } });

  /** Trata UMA mensagem JSON-RPC. Devolve a resposta, ou null para notificações. */
  function tratarMensagem(usuario, m) {
    if (m === null || typeof m !== 'object' || Array.isArray(m) || m.jsonrpc !== '2.0' || typeof m.method !== 'string') {
      return erro(m?.id, -32600, 'Requisição inválida.');
    }
    const semId = m.id === undefined;
    const ok = (result) => (semId ? null : { jsonrpc: '2.0', id: m.id, result });
    switch (m.method) {
      case 'initialize': {
        const pedida = m.params?.protocolVersion;
        return ok({
          protocolVersion: VERSOES.includes(pedida) ? pedida : VERSOES[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'ficha-treino', version: '1.0.0' },
          instructions: 'Consulta somente leitura dos treinos do usuário. Dados ausentes aparecem como "desconhecido". '
            + 'Nada aqui altera ficha: mudanças só valem quando o usuário aceita no app.',
        });
      }
      case 'ping': return ok({});
      case 'tools/list': return ok({ tools: consultas.FERRAMENTAS.map(t => ({
        ...t, inputSchema: { ...t.inputSchema, properties: {
          ...t.inputSchema?.properties, fpExecucao: { type: 'string', maxLength: 36, description: 'Somente na revisão semanal: marcador da execução atual.' },
        } },
      })) });
      case 'tools/call': {
        const t0 = agora();
        const nome = m.params?.name;
        try {
          const r = chamarFerramenta(usuario, nome, m.params?.arguments ?? {});
          log('ferramenta', { usuario, ferramenta: nome, status: 200, ms: agora() - t0 });
          return ok({ content: [{ type: 'text', text: r.texto }], isError: false });
        } catch (e) {
          const seguro = e instanceof consultas.ErroFerramenta ? e.message : 'Erro interno ao consultar.';
          log('ferramenta', { usuario, ferramenta: String(nome).slice(0, 40), status: e instanceof consultas.ErroFerramenta ? 422 : 500, ms: agora() - t0 });
          // Erro de ferramenta volta como resultado (o modelo pode corrigir a chamada), não como erro do protocolo.
          return ok({ content: [{ type: 'text', text: seguro }], isError: true });
        }
      }
      default:
        return semId || m.method.startsWith('notifications/') ? null : erro(m.id, -32601, 'Método não suportado.');
    }
  }

  /** Corpo (já lido) -> { status, corpo }. */
  function tratar(usuario, corpo) {
    if (Array.isArray(corpo)) {
      if (corpo.length === 0 || corpo.length > MAX_LOTE) return { status: 400, corpo: erro(null, -32600, 'Lote inválido.') };
      const r = corpo.map((m) => tratarMensagem(usuario, m)).filter((x) => x !== null);
      return r.length ? { status: 200, corpo: r } : { status: 202, corpo: null };
    }
    const r = tratarMensagem(usuario, corpo);
    return r ? { status: 200, corpo: r } : { status: 202, corpo: null };
  }

  return { tratar, iniciarExecucao, iniciarCaptura, execucaoAtiva: (u) => ativa.get(u) ?? null };
}
