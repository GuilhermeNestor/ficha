// Leitura de variáveis de ambiente que complementam config.js (que é da Fase 4 e não muda aqui).
//
// - HERMES_MODO é obrigatório: "agente" | "openai" | "demo". "demo" é o ÚNICO jeito de ligar
//   o simulador (mock.js) e as respostas saem marcadas simulada:true. "mock" (legado) = "demo".
// - FUSO_IANA (ex.: America/Sao_Paulo) vale para o agendamento semanal. Sem FUSO_IANA e sem
//   FUSO_HORAS, o padrão é America/Sao_Paulo. Só FUSO_HORAS definido: mantém o fuso fixo antigo.
import { fusoValido } from './fuso.js';

/** Devolve { env, extras } para `lerConfig(env)` e para `aplicarExtras(config, extras)`. */
export function prepararAmbiente(envOriginal) {
  const env = { ...envOriginal };
  const modo = (env.HERMES_MODO ?? '').toLowerCase();
  if (!modo) throw new Error('Defina HERMES_MODO: "agente", "openai" ou "demo" (simulador, só para testes).');
  if (modo === 'demo' || modo === 'mock') env.HERMES_MODO = 'mock';

  let fusoIana = (env.FUSO_IANA ?? '').trim();
  if (!fusoIana && !env.FUSO_HORAS) fusoIana = 'America/Sao_Paulo';
  if (fusoIana && !fusoValido(fusoIana)) throw new Error('FUSO_IANA inválido (use um nome IANA, ex.: America/Sao_Paulo).');
  const portaInterna = Number.parseInt(env.PORT_INTERNA ?? '', 10);
  return {
    env,
    extras: {
      fusoIana: fusoIana || null,
      portaInterna: Number.isInteger(portaInterna) && portaInterna > 0 ? portaInterna : 8081,
    },
  };
}

export function aplicarExtras(config, extras) {
  config.fusoIana = extras.fusoIana;
  config.portaInterna = extras.portaInterna;
  return config;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
export const ehLoopback = (host) => LOOPBACK.has(host);
