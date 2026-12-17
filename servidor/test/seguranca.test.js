// Testes defensivos (SEGURANCA.md §5, itens 1–9). Locais, sem rede externa e sem provedor real.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lerConfig } from '../src/config.js';
import { criarLog } from '../src/log.js';
import { criarHermes } from '../src/hermes.js';
import { criarApp } from '../src/app.js';
import { aplicarExtras } from '../src/ambiente.js';
import { criarMcp, MAX_CHAMADAS_EXECUCAO } from '../src/mcp.js';
import { criarAutenticador, FALHAS_POR_CHAVE } from '../src/auth.js';
import { abrirTokens, analisarToken, gerarToken, hashToken, RE_TOKEN, cli } from '../src/tokens.js';

const LEGADO = 'token-legado-com-mais-de-24-caracteres';
const todasAsLinhas = []; // todo log produzido neste arquivo (verificado no último teste)

function configDe(env = {}) {
  const c = lerConfig({
    ARQUIVO_USO: '', ARQUIVO_SNAPSHOTS: '', ARQUIVO_CAIXA: '', ARQUIVO_HISTORICO: '', AGENDA_ATIVA: '0',
    HERMES_MODO: 'mock', ...env,
  });
  return aplicarExtras(c, { fusoIana: null, portaInterna: 0 });
}

