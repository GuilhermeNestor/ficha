import { createHash } from 'node:crypto';

export const sha256 = (t) => createHash('sha256').update(t).digest('hex');

const inteiro = (v, padrao) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : padrao;
};

const inteiroOuZero = (v, padrao) => {
  if (v === undefined || v === '') return padrao;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n >= 0 ? n : padrao;
};
const numeroOuZero = (v) => {
  const n = Number(v);
  return v && Number.isFinite(n) && n > 0 ? n : 0;
};

function lerJsonOpcional(texto, nome) {
  if (!texto) return {};
  try {
    const v = JSON.parse(texto);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch { /* cai no erro abaixo */ }
  throw new Error(`${nome} deve ser um objeto JSON, ex.: {"reasoning_effort":"low"}`);
}

export function lerConfig(env = process.env) {
  const tokens = new Map(); // sha256(token) -> usuario
  for (const par of (env.API_TOKENS ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const i = par.indexOf(':');
    const usuario = i > 0 ? par.slice(0, i) : `usuario${tokens.size + 1}`;
    const token = i > 0 ? par.slice(i + 1) : par;
    if (token.length < 24) {
      throw new Error(`O token de "${usuario}" tem menos de 24 caracteres.`);
    }
    tokens.set(sha256(token), usuario);
  }
  // SEGURANCA §3.1: tokens novos ficam em tokens.sqlite (src/tokens.js). API_TOKENS/AGENTE_TOKENS/AGENDA_SEGREDO
  // são LEGADO, aceitos só com FP_TOKENS_LEGADO=1 (padrão nesta versão). Com 0 e variáveis presentes: recusa.
  const legado = (env.FP_TOKENS_LEGADO ?? '1') !== '0';
  if (!legado && (env.API_TOKENS || env.AGENTE_TOKENS || env.AGENDA_SEGREDO)) {
    throw new Error('FP_TOKENS_LEGADO=0 mas API_TOKENS/AGENTE_TOKENS/AGENDA_SEGREDO ainda estão definidos: remova-os (já revogados?).');
  }

  const modo = (env.HERMES_MODO ?? 'mock').toLowerCase();
  if (!['mock', 'openai', 'agente'].includes(modo)) {
    throw new Error('HERMES_MODO deve ser "mock", "openai" ou "agente".');
  }
  if (modo === 'openai' && (!env.HERMES_URL || !env.HERMES_MODEL)) {
    throw new Error('No modo openai, defina HERMES_URL e HERMES_MODEL.');
  }

  // Tokens do AGENTE (Hermes Agent -> /mcp). Separados dos tokens do app: o agente só lê,
  // e cada token já diz de qual usuário são os dados.
  const tokensAgente = new Map();
  for (const par of (env.AGENTE_TOKENS ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const i = par.indexOf(':');
    if (i <= 0 || par.length - i - 1 < 24) throw new Error('AGENTE_TOKENS usa usuario:token, com token de 24+ caracteres.');
    tokensAgente.set(sha256(par.slice(i + 1)), par.slice(0, i));
  }
  for (const u of tokensAgente.values()) {
    if (tokens.size && ![...tokens.values()].includes(u)) throw new Error(`AGENTE_TOKENS: o usuário "${u}" não existe em API_TOKENS.`);
  }

  const cfg = {
    host: env.HOST ?? '127.0.0.1',
    port: inteiro(env.PORT, 8080),
    tokens,
    modo,
    tokensAgente,
    tokensLegado: legado,
    arquivoTokens: env.FP_ARQUIVO_TOKENS ?? './dados/tokens.sqlite',
    // ---- Hermes Agent (chat e revisão semanal pelo agente) ----
    agente: {
      url: (env.AGENTE_URL ?? '').replace(/\/+$/, ''), // ex.: http://127.0.0.1:8642
      chave: env.AGENTE_CHAVE ?? '', // API_SERVER_KEY do Hermes Agent
      modelo: env.AGENTE_MODELO ?? 'hermes-agent',
      timeoutMs: inteiro(env.AGENTE_TIMEOUT_MS, 240_000),
      limiteChatPorHora: inteiro(env.LIMITE_CHAT_POR_HORA, 30),
      // Dono do token MCP configurado no Hermes (SEGURANCA §8, A-01). O Hermes lê o MCP com UM token fixo,
      // de UM usuário: chat/revisão de qualquer outro usuário seria respondido com os dados do dono.
      // O index.js preenche a partir do tokens.sqlite quando há exatamente um usuário com token mcp ativo.
      usuario: env.AGENTE_USUARIO ?? '',
    },
    hermes: {
      url: env.HERMES_URL ?? '',
      chave: env.HERMES_API_KEY ?? '',
      modelo: env.HERMES_MODEL ?? '',
      timeoutMs: inteiro(env.HERMES_TIMEOUT_MS, 60000),
      // Só ligue se o seu provedor aceitar response_format (a NVIDIA não aceita).
      jsonMode: (env.HERMES_JSON_MODE ?? '0') === '1',
      maxTokens: inteiro(env.HERMES_MAX_TOKENS, 6000),
      temperatura: Number.isFinite(Number(env.HERMES_TEMPERATURA)) && env.HERMES_TEMPERATURA
        ? Number(env.HERMES_TEMPERATURA) : 0.2,
      corpoExtra: lerJsonOpcional(env.HERMES_CORPO_EXTRA, 'HERMES_CORPO_EXTRA'),
      reparo: (env.HERMES_REPARO ?? '1') !== '0',
    },
    // ---- Orçamento de tokens (0 = sem limite) ----
    // Contam tokens de entrada + saída reportados pelo provedor.
    limiteTokensDia: inteiroOuZero(env.LIMITE_TOKENS_DIA, 200_000), // por usuário
    limiteTokensMes: inteiroOuZero(env.LIMITE_TOKENS_MES, 2_000_000), // por usuário
    limiteTokensGlobalDia: inteiroOuZero(env.LIMITE_TOKENS_GLOBAL_DIA, 0), // todos juntos
    // Teto de gasto do mês (na moeda dos preços abaixo). Precisa dos dois preços.
    limiteGastoMes: numeroOuZero(env.LIMITE_GASTO_MES),
    precoEntradaPorMilhao: numeroOuZero(env.PRECO_ENTRADA_POR_MILHAO),
    precoSaidaPorMilhao: numeroOuZero(env.PRECO_SAIDA_POR_MILHAO),
    // Um pedido maior que isso é recusado antes de chamar o modelo.
    maxTokensPedido: inteiro(env.MAX_TOKENS_PEDIDO, 30_000),
    arquivoUso: env.ARQUIVO_USO ?? './dados/uso.json',
    fusoHoras: Number.isFinite(Number(env.FUSO_HORAS)) && env.FUSO_HORAS ? Number(env.FUSO_HORAS) : -3,
    // ---- Análise semanal automática ----
    agendaAtiva: (env.AGENDA_ATIVA ?? '1') !== '0',
    agendaDia: Math.min(6, inteiroOuZero(env.AGENDA_DIA_SEMANA, 0)), // 0 = domingo
    agendaHora: Math.min(23, inteiroOuZero(env.AGENDA_HORA, 18)),
    // Segredo do endpoint /interno/agendar (cron, EventBridge, teste na EC2). Vazio = endpoint desligado.
    agendaSegredo: env.AGENDA_SEGREDO ?? '',
    // Só para testar: permite refazer uma semana já gerada.
    permitirRefazer: (env.PERMITIR_REFAZER ?? '0') === '1',
    snapshotMaxIdadeDias: inteiro(env.SNAPSHOT_MAX_IDADE_DIAS, 14),
    arquivoSnapshots: env.ARQUIVO_SNAPSHOTS ?? './dados/snapshots.json',
    arquivoHistorico: env.ARQUIVO_HISTORICO ?? './dados/historico.sqlite',
    arquivoCaixa: env.ARQUIVO_CAIXA ?? './dados/caixa.json',
    telegramToken: env.TELEGRAM_BOT_TOKEN ?? '',
    telegramChats: new Map((env.TELEGRAM_CHATS ?? '').split(',').map((x) => x.trim()).filter(Boolean)
      .map((x) => { const i = x.indexOf(':'); return [x.slice(0, i), x.slice(i + 1)]; })),
    limitePorHora: inteiro(env.LIMITE_POR_HORA, 20),
    limitePorDia: inteiro(env.LIMITE_POR_DIA, 60),
    maxSimultaneas: inteiro(env.MAX_SIMULTANEAS, 4),
    maxCorpoBytes: 256 * 1024,
    // O app desiste em 90 s; o servidor responde antes disso.
    prazoTotalMs: 80000,
  };
  if (modo === 'agente' && !cfg.agente.url) throw new Error('No modo agente, defina AGENTE_URL.');
  if (cfg.limiteGastoMes && !(cfg.precoEntradaPorMilhao && cfg.precoSaidaPorMilhao)) {
    throw new Error('LIMITE_GASTO_MES precisa de PRECO_ENTRADA_POR_MILHAO e PRECO_SAIDA_POR_MILHAO.');
  }
  return cfg;
}
