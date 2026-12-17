import { lerConfig } from './config.js';
import { criarLog } from './log.js';
import { criarHermes } from './hermes.js';
import { criarApp } from './app.js';
import { criarAutenticador } from './auth.js';
import { abrirTokens } from './tokens.js';
import { prepararAmbiente, aplicarExtras, ehLoopback } from './ambiente.js';

// Carrega o .env sem dependências (Node 20.6+: --env-file também funciona).
import { existsSync } from 'node:fs';
if (existsSync('.env') && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile('.env');
}

const { env, extras } = prepararAmbiente(process.env);
const config = aplicarExtras(lerConfig(env), extras);
// SEGURANCA.md §3.3: só loopback (o Tailscale Serve é o único caminho de fora).
if (!ehLoopback(config.host) && process.env.FP_PERMITIR_HOST_EXTERNO !== '1') {
  throw new Error('HOST precisa ser loopback (127.0.0.1). Só use FP_PERMITIR_HOST_EXTERNO=1 em testes.');
}
const log = criarLog();
const hermes = criarHermes(config);
// SEGURANCA §3.1: tokens por hash em tokens.sqlite; legado (env) só com FP_TOKENS_LEGADO=1.
const tokens = abrirTokens(config.arquivoTokens);
if (tokens.ativos('app') === 0 && !(config.tokensLegado && config.tokens.size > 0)) {
  throw new Error('Nenhum token de app ativo. Crie um: sudo -u fp node src/tokens.js criar --tipo app --usuario <nome>');
}
// A-01 (SEGURANCA §8): o Hermes usa UM token mcp fixo; o agente só pode atender o dono desse token.
if (config.agente.url && !config.agente.usuario) {
  const donos = new Set([
    ...tokens.listar().filter((t) => t.tipo === 'mcp').map((t) => t.usuario),
    ...(config.tokensLegado ? [...config.tokensAgente.values()] : []),
  ]);
  if (donos.size !== 1) {
    throw new Error('AGENTE_URL definido: informe AGENTE_USUARIO (dono do token mcp configurado no Hermes); '
      + `há ${donos.size} usuário(s) com token mcp ativo.`);
  }
  config.agente.usuario = [...donos][0];
}
if ((config.modo === 'agente' || config.agente.url) && process.env.FP_HERMES_ISOLAMENTO_VALIDADO !== '1') {
  throw new Error('Hermes bloqueado: valide S-01 antes de habilitar FP_HERMES_ISOLAMENTO_VALIDADO.');
}
const autenticar = criarAutenticador({ config, store: tokens, legado: config.tokensLegado, limitar: true, log });
const servidor = criarApp({ config, hermes, log, autenticar });

const portas = await servidor.escutar({ host: config.host, porta: config.port, portaInterna: config.portaInterna });
log('iniciado', { modo: config.modo, status: portas.publica });
if (config.modo === 'mock') {
  console.warn('AVISO: HERMES_MODO=demo. Respostas SIMULADAS (simulada:true), sem IA. Não use em produção.');
}

for (const sinal of ['SIGINT', 'SIGTERM']) {
  process.on(sinal, () => {
    servidor.close(() => { try { tokens.fechar(); } catch { /* já fechado */ } process.exit(0); });
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