async function subir({ env = {}, legado = true, limitar = true, store } = {}) {
  const config = configDe(env);
  const tokens = store ?? abrirTokens(':memory:');
  const log = criarLog((l) => todasAsLinhas.push(l));
  const autenticar = criarAutenticador({ config, store: tokens, legado, limitar, log });
  const app = criarApp({ config, hermes: criarHermes(config), log, autenticar, notificar: async () => true });
  const portas = await app.escutar();
  const base = `http://127.0.0.1:${portas.publica}`;
  const interna = `http://127.0.0.1:${portas.interna}`;
  const pedir = (b, caminho, { metodo = 'GET', token, headers = {}, corpo } = {}) => fetch(`${b}${caminho}`, {
    method: metodo,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(corpo !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    ...(corpo !== undefined ? { body: JSON.stringify(corpo) } : {}),
  });
  return {
    app, tokens, base, interna, pedir, portas,
    fechar: () => new Promise((r) => { app.close(r); app.closeAllConnections(); }),
  };
}

function cru(porta, texto) {
  return new Promise((resolve, reject) => {
    const s = net.connect(porta, '127.0.0.1', () => s.write(texto));
    let r = '';
    s.on('data', (d) => { r += d; });
    s.on('end', () => resolve(r));
    s.on('close', () => resolve(r));
    s.on('error', reject);
  });
}

// ---------------------------------------------------------------- 1. tokens
test('token: formato fp<tipo>_<id>_<43>, 256 bits, hash com domínio, nunca guardado em claro', () => {
  const vistos = new Set();
  for (const tipo of ['app', 'mcp', 'agd']) {
    for (let i = 0; i < 50; i++) {
      const { id, token } = gerarToken(tipo);
      assert.match(token, RE_TOKEN);
      assert.deepEqual(analisarToken(token), { tipo, id });
      assert.equal(Buffer.from(token.split('_').slice(2).join('_'), 'base64url').length, 32);
      assert.ok(!vistos.has(token)); vistos.add(token);
    }
  }
  assert.equal(analisarToken('fpapp_123_abc'), null);
  assert.equal(hashToken('x').length, 64);
  const st = abrirTokens(':memory:');
  const { id, token } = st.criar({ tipo: 'app', usuario: 'ana', rotulo: 'pixel' });
  const linha = st.porId(id);
  assert.equal(linha.hash, hashToken(token));
  assert.ok(!JSON.stringify(st.listar({ todos: true })).includes(token));
  assert.ok(!JSON.stringify(st.listar({ todos: true })).includes(linha.hash));
  assert.throws(() => st.criar({ tipo: 'app', usuario: 'Ana Maria' }), /usuario/);
  assert.throws(() => st.criar({ tipo: 'agd', usuario: 'ana' }), /agd/);
  st.criar({ tipo: 'mcp', usuario: 'ana' });
  assert.throws(() => st.criar({ tipo: 'mcp', usuario: 'ana' }), /substituir/);
  st.criar({ tipo: 'mcp', usuario: 'ana', substituir: true });
  assert.equal(st.listar().filter((l) => l.tipo === 'mcp').length, 1);
  st.fechar();
});

test('CLI: criar imprime o token uma vez; listar nunca mostra segredo; revogar idempotente; importar-env', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fp-tok-'));
  try {
    const env = { FP_ARQUIVO_TOKENS: join(dir, 't.sqlite') };
    const run = (args, extraEnv = {}) => { let out = ''; let err = ''; const c = cli(args, { env: { ...env, ...extraEnv }, saida: (t) => { out += t; }, erro: (t) => { err += t; } }); return { c, out, err }; };
    const r1 = run(['criar', '--tipo', 'app', '--usuario', 'ana', '--rotulo', 'pixel-7']);
    assert.equal(r1.c, 0);
    const token = r1.out.trim();
    assert.match(token, RE_TOKEN);
    assert.ok(!r1.err.includes(token));
    const l = run(['listar', '--todos']);
    assert.ok(l.out.includes('pixel-7'));
    assert.ok(!l.out.includes(token.split('_').slice(2).join('_')));
    assert.ok(!l.out.includes(hashToken(token)));
    const id = analisarToken(token).id;
    assert.equal(run(['revogar', id]).c, 0);
    assert.equal(run(['revogar', id]).c, 0);
    assert.equal(run(['revogar', 'ffffffffffff']).c, 2);
    assert.equal(run(['revogar', "x' OR 1=1"]).c, 1);
    assert.equal(run(['nada']).c, 64);
    const imp = run(['importar-env'], { API_TOKENS: `ana:${LEGADO}`, AGENTE_TOKENS: `ana:${LEGADO}x`, AGENDA_SEGREDO: `${LEGADO}y` });
    assert.equal(imp.c, 0); assert.match(imp.out, /importados 3/);
    assert.match(run(['importar-env'], { API_TOKENS: `ana:${LEGADO}` }).out, /importados 0/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- 2. autenticação e 3. rotas
test('401 idêntico para formato inválido, id inexistente, hash errado, revogado e tipo errado; revogação imediata', async () => {
  const s = await subir();
  try {
    const app = s.tokens.criar({ tipo: 'app', usuario: 'ana' });
    const mcp = s.tokens.criar({ tipo: 'mcp', usuario: 'ana' });
    assert.equal((await s.pedir(s.base, '/status', { token: app.token })).status, 200);
    const [pre, id] = app.token.split('_');
    const segredo = app.token.split('_').slice(2).join('_');
    const casos = [
      undefined, 'abc', `${pre}_${id}_${'A'.repeat(43)}`, `fpapp_ffffffffffff_${'A'.repeat(43)}`,
      `fpmcp_${id}_${segredo}`, mcp.token, `${app.token}x`, `Basic ${segredo}`,
    ];
    const corpos = new Set();
    for (const t of casos) {
      const r = await s.pedir(s.base, '/status', { token: t, headers: { 'X-Forwarded-For': `10.0.0.${casos.indexOf(t) + 1}` } });
      assert.equal(r.status, 401, String(t));
      assert.equal(r.headers.get('www-authenticate'), 'Bearer');
      corpos.add(await r.text());
    }
    assert.equal(corpos.size, 1);
    s.tokens.revogar(app.id);
    assert.equal((await s.pedir(s.base, '/status', { token: app.token })).status, 401);
    assert.ok(s.tokens.porId(app.id).revogado > 0);
  } finally { await s.fechar(); }
});

test('rotas por socket e por tipo: /mcp e /interno não existem na pública; credencial cruzada = 401', async () => {
  const s = await subir();
  try {
    const app = s.tokens.criar({ tipo: 'app', usuario: 'ana' }).token;
    const mcp = s.tokens.criar({ tipo: 'mcp', usuario: 'ana' }).token;
    const agd = s.tokens.criar({ tipo: 'agd' }).token;
    const rpc = { jsonrpc: '2.0', id: 1, method: 'ping' };
    assert.equal((await s.pedir(s.base, '/mcp', { metodo: 'POST', token: mcp, corpo: rpc })).status, 404);
    assert.equal((await s.pedir(s.base, '/interno/estado', { token: agd })).status, 404);
    assert.equal((await s.pedir(s.base, '/saude')).status, 404);
    assert.equal((await s.pedir(s.interna, '/status', { token: app })).status, 404);
    assert.equal((await s.pedir(s.interna, '/mcp', { metodo: 'POST', token: app, corpo: rpc })).status, 401);
    assert.equal((await s.pedir(s.interna, '/mcp', { metodo: 'POST', token: agd, corpo: rpc })).status, 401);
    assert.equal((await s.pedir(s.interna, '/mcp', { metodo: 'POST', token: mcp, corpo: rpc })).status, 200);
    assert.equal((await s.pedir(s.base, '/chat', { token: mcp })).status, 401);
    assert.equal((await s.pedir(s.base, '/chat', { token: agd })).status, 401);
    assert.equal((await s.pedir(s.interna, '/interno/estado', { token: app })).status, 401);
    assert.equal((await s.pedir(s.interna, '/interno/estado', { token: agd })).status, 200);
    const saude = await s.pedir(s.interna, '/saude');
    assert.deepEqual(await saude.json(), { ok: true });
  } finally { await s.fechar(); }
});

test('legado: env aceito com FP_TOKENS_LEGADO=1, recusado com legado desligado; config recusa 0 + variáveis', async () => {
  const comLegado = await subir({ env: { API_TOKENS: `ana:${LEGADO}` } });
  try { assert.equal((await comLegado.pedir(comLegado.base, '/status', { token: LEGADO })).status, 200); } finally { await comLegado.fechar(); }
  const sem = await subir({ env: {}, legado: false });
  try {
    const st = sem.tokens; st.importarLegado({ tipo: 'app', usuario: 'ana', segredo: LEGADO });
    assert.equal((await sem.pedir(sem.base, '/status', { token: LEGADO })).status, 401);
  } finally { await sem.fechar(); }
  assert.throws(() => lerConfig({ HERMES_MODO: 'mock', FP_TOKENS_LEGADO: '0', API_TOKENS: `ana:${LEGADO}` }), /FP_TOKENS_LEGADO=0/);
  assert.doesNotThrow(() => lerConfig({ HERMES_MODO: 'mock', FP_TOKENS_LEGADO: '0' }));
});

test('legado importado e revogado deixa de valer; agenda legada só por X-Agenda-Segredo na interna', async () => {
  const s = await subir({ env: {} });
  try {
    const { id } = s.tokens.importarLegado({ tipo: 'app', usuario: 'ana', segredo: LEGADO });
    assert.equal((await s.pedir(s.base, '/status', { token: LEGADO })).status, 200);
    s.tokens.revogar(id);
    assert.equal((await s.pedir(s.base, '/status', { token: LEGADO })).status, 401);
    s.tokens.importarLegado({ tipo: 'agd', segredo: `${LEGADO}-agenda` });
    assert.equal((await s.pedir(s.interna, '/interno/estado', { headers: { 'X-Agenda-Segredo': `${LEGADO}-agenda` } })).status, 200);
    assert.equal((await s.pedir(s.base, '/status', { headers: { 'X-Agenda-Segredo': `${LEGADO}-agenda` } })).status, 401);
  } finally { await s.fechar(); }
});

// ---------------------------------------------------------------- 3. formato do pedido
test('corpo e cabeçalhos: GET com corpo 413, sem Content-Type 415, Origin 403, cabeçalho > 8 KiB 431, corpo acima do limite 413', async () => {
  const s = await subir();
  try {
    const app = s.tokens.criar({ tipo: 'app', usuario: 'ana' }).token;
    const r1 = await cru(s.portas.publica, `GET /status HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${app}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`);
    assert.match(r1, /^HTTP\/1.1 413/);
    const r2 = await s.pedir(s.base, '/chat', { metodo: 'POST', token: app, headers: { 'Content-Type': 'text/plain' }, corpo: undefined });
    assert.equal(r2.status, 415);
    assert.equal((await s.pedir(s.base, '/status', { token: app, headers: { Origin: 'https://mal.exemplo' } })).status, 403);
    const r4 = await cru(s.portas.publica, `GET /status HTTP/1.1\r\nHost: x\r\nX-Grande: ${'a'.repeat(9000)}\r\nConnection: close\r\n\r\n`);
    assert.match(r4, /^HTTP\/1.1 431/);
    const r5 = await s.pedir(s.base, '/chat', { metodo: 'POST', token: app, corpo: { mensagem: 'x'.repeat(17 * 1024), id: 'abcdefgh1' } });
    assert.equal(r5.status, 413);
    const r6 = await s.pedir(s.interna, '/mcp', { metodo: 'POST', token: s.tokens.criar({ tipo: 'mcp', usuario: 'ana' }).token, corpo: Array.from({ length: 11 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'ping' })) });
    assert.equal(r6.status, 400);
  } finally { await s.fechar(); }
});

// ---------------------------------------------------------------- 4. limites
test('limite por token e rota: 31º /status no minuto = 429 com Retry-After; outro token não é afetado', async () => {
  const s = await subir();
  try {
    const a = s.tokens.criar({ tipo: 'app', usuario: 'ana' }).token;
    const b = s.tokens.criar({ tipo: 'app', usuario: 'ana', rotulo: 'outro' }).token;
    for (let i = 0; i < 30; i++) assert.equal((await s.pedir(s.base, '/status', { token: a })).status, 200);
    const r = await s.pedir(s.base, '/status', { token: a });
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get('retry-after')) > 0);
    assert.equal((await s.pedir(s.base, '/status', { token: b })).status, 200);
  } finally { await s.fechar(); }
});

test('falhas de autenticação: 20 por IP (X-Forwarded-For) bloqueiam esse IP por 10 min, até com token válido', async () => {
  const s = await subir();
  try {
    const app = s.tokens.criar({ tipo: 'app', usuario: 'ana' }).token;
    const xff = { 'X-Forwarded-For': '100.64.0.9' };
    for (let i = 0; i < FALHAS_POR_CHAVE; i++) assert.equal((await s.pedir(s.base, '/status', { token: 'errado', headers: xff })).status, 401);
    const r = await s.pedir(s.base, '/status', { token: app, headers: xff });
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get('retry-after')) > 500);
    assert.equal((await s.pedir(s.base, '/status', { token: app, headers: { 'X-Forwarded-For': '100.64.0.10' } })).status, 200);
  } finally { await s.fechar(); }
});

