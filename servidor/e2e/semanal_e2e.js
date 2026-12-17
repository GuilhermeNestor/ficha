// Ponta a ponta LOCAL: servidor real (processo separado) + "modelo" falso por HTTP
// (compatível com /v1/chat/completions). NÃO usa o Hermes/Nemotron de verdade.
// Uso: node e2e/semanal_e2e.js [arquivo-de-saida-da-caixa.json]
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
const porta = 20000 + Math.floor(Math.random() * 20000);
const proc = spawn(process.execPath, ['src/index.js'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: {
    PATH: process.env.PATH, HOST: '127.0.0.1', PORT: String(porta),
    API_TOKENS: `teste:${TOKEN}`, HERMES_MODO: 'openai',
    HERMES_URL: `http://127.0.0.1:${modelo.address().port}/v1/chat/completions`, HERMES_MODEL: 'falso',
    AGENDA_SEGREDO: SEGREDO, AGENDA_ATIVA: '0',
    ARQUIVO_USO: join(dir, 'uso.json'), ARQUIVO_SNAPSHOTS: join(dir, 's.json'), ARQUIVO_HISTORICO: join(dir, 'h.sqlite'), ARQUIVO_CAIXA: join(dir, 'c.json'),
  },
  stdio: ['ignore', 'ignore', 'inherit'],
});
const base = `http://127.0.0.1:${porta}`;
for (let i = 0; i < 50; i++) {
  try { if ((await fetch(`${base}/saude`)).ok) break; } catch { /* aguardando */ }
  await new Promise((r) => setTimeout(r, 100));
}

const H = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
const interno = (corpo) => fetch(`${base}/interno/agendar?esperar=1`, {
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
  proc.kill('SIGTERM');
  modelo.close();
  rmSync(dir, { recursive: true, force: true });
}
