// NÃO é teste do relógio: é o app-side REAL (app-side/index.js) como cliente de linha de comando, usado por
// app-celular/test/ponte_relogio_real_test.dart para falar com a ponte.dart REAL por HTTP em loopback.
// Uso: node --no-warnings --import ./test/registrar.mjs test/cliente_ponte.mjs
// stdin (1 JSON/linha): {"cmd":"porta","porta":N} | {"cmd":"chamar","method":"...","params":{...}} | {"cmd":"sair"}
import { createInterface } from 'node:readline';

let porta = 0;
const guardado = new Map();
globalThis.settings = { settingsStorage: {
  getItem: (k) => guardado.get(k), setItem: (k, v) => guardado.set(k, v), removeItem: (k) => guardado.delete(k) } };
// O fetch do app-side do Zepp vira um fetch real em loopback (a porta do teste no lugar da 8765).
const fetchReal = globalThis.fetch;
globalThis.fetch = async (o) => {
  const r = await fetchReal(o.url.replace(':8765', `:${porta}`), { method: o.method, headers: o.headers, body: o.body });
  return { body: await r.text() };
};
let lado;
globalThis.AppSideService = (s) => { lado = s; };
await import('../app-side/index.js');

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
out({ evento: 'pronto' });
for await (const linha of createInterface({ input: process.stdin })) {
  const c = JSON.parse(linha);
  if (c.cmd === 'sair') break;
  if (c.cmd === 'porta') { porta = c.porta; out({ evento: 'porta' }); continue; }
  const dados = await new Promise((res) => lado.onRequest({ method: c.method, params: c.params }, (_, d) => res(d)));
  out({ evento: 'resposta', dados, token: guardado.get('fp_ponte_token') ?? null });
}
process.exit(0);