test('último uso gravado (no máximo 1×/min) e nunca para tokens revogados', async () => {
  let t = 1_000_000;
  const st = abrirTokens(':memory:');
  const { id, token } = st.criar({ tipo: 'app', usuario: 'ana' });
  const auth = criarAutenticador({ config: configDe(), store: st, limitar: false, agora: () => t });
  const req = { headers: { authorization: `Bearer ${token}` }, socket: {} };
  assert.equal((await auth(req, ['app'])).tokenId, id);
  assert.equal(st.porId(id).ultimo_uso, 1_000_000);
  t += 1000; await auth(req, ['app']);
  assert.equal(st.porId(id).ultimo_uso, 1_000_000);
  t += 61_000; await auth(req, ['app']);
  assert.equal(st.porId(id).ultimo_uso, t);
  st.fechar();
});

// ---------------------------------------------------------------- 6. MCP
function consultasFalsas() {
  class ErroFerramenta extends Error {}
  return {
    ErroFerramenta, FERRAMENTAS: [],
    executar: (u, nome, args) => {
      if (Object.keys(args ?? {}).some((k) => k !== 'semanas')) throw new ErroFerramenta('Argumento desconhecido');
      return { texto: JSON.stringify({ u, nome }), dados: { u, nome } };
    },
  };
}
const chamada = (nome, args = {}, id = 1) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: nome, arguments: args } });

