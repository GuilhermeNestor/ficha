// Ponta a ponta LOCAL: servidor real (processo separado) + "modelo" falso por HTTP
// (compatível com /v1/chat/completions). NÃO usa o Hermes/Nemotron de verdade.
// Uso: node e2e/semanal_e2e.js [arquivo-de-saida-da-caixa.json]
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as criarSrv } from 'node:net';
import assert from 'node:assert/strict';
import { responderMock } from '../src/mock.js';
import { historicoExemplo } from '../deploy/historico-exemplo.js';

const saida = process.argv[2];
const fx = (n) => JSON.parse(readFileSync(new URL(`../test/fixtures/${n}`, import.meta.url), 'utf8'));
const TOKEN = 'token-de-teste-com-mais-de-24-caracteres';
const SEGREDO = 'segredo-interno-de-teste-1234';

let chamadasModelo = 0;
const modelo = createServer((req, res) => {
  let corpo = '';
  req.on('data', (c) => { corpo += c; });
  req.on('end', () => {
    chamadasModelo++;
    const msgs = JSON.parse(corpo).messages;
    const pedido = JSON.parse(msgs.at(-1).content.split('\n').slice(1).join('\n'));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(responderMock(pedido)) } }],
      usage: { prompt_tokens: 3000, completion_tokens: 400 },
    }));
  });
});
await new Promise((r) => modelo.listen(0, '127.0.0.1', r));

const dir = mkdtempSync(join(tmpdir(), 'e2e-'));
// Portas livres pedidas ao sistema (sem sorteio que possa colidir).
const portaLivre = () => new Promise((ok, falha) => {
  const t = criarSrv(); t.once('error', falha);
  t.listen(0, '127.0.0.1', () => { const p = t.address().port; t.close(() => ok(p)); });
});
const porta = await portaLivre();
const portaInterna = await portaLivre();
// fileURLToPath: new URL(...).pathname devolve "/C:/..." no Windows e quebra o spawn.
const raiz = fileURLToPath(new URL('..', import.meta.url));
const proc = spawn(process.execPath, ['src/index.js'], {
  cwd: raiz,
  env: {
    // SystemRoot/TEMP: o Node no Windows precisa deles (crypto, rede); no Linux são ignorados.
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
    HOST: '127.0.0.1', PORT: String(porta), PORT_INTERNA: String(portaInterna),
    API_TOKENS: `teste:${TOKEN}`, HERMES_MODO: 'openai',
    HERMES_URL: `http://127.0.0.1:${modelo.address().port}/v1/chat/completions`, HERMES_MODEL: 'falso',
    AGENDA_SEGREDO: SEGREDO, AGENDA_ATIVA: '0',
    ARQUIVO_USO: join(dir, 'uso.json'), ARQUIVO_SNAPSHOTS: join(dir, 's.json'), ARQUIVO_HISTORICO: join(dir, 'h.sqlite'), ARQUIVO_CAIXA: join(dir, 'c.json'), FP_ARQUIVO_TOKENS: join(dir, 'tokens.sqlite'),
  },
  stdio: ['ignore', 'ignore', 'inherit'],
});
const base = `http://127.0.0.1:${porta}`; // socket pública (rotas do app)
const baseInterna = `http://127.0.0.1:${portaInterna}`; // /saude e /interno/*
for (let i = 0; i < 50; i++) {
  try { if ((await fetch(`${baseInterna}/saude`)).ok) break; } catch { /* aguardando */ }
  await new Promise((r) => setTimeout(r, 100));
}

const H = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
const interno = (corpo) => fetch(`${baseInterna}/interno/agendar?esperar=1`, {
  method: 'POST', headers: { 'X-Agenda-Segredo': SEGREDO, 'Content-Type': 'application/json' }, body: JSON.stringify(corpo),
}).then((r) => r.json());

try {
  for (const lote of historicoExemplo(Date.parse('2026-01-04T21:00:00Z'))) {
    const put = await fetch(`${base}/historico`, { method: 'PUT', headers: H, body: JSON.stringify(lote) });
    assert.equal(put.status, 200);
  }
  const semana = '2026-01-04'; // semana de teste (a atual fica 'pulada' no primeiro envio)
  const a = await interno({ usuario: 'teste', semana });
  const b = await interno({ usuario: 'teste', semana });
  const c = await interno({ usuario: 'teste', semana });
  assert.equal(a.resultado.teste.estado, 'pronto');
  assert.equal(a.resultado.teste.chamouModelo, true);
  assert.equal(b.resultado.teste.chamouModelo, false);
  assert.equal(c.resultado.teste.chamouModelo, false);
  assert.equal(chamadasModelo, 1, 'agendar 3 vezes = 1 chamada ao modelo');
  const caixa = await fetch(`${base}/caixa`, { headers: H }).then((r) => r.json());
  assert.equal(caixa.itens.length, 1);
  const uso = await fetch(`${base}/uso`, { headers: H }).then((r) => r.json());
  assert.equal(uso.hoje.tokens, 3400);
  assert.equal(uso.hoje.chamadas, 1);
  if (saida) writeFileSync(saida, JSON.stringify(caixa.itens[0]));
  console.log('e2e ok: 1 chamada ao modelo (falso), 1 item na caixa, 3400 tokens contados');
} finally {
  const saiu = new Promise((r) => proc.once('exit', r));
  proc.kill(); // SIGTERM no Linux; no Windows encerra o processo
  await Promise.race([saiu, new Promise((r) => setTimeout(r, 5000))]); // o SQLite precisa soltar o arquivo antes da limpeza
  modelo.close();
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* temporário do sistema */ }
}
