import { lerConfig } from './config.js';
import { criarLog } from './log.js';
import { criarHermes } from './hermes.js';
import { criarApp } from './app.js';

// Carrega o .env sem dependências (Node 20.6+: --env-file também funciona).
import { existsSync } from 'node:fs';
if (existsSync('.env') && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile('.env');
}

const config = lerConfig();
const log = criarLog();
const hermes = criarHermes(config);
const servidor = criarApp({ config, hermes, log });

servidor.listen(config.port, config.host, () => {
  log('iniciado', { modo: config.modo, status: config.port });
  if (config.modo === 'mock') {
    console.warn('AVISO: HERMES_MODO=mock. Respostas de demonstração, sem IA.');
  }
});

for (const sinal of ['SIGINT', 'SIGTERM']) {
  process.on(sinal, () => {
    servidor.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