test('MCP: captura por execução; chat/outro usuário fora da execução não entram na evidência', () => {
  const mcp = criarMcp({ consultas: consultasFalsas() });
  mcp.tratar('ana', chamada('antes_da_execucao'));
  const ex = mcp.iniciarExecucao({ execucao: 'aval_1', usuario: 'ana', ate: 1 });
  const exBia = mcp.iniciarExecucao({ execucao: 'aval_2', usuario: 'bia', ate: 1 });
  mcp.tratar('ana', chamada('resumo_do_periodo', { semanas: 2 }));
  mcp.tratar('bia', chamada('da_bia'));
  assert.deepEqual(ex.chamadas.map((c) => c.ferramenta), ['resumo_do_periodo']);
  assert.deepEqual(exBia.chamadas.map((c) => c.ferramenta), ['da_bia']);
  ex.fim();
  mcp.tratar('ana', chamada('depois_do_fim'));
  assert.deepEqual(ex.chamadas.map((c) => c.ferramenta), ['resumo_do_periodo']);
  assert.equal(mcp.execucaoAtiva('ana'), null);
  assert.equal(mcp.execucaoAtiva('bia'), 'aval_2');
  // execução antiga encerrada depois de uma nova começar não apaga a nova
  const a = mcp.iniciarExecucao({ execucao: 'x1', usuario: 'caio' });
  const b = mcp.iniciarExecucao({ execucao: 'x2', usuario: 'caio' });
  a.fim();
  assert.equal(mcp.execucaoAtiva('caio'), 'x2');
  b.fim();
});

test(`MCP: a ${MAX_CHAMADAS_EXECUCAO + 1}ª chamada numa execução vira isError; argumento extra = isError; lote > 10 = 400`, () => {
  const mcp = criarMcp({ consultas: consultasFalsas() });
  const ex = mcp.iniciarExecucao({ execucao: 'aval_9', usuario: 'ana' });
  for (let i = 0; i < MAX_CHAMADAS_EXECUCAO; i++) assert.equal(mcp.tratar('ana', chamada('f')).corpo.result.isError, false);
  const r = mcp.tratar('ana', chamada('f')).corpo.result;
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /Limite/);
  ex.fim();
  assert.equal(mcp.tratar('ana', chamada('f', { sql: 'DROP TABLE x' })).corpo.result.isError, true);
  assert.equal(mcp.tratar('ana', Array.from({ length: 11 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'ping' }))).status, 400);
});

// ---------------------------------------------------------------- 9. config
test('config: lerConfig não exige API_TOKENS (tokens novos vêm do tokens.sqlite)', () => {
  const c = lerConfig({ HERMES_MODO: 'mock' });
  assert.equal(c.tokens.size, 0);
  assert.equal(c.tokensLegado, true);
  assert.match(c.arquivoTokens, /tokens\.sqlite$/);
});

// ---------------------------------------------------------------- 5. log (por último: vê o log de todos os testes acima)
test('log: nenhuma linha contém token, hash, Bearer, segredo legado ou corpo', () => {
  const l = criarLog((x) => todasAsLinhas.push(x));
  l('teste', { codigo: `fpapp_${'a'.repeat(12)}_${'b'.repeat(43)}`, rota: 'Bearer abc', usuario: 'ana', corpo: 'segredo' });
  assert.ok(todasAsLinhas.length > 20);
  const tudo = todasAsLinhas.join('\n');
  assert.doesNotMatch(tudo, /fp(app|mcp|agd)_[0-9a-f]{12}_/);
  assert.doesNotMatch(tudo, /Bearer /i);
  assert.ok(!tudo.includes(LEGADO));
  assert.ok(!tudo.includes('segredo'));
  assert.doesNotMatch(tudo, /[0-9a-f]{64}/);
  assert.match(tudo, /"tokenId":"legado-/);
});

// ---------------------------------------------------------------- deploy (verificação estática dos arquivos)
test('deploy: loopback, sem Caddy/Funnel, 8081 para interno, segredos fora da linha de comando, sandbox e IMDS', async () => {
  const { readFileSync, existsSync, readdirSync } = await import('node:fs');
  const d = new URL('../deploy/', import.meta.url);
  const ler = (p) => readFileSync(new URL(p, d), 'utf8');
  assert.ok(!existsSync(new URL('ec2/etc/caddy/Caddyfile', d)), 'Caddy público removido');
  const fp = ler('ec2/etc/systemd/system/fp.service');
  const hermes = ler('ec2/etc/systemd/system/fp-hermes.service');
  const agendar = ler('ec2/etc/systemd/system/agendar.service');
  assert.equal(ler('fp.service'), fp);
  assert.equal(ler('agendar.service'), agendar);
  for (const u of [fp, hermes]) {
    for (const k of ['NoNewPrivileges=true', 'ProtectSystem=strict', 'CapabilityBoundingSet=', 'SystemCallFilter=@system-service',
      'RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX', 'IPAddressDeny=169.254.169.254', 'PrivateDevices=true']) assert.ok(u.includes(k), k);
    assert.doesNotMatch(u, /0\.0\.0\.0|::\/0/);
  }
  assert.match(hermes, /InaccessiblePaths=\/opt\/fp \/etc\/fp\/api\.conf/);
  assert.doesNotMatch(hermes, /EnvironmentFile=\/etc\/fp\/api\.conf/);
  assert.doesNotMatch(fp, /openrouter\.conf/);
  assert.match(agendar, /LoadCredential=agenda\.header:/);
  assert.match(agendar, /127\.0\.0\.1:8081\/interno\/agendar/);
  assert.doesNotMatch(agendar, /AGENDA_SEGREDO|X-Agenda-Segredo|EnvironmentFile/);
  const serve = ler('tailscale/serve.sh');
  assert.match(serve, /serve --bg --https=443 http:\/\/127\.0\.0\.1:8080/);
  assert.doesNotMatch(serve, /tailscale funnel (?!reset|status)/);
  assert.doesNotMatch(serve, /exit-node|set-path/);
  assert.doesNotMatch(serve, /8081|8642/);
  const acl = ler('tailscale/acl.hujson').replace(/^\s*\/\/.*$/gm, ''); // sem comentários
  assert.doesNotMatch(acl, /"dst":\s*\["\*:\*"\]|autogroup:internet|funnel/i);
  const ufw = ler('ufw.sh');
  assert.match(ufw, /VALIDEI A VPN/);
  const hcfg = ler('hermes/config.exemplo.yaml');
  assert.match(hcfg, /api_server: \[\]/);
  assert.match(hcfg, /url: http:\/\/127\.0\.0\.1:8081\/mcp/);
  assert.match(hcfg, /A VALIDAR/);
  const bk = ler('backup/fp-backup.sh');
  assert.match(bk, /age -R/);
  assert.doesNotMatch(bk, /age -d|-i /);
  assert.doesNotMatch(bk, /fp-hermes\/\.hermes\/(state|sessions)/);
  assert.match(ler('backup/fp-restaurar.sh'), /ROLLBACK/);
  // nenhum arquivo de deploy contém algo com cara de credencial real
  const varrer = (u) => readdirSync(u, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? varrer(new URL(`${e.name}/`, u)) : [new URL(e.name, u)]));
  for (const f of varrer(d)) assert.doesNotMatch(readFileSync(f, 'utf8'), /fp(app|mcp|agd)_[0-9a-f]{12}_[A-Za-z0-9_-]{43}|nvapi-[A-Za-z0-9]{10}|sk-or-v1-|age1[0-9a-z]{58}/, f.pathname);
});


test('MCP: chamadas atrasadas do mesmo usuário não viram evidência da próxima avaliação', () => {
  const mcp = criarMcp({ consultas: consultasFalsas() });
  const ex = mcp.iniciarExecucao({ execucao: 'av', usuario: 'ana', marcador: 'nova' });
  for (const args of [{}, { fpExecucao: 'antiga' }]) {
    assert.equal(mcp.tratar('ana', chamada('f', args)).corpo.result.isError, true);
  }
  assert.equal(ex.chamadas.length, 0);
  assert.equal(mcp.tratar('ana', chamada('f', { fpExecucao: 'nova' })).corpo.result.isError, false);
  assert.deepEqual(ex.chamadas[0].argumentos, {});
  ex.fim();
});
