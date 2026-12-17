// Fase 3: tabela de rotas e dois sockets, /status, paginação do chat, fila do agente, conflitos e sincronização
// por registro, reconciliação, consentimentos, configuração versionada, agenda por fuso IANA, memória do Hermes
// (recomendações, resumos, fatos), ferramentas MCP de consulta e validação imposta pelo servidor.
// Nenhum teste chama provedor real: o "modelo" e o "agente" são falsos e locais.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { lerConfig } from '../src/config.js';
import { criarLog } from '../src/log.js';
import { criarHermes, ErroProvedor } from '../src/hermes.js';
import { criarApp } from '../src/app.js';
import { criarAgente } from '../src/agente.js';
import { abrirHistorico, VERSAO_ESQUEMA } from '../src/historico.js';
import { prepararAmbiente, aplicarExtras } from '../src/ambiente.js';
import { proximaOcorrencia } from '../src/fuso.js';
import { responderMock } from '../src/mock.js';
import { validarResposta, Invalido } from '../src/validar.js';
import { TEXTO_AVALIACAO_PRONTA, TEXTO_SINCRONIZAR } from '../src/automatico.js';
import { gerarPerfil, FIM_MS } from './fixtures/perfil-ficticio/gerar.js';

const TOKEN = 'token-de-teste-com-mais-de-24-caracteres';
const TOKEN_AGENTE = 'token-do-agente-com-mais-de-24-caracteres';
const H = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
const DIA = 86_400_000;
const perfil = gerarPerfil();
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
async function esperar(fn, ms = 4000) {
  const fim = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > fim) throw new Error('tempo esgotado'); await dormir(15); }
}

function configDe(env = {}, extras = {}) {
  const c = lerConfig({
    ARQUIVO_USO: '', ARQUIVO_SNAPSHOTS: '', ARQUIVO_CAIXA: '', ARQUIVO_HISTORICO: '', AGENDA_ATIVA: '0',
    API_TOKENS: `teste:${TOKEN}`, AGENTE_TOKENS: `teste:${TOKEN_AGENTE}`, HERMES_MODO: 'mock', ...env,
  });
  return aplicarExtras(c, { fusoIana: null, portaInterna: 0, ...extras });
}

async function subir({ env = {}, extras = {}, agora, hermes, notificar = async () => true, agente, autenticar } = {}) {
  const config = configDe(env, extras);
  const linhas = [];
  const app = criarApp({
    config, hermes: hermes ?? criarHermes(config), log: criarLog((l) => linhas.push(l)), notificar,
    ...(agora ? { agora } : {}), ...(agente ? { agente } : {}), ...(autenticar ? { autenticar } : {}),
  });
  const portas = await app.escutar();
  const base = `http://127.0.0.1:${portas.publica}`;
  const baseInterna = `http://127.0.0.1:${portas.interna}`;
  const req = (metodo, caminho, corpo, headers = H, b = base) => fetch(`${b}${caminho}`, {
    method: metodo, headers, ...(corpo !== undefined ? { body: JSON.stringify(corpo) } : {}),
  });
  const enviar = async (lotes = perfil.lotes) => { let r; for (const l of lotes) r = await req('PUT', '/historico', l); return r; };
  const mcp = async (nome, args = {}) => {
    const r = await fetch(`${baseInterna}/mcp`, {
      method: 'POST', headers: { Authorization: `Bearer ${TOKEN_AGENTE}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: nome, arguments: args } }),
    });
    const j = await r.json();
    return { erro: j.result.isError, dados: j.result.isError ? j.result.content[0].text : JSON.parse(j.result.content[0].text) };
  };
  return {
    app, base, baseInterna, req, enviar, mcp, linhas, config,
    fechar: () => new Promise((r) => { app.close(r); app.closeAllConnections(); }),
  };
}
const json = async (p) => { const r = await p; return { status: r.status, corpo: await r.json(), headers: r.headers }; };

/** Requisição HTTP "crua" (permite Content-Length em GET, que o fetch proíbe). */
function cru(url, { metodo = 'GET', headers = {}, corpo = '' } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request(url, { method: metodo, headers }, (res) => {
      const partes = []; res.on('data', (c) => partes.push(c));
      res.on('end', () => resolve({ status: res.statusCode, texto: Buffer.concat(partes).toString() }));
    });
    r.on('error', reject); r.end(corpo);
  });
}

// ---------------------------------------------------------------------------
// A. Rotas, sockets, autenticação injetada
// ---------------------------------------------------------------------------
test('rotas: duas sockets; /mcp, /interno e /saude não existem na pública; método errado dá 405 com Allow', async () => {
  const s = await subir({ env: { AGENDA_SEGREDO: 'segredo-interno-de-teste-1234' } });
  const hAgente = { Authorization: `Bearer ${TOKEN_AGENTE}`, 'Content-Type': 'application/json' };
  assert.equal((await s.req('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' }, hAgente)).status, 404);
  assert.equal((await s.req('GET', '/interno/estado', undefined, { 'X-Agenda-Segredo': 'segredo-interno-de-teste-1234' })).status, 404);
  assert.equal((await s.req('GET', '/saude')).status, 404);
  // e o contrário: rotas do app não existem na interna
  assert.equal((await s.req('GET', '/historico/estado', undefined, H, s.baseInterna)).status, 404);
  assert.equal((await s.req('GET', '/status', undefined, H, s.baseInterna)).status, 404);
  // /saude só na interna, sem credencial e sem nada além de ok
  const saude = await json(s.req('GET', '/saude', undefined, {}, s.baseInterna));
  assert.deepEqual(saude.corpo, { ok: true });
  // método errado
  const m = await json(s.req('DELETE', '/status', undefined, H));
  assert.equal(m.status, 405);
  assert.match(m.headers.get('allow'), /GET/);
  assert.equal((await s.req('GET', '/avaliar')).status, 405);
  // tabela exposta e consistente
  assert.ok(s.app.rotas.every((r) => ['publica', 'interna'].includes(r.socket)));
  assert.ok(s.app.rotas.filter((r) => r.socket === 'interna').every((r) => ['/mcp', '/saude'].includes(r.caminho) || r.caminho.startsWith('/interno/')));
  await s.fechar();
});

test('rotas: 413 por rota, 415 sem JSON, 403 com Origin, GET com corpo recusado', async () => {
  const s = await subir();
  // corpo máximo por rota
  const grande = (n) => ({ versao: 1, sessoes: [], lixo: 'x'.repeat(n) });
  assert.equal((await s.req('PUT', '/historico', grande(520 * 1024))).status, 413);
  assert.equal((await s.req('PUT', '/automatico/config', { revisaoAtiva: true, lixo: 'x'.repeat(5000) })).status, 413);
  assert.equal((await s.req('POST', '/chat', { id: 'abcdefgh', mensagem: 'x'.repeat(17 * 1024) })).status, 413);
  assert.equal((await s.req('POST', '/caixa/lido', { ids: [], lixo: 'x'.repeat(17 * 1024) })).status, 413);
  // rota sem corpo: Content-Length > 0 -> 413
  const comCorpo = await cru(`${s.base}/status`, { headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Length': '2' }, corpo: '{}' });
  assert.equal(comCorpo.status, 413);
  // Content-Type
  assert.equal((await s.req('PUT', '/historico', { versao: 1 }, { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'text/plain' })).status, 415);
  // Origin de navegador
  assert.equal((await s.req('GET', '/status', undefined, { ...H, Origin: 'http://evil.example' })).status, 403);
  assert.equal((await s.req('GET', '/saude', undefined, { Origin: 'http://evil.example' }, s.baseInterna)).status, 403);
  // credencial de tipo errado: token do agente não abre rotas do app
  assert.equal((await s.req('GET', '/status', undefined, { Authorization: `Bearer ${TOKEN_AGENTE}` })).status, 401);
  assert.equal((await s.req('GET', '/status', undefined, {})).status, 401);
  await s.fechar();
});

test('autenticar(req, tipos) injetável: o servidor usa a função recebida e respeita o tipo da rota', async () => {
  const chamadas = [];
  const autenticar = (req, tipos) => {
    chamadas.push(tipos);
    const t = req.headers['x-teste'];
    return t === 'app' ? { tipo: 'app', usuario: 'zeca', tokenId: 'abc123' } : t === 'mcp' ? { tipo: 'mcp', usuario: 'zeca', tokenId: 'm1' } : null;
  };
  const s = await subir({ autenticar });
  const st = await json(s.req('GET', '/status', undefined, { 'x-teste': 'app' }));
  assert.equal(st.status, 200);
  assert.equal(st.corpo.usuario, 'zeca');
  assert.equal(st.corpo.tokenId, 'abc123');
  assert.deepEqual(chamadas.at(-1), ['app']);
  assert.equal((await s.req('GET', '/status', undefined, { 'x-teste': 'mcp' })).status, 401, 'tipo de credencial errado para a rota');
  assert.equal((await s.req('GET', '/status', undefined, {})).status, 401);
  const m = await s.req('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' }, { 'x-teste': 'mcp', 'Content-Type': 'application/json' }, s.baseInterna);
  assert.equal(m.status, 200);
  await s.fechar();
});

// ---------------------------------------------------------------------------
// A. /status
// ---------------------------------------------------------------------------
function agenteFalsoFetch({ saude = true, aoConversar } = {}) {
  const urls = [];
  const fetchImpl = async (url, opcoes = {}) => {
    urls.push(String(url));
    if (String(url).endsWith('/health')) return saude ? new Response('{"ok":true}') : new Response('x', { status: 503 });
    if (aoConversar) return aoConversar(url, opcoes);
    return new Response(JSON.stringify({ output_text: 'ok', usage: { input_tokens: 5, output_tokens: 5 } }));
  };
  return { fetchImpl, urls };
}

test('/status: autenticado, sem chamar modelo, com último envio, pendências, estado do Hermes e uso do mês', async () => {
  const fake = agenteFalsoFetch();
  const env = { HERMES_MODO: 'agente', AGENTE_URL: 'http://127.0.0.1:9' };
  const config = configDe(env);
  let chamadasModelo = 0;
  const hermes = async () => { chamadasModelo++; throw new Error('não deveria chamar'); };
  const s = await subir({ env, hermes, agente: criarAgente({ config, fetchImpl: fake.fetchImpl }), agora: () => FIM_MS - 4 * DIA });
  assert.equal((await s.req('GET', '/status', undefined, {})).status, 401);
  const vazio = (await json(s.req('GET', '/status'))).corpo;
  assert.equal(vazio.ultimoEnvioConfirmado, null);
  assert.equal(vazio.ultimoRegistro.sessoes, null);
  await s.enviar();
  const { status, corpo } = await json(s.req('GET', '/status'));
  assert.equal(status, 200);
  assert.equal(corpo.ok, true); assert.equal(corpo.api, 4); assert.equal(corpo.usuario, 'teste');
  assert.match(corpo.servidorId, /^srv_/);
  assert.equal(corpo.hermes.estado, 'verificado');
  assert.ok(corpo.hermes.verificadoEm);
  assert.equal(corpo.hermes.modo, 'agente');
  assert.equal(corpo.ultimoEnvioConfirmado, FIM_MS - 4 * DIA);
  assert.equal(corpo.ultimoRegistro.sessoes, perfil.ultimoTreinoMs);
  assert.ok(corpo.ultimoRegistro.versoes > 0 && corpo.ultimoRegistro.medidas > 0);
  assert.equal(corpo.contagens.sessoes, perfil.sessoes.length);
  assert.equal(corpo.revisaoAtiva, true);
  assert.equal(corpo.config.revisao, 0);
  assert.equal(corpo.config.diaSemana, 0); assert.equal(corpo.config.hora, 18);
  assert.equal(corpo.dadosAte, '2026-12-11');
  assert.ok(Array.isArray(corpo.pendencias));
  assert.equal(corpo.usoMes.chamadas ?? 0, 0);
  assert.equal(chamadasModelo, 0, '/status nunca chama o modelo');
  assert.deepEqual(fake.urls.filter((u) => !u.endsWith('/health')), [], 'só o /health do agente (sem LLM) foi consultado');
  // saúde do agente fora do ar -> indisponível (depois do cache de 60 s)
  const fora = agenteFalsoFetch({ saude: false });
  const s2 = await subir({ env, agente: criarAgente({ config, fetchImpl: fora.fetchImpl }) });
  assert.equal((await json(s2.req('GET', '/status'))).corpo.hermes.estado, 'indisponivel');
  // modo demonstração explícito
  const s3 = await subir();
  const demo = (await json(s3.req('GET', '/status'))).corpo;
  assert.equal(demo.hermes.estado, 'demo'); assert.equal(demo.hermes.modo, 'demo');
  await s.fechar(); await s2.fechar(); await s3.fechar();
});

test('/status lista pendências: dados do app atrasados, resposta do chat pendente, conflito de ficha', async () => {
  const s = await subir();
  const lotes = structuredClone(perfil.lotes);
  lotes.at(-1).declarado = { sessoes: perfil.sessoes.length + 2, ultimoTreinoMs: perfil.ultimoTreinoMs + DIA };
  await s.enviar(lotes);
  s.app.historico.chatAdicionar('teste', { id: 'pend_000001', papel: 'assistente', texto: '', estado: 'processando' });
  const v = structuredClone(perfil.fichasVersoes[0]);
  v.ficha.exercicios[0].carga += 5;
  await s.req('PUT', '/historico', { versao: 1, sessoes: [], fichasVersoes: [v] });
  const { corpo } = await json(s.req('GET', '/status'));
  const tipos = corpo.pendencias.map((p) => p.tipo);
  assert.ok(tipos.includes('dados_do_app_atrasados'));
  assert.ok(tipos.includes('resposta_do_chat_pendente'));
  assert.ok(tipos.includes('conflito_ficha'));
  assert.equal(corpo.pendencias.find((p) => p.tipo === 'dados_do_app_atrasados').sessoesFaltando, 2);
  await s.fechar();
});

// ---------------------------------------------------------------------------
// A. Chat: paginação e acompanhamento por ID
// ---------------------------------------------------------------------------
test('chat com mais de 100 mensagens: limite, antes/apos, parâmetros inválidos e acompanhamento por ID', async () => {
  const s = await subir();
  await s.enviar();
  for (let i = 1; i <= 130; i++) {
    s.app.historico.chatAdicionar('teste', {
      id: `m_${String(i).padStart(4, '0')}`, papel: i % 2 ? 'usuario' : 'assistente',
      texto: i === 130 ? 'y'.repeat(9000) : `mensagem ${i}`, estado: i % 2 ? 'enviada' : 'pronta',
    }, 1000 + i);
  }
  const g = async (q) => (await json(s.req('GET', `/chat${q}`)));
  const padrao = (await g('')).corpo;
  assert.equal(padrao.mensagens.length, 50);
  assert.equal(padrao.mensagens.at(-1).seq, 130);
  assert.equal(padrao.mensagens[0].seq, 81);
  assert.equal(padrao.maisAntigas, true); assert.equal(padrao.maisNovas, false);
  assert.equal(padrao.proximoApos, 130);
  assert.equal(padrao.mensagens.at(-1).texto.length, 8000, 'texto do assistente truncado em 8000');
  const cem = (await g('?limite=100')).corpo;
  assert.equal(cem.mensagens.length, 100);
  assert.deepEqual(cem.mensagens.map((m) => m.seq), Array.from({ length: 100 }, (_, i) => 31 + i), 'ordem crescente');
  const antes = (await g('?antes=31&limite=100')).corpo;
  assert.deepEqual(antes.mensagens.map((m) => m.seq), Array.from({ length: 30 }, (_, i) => 1 + i));
  assert.equal(antes.maisAntigas, false);
  const apos = (await g('?apos=100')).corpo;
  assert.equal(apos.mensagens.length, 30); assert.equal(apos.proximoApos, 130); assert.equal(apos.maisNovas, false);
  const nada = (await g('?apos=130')).corpo;
  assert.deepEqual(nada.mensagens, []); assert.equal(nada.proximoApos, 130);
  // inválidos
  for (const q of ['?limite=101', '?limite=0', '?limite=x', '?apos=abc', '?antes=-1', '?apos=1&antes=5', '?id=curto', '?id=abcdefgh&apos=1']) {
    assert.equal((await g(q)).status, 422, q);
  }
  assert.equal((await g('?id=nao_existe_1')).status, 404);
  // acompanhamento da resposta pendente por ID (modo demonstração responde sozinho)
  const post = await json(s.req('POST', '/chat', { id: 'pergunta_0001', mensagem: 'Como foi meu supino reto?' }));
  assert.equal(post.status, 202);
  assert.equal(post.corpo.id, 'pergunta_0001_r');
  const pronta = await esperar(async () => {
    const r = (await g(`?id=${post.corpo.id}`)).corpo;
    return r.pendente === false ? r : null;
  });
  assert.equal(pronta.mensagens[0].estado, 'demonstracao');
  assert.match(pronta.mensagens[0].texto, /SUPINO RETO/);
  assert.equal((await json(s.req('POST', '/chat', { id: 'pergunta_0001', mensagem: 'repetida' }))).corpo.repetido, true);
  await s.fechar();
});

test('chat com agente indisponível: falha clara, nunca resposta simulada', async () => {
  const env = { HERMES_MODO: 'agente', AGENTE_URL: 'http://127.0.0.1:9' };
  const config = configDe(env);
  const fake = agenteFalsoFetch({ aoConversar: () => { throw new TypeError('fetch failed'); } });
  const s = await subir({ env, agente: criarAgente({ config, fetchImpl: fake.fetchImpl }) });
  const post = await json(s.req('POST', '/chat', { id: 'pergunta_0002', mensagem: 'oi' }));
  const r = await esperar(async () => {
    const x = (await json(s.req('GET', `/chat?id=${post.corpo.id}`))).corpo;
    return x.pendente === false ? x : null;
  });
  assert.equal(r.mensagens[0].estado, 'falhou');
  assert.ok(!/demonstra/i.test(r.mensagens[0].texto));
  await s.fechar();
});

// ---------------------------------------------------------------------------
// A. Fila por usuário no agente
// ---------------------------------------------------------------------------
test('agente: 1 chamada por usuário em voo, 4 no total, resposta limitada, timeout põe o usuário em quarentena', async () => {
  const config = configDe({ HERMES_MODO: 'agente', AGENTE_URL: 'http://127.0.0.1:9', AGENTE_TIMEOUT_MS: '150' });
  config.agente.quarentenaMs = 250;
  let global = 0; let maxGlobal = 0; const porUsuario = {}; const maxPorUsuario = {};
  const fetchImpl = async (url, { body, signal }) => {
    const u = JSON.parse(body).conversation;
    porUsuario[u] = (porUsuario[u] ?? 0) + 1; global++;
    maxPorUsuario[u] = Math.max(maxPorUsuario[u] ?? 0, porUsuario[u]); maxGlobal = Math.max(maxGlobal, global);
    try {
      await Promise.race([dormir(40), new Promise((_, rej) => signal.addEventListener('abort', () => rej(Object.assign(new Error('x'), { name: 'AbortError' }))))]);
      return new Response(JSON.stringify({ output_text: 'ok', usage: { input_tokens: 1, output_tokens: 1 } }));
    } finally { porUsuario[u]--; global--; }
  };
  const agente = criarAgente({ config, fetchImpl });
  const chat = (usuario) => agente.responderChat({ usuario, mensagem: 'oi', consultas: null, idempotencia: null });
  await Promise.all([...Array(3)].flatMap(() => ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'].map(chat)));
  assert.ok(Object.values(maxPorUsuario).every((n) => n === 1), 'no máximo 1 em voo por usuário');
  assert.equal(maxGlobal, 4, 'concorrência global limitada a 4');

  // resposta acima de 1 MiB é cortada
  const grande = criarAgente({ config, fetchImpl: async () => new Response(JSON.stringify({ output_text: 'x'.repeat(1_200_000) })) });
  await assert.rejects(() => grande.responderChat({ usuario: 'u1', mensagem: 'oi', consultas: null }), (e) => e instanceof ErroProvedor && e.codigo === 'resposta_invalida');
  // texto do chat truncado em 8000
  const longo = criarAgente({ config, fetchImpl: async () => new Response(JSON.stringify({ output_text: 'z'.repeat(30_000) })) });
  assert.equal((await longo.responderChat({ usuario: 'u1', mensagem: 'oi', consultas: null })).texto.length, 8000);

  // timeout: a próxima execução do MESMO usuário só começa depois da quarentena
  const inicios = [];
  const lento = criarAgente({ config, fetchImpl: async (url, { signal }) => {
    inicios.push(Date.now());
    if (inicios.length === 1) await new Promise((_, rej) => signal.addEventListener('abort', () => rej(Object.assign(new Error('x'), { name: 'AbortError' }))));
    return new Response(JSON.stringify({ output_text: 'ok' }));
  } });
  const a = lento.responderChat({ usuario: 'u9', mensagem: '1', consultas: null }).catch((e) => e);
  const b = lento.responderChat({ usuario: 'u9', mensagem: '2', consultas: null });
  const ea = await a;
  assert.ok(ea instanceof ErroProvedor && ea.codigo === 'provedor_timeout');
  await b;
  assert.ok(inicios[1] - inicios[0] >= 150 + 200, `segunda chamada esperou a quarentena (${inicios[1] - inicios[0]} ms)`);
});

// ---------------------------------------------------------------------------
// A. Ferramentas: esquema estrito
// ---------------------------------------------------------------------------
test('ferramentas MCP: esquema estrito (campo desconhecido, tipo, faixa, data) e texto livre sem caracteres de controle', async () => {
  const s = await subir();
  await s.enviar();
  const tools = await (await fetch(`${s.baseInterna}/mcp`, {
    method: 'POST', headers: { Authorization: `Bearer ${TOKEN_AGENTE}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })).json();
  assert.ok(tools.result.tools.every((t) => t.inputSchema.additionalProperties === false), 'nenhuma ferramenta aceita campo livre');
  assert.ok(tools.result.tools.every((t) => !('usuario' in t.inputSchema.properties) && !('sql' in t.inputSchema.properties)));
  const ruins = [
    ['resumo_do_periodo', { semanas: 99 }], ['resumo_do_periodo', { semanas: '4' }], ['resumo_do_periodo', { usuario: 'outro' }],
    ['historico_do_exercicio', { exercicio: 'x', desde: '01/01/2026' }], ['historico_do_exercicio', {}],
    ['desempenho_do_exercicio', { exercicio: 'ex_a1', limite: 1000 }], ['desempenho_do_exercicio', { exercicio: 'ex_a1', agrupar: 'ano' }],
    ['desempenho_do_exercicio', { exercicio: 'ex_a1', pagina: -1 }], ['volume_por_musculo', { musculo: 'pescoco' }],
    ['resumos_semanais_e_ciclos', { tipo: 'mes' }], ['consultar_memoria', { sql: 'select 1' }], ['historico_de_medidas', { tipo: 'altura' }],
    ['ferramenta_inexistente', {}],
  ];
  for (const [nome, args] of ruins) assert.equal((await s.mcp(nome, args)).erro, true, `${nome} ${JSON.stringify(args)}`);
  // texto livre: caracteres de controle viram espaço e há teto de tamanho
  const r = await s.mcp('desempenho_do_exercicio', { exercicio: 'ex_a1\u0000\u001b[31m', limite: 3 });
  assert.equal(r.erro, false);
  assert.equal(r.dados.encontrado, false);
  const v = abrirHistorico(':memory:');
  v.receber('u', { versao: 1, sessoes: [], fichasVersoes: [{ fichaId: 'f', desde: 1000, ficha: { id: 'f', nome: 'FICHA\u0007\u001b[0m' + 'N'.repeat(200), exercicios: [] } }], fichasAtivas: ['f'], planos: [] });
  const cons = (await import('../src/consultas.js')).criarConsultas({ historico: v, config: configDe() });
  const fv = cons.executar('u', 'fichas_e_versoes', {}, 1e12).dados.fichas[0];
  assert.ok(!/[\u0000-\u001f]/.test(fv.nome) && fv.nome.length <= 80);
  await s.fechar();
});

// ---------------------------------------------------------------------------
// B1/B2/B3. Conflito de ficha, sincronização por registro, reconciliação
// ---------------------------------------------------------------------------
test('conflito: mesma revisão da ficha com conteúdo diferente é detectada, devolvida ao app e nunca sobrescrita em silêncio', async () => {
  const s = await subir();
  await s.enviar();
  const original = perfil.fichasVersoes[0];
  const alterada = structuredClone(original);
  alterada.ficha.exercicios[0].carga += 7.5;
  const chave = `${original.fichaId}:${original.desde}`;
  const r1 = await json(s.req('PUT', '/historico', { versao: 1, sessoes: [], fichasVersoes: [alterada] }));
  assert.equal(r1.status, 200);
  assert.equal(r1.corpo.conflitos.length, 1);
  assert.equal(r1.corpo.conflitos[0].id, chave);
  assert.deepEqual(r1.corpo.conflitos[0].decisoes, ['usar_enviado', 'manter_servidor']);
  assert.notEqual(r1.corpo.conflitos[0].hashServidor, r1.corpo.conflitos[0].hashEnviado);
  assert.ok(!r1.corpo.confirmados.versoes.includes(chave), 'não confirmada: o app mantém a pendência');
  const guardada = () => s.app.historico.dados('teste').versoes[original.fichaId].find((v) => v.desde === original.desde).ficha.exercicios[0].carga;
  assert.equal(guardada(), original.ficha.exercicios[0].carga, 'o servidor não sobrescreveu');
  assert.equal((await json(s.req('GET', '/historico/estado'))).corpo.conflitosAbertos, 1);
  // reenviar o mesmo conflito não duplica
  await s.req('PUT', '/historico', { versao: 1, sessoes: [], fichasVersoes: [alterada] });
  assert.equal(s.app.historico.conflitosAbertos('teste').length, 1);
  // o usuário decide: manter o servidor -> confirmado, conteúdo intacto, conflito resolvido
  const r2 = await json(s.req('PUT', '/historico', { versao: 1, sessoes: [], fichasVersoes: [alterada], resolverConflitos: { [chave]: 'manter_servidor' } }));
  assert.ok(r2.corpo.confirmados.versoes.includes(chave));
  assert.equal(guardada(), original.ficha.exercicios[0].carga);
  assert.equal(s.app.historico.conflitosAbertos('teste').length, 0);
  const repetida = await json(s.req('PUT', '/historico', { versao: 1, fichasVersoes: [alterada] }));
  assert.deepEqual(repetida.corpo.conflitos, []);
  assert.ok(repetida.corpo.confirmados.versoes.includes(chave));
  // decisão "usar o enviado" troca o conteúdo
  const r3 = await json(s.req('PUT', '/historico', { versao: 1, sessoes: [], fichasVersoes: [alterada], resolverConflitos: { [chave]: 'usar_enviado' } }));
  assert.equal(r3.corpo.situacao.versoes.atualizados, 1);
  assert.equal(guardada(), alterada.ficha.exercicios[0].carga);
  // o app adota o conteúdo do servidor: o conflito aberto some sozinho
  const outra = structuredClone(perfil.fichasVersoes[1]); outra.ficha.exercicios[0].carga += 1;
  await s.req('PUT', '/historico', { versao: 1, sessoes: [], fichasVersoes: [outra] });
  assert.equal(s.app.historico.conflitosAbertos('teste').length, 1);
  await s.req('PUT', '/historico', { versao: 1, sessoes: [], fichasVersoes: [perfil.fichasVersoes[1]] });
  assert.equal(s.app.historico.conflitosAbertos('teste').length, 0);
  await s.fechar();
});

test('sincronização: confirmação por registro (aceitos e rejeitados com motivo), idempotente e retomável', async () => {
  const s = await subir();
  const [a, b, c] = perfil.sessoes;
  const ruim = { ...c, id: '../invalida' };
  const r1 = (await json(s.req('PUT', '/historico', { versao: 1, sessoes: [a, b, ruim] }))).corpo;
  assert.deepEqual(r1.confirmados.sessoes, [a.id, b.id]);
  assert.equal(r1.rejeitados.sessoes.length, 1);
  assert.match(r1.rejeitados.sessoes[0].motivo, /id/);
  assert.equal(r1.rejeitados.sessoes[0].id.includes('/'), false, 'o id devolvido é saneado');
  assert.deepEqual(r1.situacao.sessoes, { novos: 2, repetidos: 0, atualizados: 0 });
  // o app reenvia tudo (rede caiu antes de receber a resposta): nada duplica
  const r2 = (await json(s.req('PUT', '/historico', { versao: 1, sessoes: [a, b] }))).corpo;
  assert.deepEqual(r2.situacao.sessoes, { novos: 0, repetidos: 2, atualizados: 0 });
  assert.equal(s.app.historico.contar('teste').sessoes, 2);
  // retomável: o app corrige o rejeitado e manda só ele
  const r3 = (await json(s.req('PUT', '/historico', { versao: 1, sessoes: [c] }))).corpo;
  assert.deepEqual(r3.confirmados.sessoes, [c.id]);
  assert.equal(s.app.historico.contar('teste').sessoes, 3);
  // conteúdo diferente com o mesmo id: contado como atualizado (e o app sabe)
  const mudada = structuredClone(a); mudada.seriesRealizadas[0].repeticoes += 1;
  const r4 = (await json(s.req('PUT', '/historico', { versao: 1, sessoes: [mudada] }))).corpo;
  assert.equal(r4.situacao.sessoes.atualizados, 1);
  // erro de envelope continua sendo 422 (nada gravado)
  assert.equal((await s.req('PUT', '/historico', { versao: 1, sessoes: 'x' })).status, 422);
  assert.equal((await s.req('PUT', '/historico', { versao: 1, sessoes: [], nome: 'Fulano' })).status, 422);
  await s.fechar();
});

test('reconciliação: /historico/estado dá contagens e marcadores/hash por tipo; servidor restaurado converge ao reenviar', async () => {
  const s = await subir();
  const vazio = (await json(s.req('GET', '/historico/estado'))).corpo;
  assert.equal(vazio.sessoes, 0);
  assert.equal(vazio.marcadores.sessoes.n, 0);
  await s.enviar();
  const e1 = (await json(s.req('GET', '/historico/estado'))).corpo;
  assert.equal(e1.sessoes, perfil.sessoes.length);
  assert.equal(e1.versoes, perfil.fichasVersoes.length);
  assert.equal(e1.medidas, perfil.medidas.length);
  assert.equal(e1.sugestoes, perfil.sugestoes.length);
  for (const tipo of ['sessoes', 'versoes', 'medidas', 'sugestoes']) {
    assert.ok(e1.marcadores[tipo].n > 0 && /^[0-9a-f]{64}$/.test(e1.marcadores[tipo].hash), tipo);
  }
  assert.equal(e1.marcadores.sessoes.maisRecente, perfil.ultimoTreinoMs);
  assert.equal(e1.declarado.sessoes, perfil.sessoes.length);
  // detalhe: id + hash curto de cada registro (o app compara e reenvia só o que difere)
  const det = (await json(s.req('GET', '/historico/estado?detalhe=1'))).corpo;
  assert.equal(det.ids.sessoes.length, perfil.sessoes.length);
  assert.ok(det.ids.sessoes.every((x) => x.id && /^[0-9a-f]{16}$/.test(x.hash)));
  // um registro muda -> só o marcador desse tipo muda
  const mudada = structuredClone(perfil.sessoes[3]); mudada.seriesRealizadas[0].carga += 2.5;
  await s.req('PUT', '/historico', { versao: 1, sessoes: [mudada] });
  const e2 = (await json(s.req('GET', '/historico/estado'))).corpo;
  assert.notEqual(e2.marcadores.sessoes.hash, e1.marcadores.sessoes.hash);
  assert.equal(e2.marcadores.versoes.hash, e1.marcadores.versoes.hash);
  // "restauração": um servidor novo tem outra identidade e nada; ao receber o mesmo conteúdo, os hashes batem
  const s2 = await subir();
  const novo = (await json(s2.req('GET', '/historico/estado'))).corpo;
  assert.notEqual(novo.servidorId, e1.servidorId);
  assert.equal(novo.sessoes, 0);
  await s2.enviar([...perfil.lotes].reverse().slice(0, 1).concat(perfil.lotes.slice(0, -1))); // outra ordem de chegada
  await s2.req('PUT', '/historico', { versao: 1, sessoes: [mudada] });
  const e3 = (await json(s2.req('GET', '/historico/estado'))).corpo;
  for (const tipo of ['sessoes', 'versoes', 'medidas']) assert.deepEqual(e3.marcadores[tipo], e2.marcadores[tipo], tipo);
  await s.fechar(); await s2.fechar();
});

// ---------------------------------------------------------------------------
// B4. Modo do Hermes
// ---------------------------------------------------------------------------
test('/avaliar em modo agente sem provedor nunca cai no simulador; demo é explícito e marcado simulada:true', async () => {
  const pedido = { ...JSON.parse(readFileSync(new URL('./fixtures/semanal_pedido.json', import.meta.url), 'utf8')), avaliacaoId: 'aval_nova_0001' };
  const chamar = (s, p) => fetch(`${s.base}/avaliar`, {
    method: 'POST', headers: { ...H, 'Idempotency-Key': p.avaliacaoId }, body: JSON.stringify(p),
  });
  const s = await subir({ env: { HERMES_MODO: 'agente', AGENTE_URL: 'http://127.0.0.1:9' } });
  const r = await chamar(s, pedido);
  assert.equal(r.status, 502);
  assert.equal((await r.json()).erro, 'provedor_indisponivel');
  await s.fechar();
  const d = await subir({ env: { HERMES_MODO: 'mock' } });
  const rd = await chamar(d, pedido);
  assert.equal(rd.status, 200);
  const jd = await rd.json();
  assert.equal(jd.simulada, true); assert.equal(jd.demonstracao, true);
  await d.fechar();
  // configuração: HERMES_MODO é obrigatório; "demo" é o único jeito de ligar o simulador
  assert.throws(() => prepararAmbiente({ API_TOKENS: `a:${TOKEN}` }), /HERMES_MODO/);
  assert.equal(prepararAmbiente({ HERMES_MODO: 'demo' }).env.HERMES_MODO, 'mock');
  assert.equal(prepararAmbiente({ HERMES_MODO: 'agente' }).env.HERMES_MODO, 'agente');
  assert.equal(prepararAmbiente({ HERMES_MODO: 'agente' }).extras.fusoIana, 'America/Sao_Paulo');
  assert.throws(() => prepararAmbiente({ HERMES_MODO: 'agente', FUSO_IANA: 'Marte/Olimpo' }), /FUSO_IANA/);
});

// ---------------------------------------------------------------------------
// B5/B9. Avaliação semanal: dados desatualizados e agenda por fuso
// ---------------------------------------------------------------------------
test('avaliação semanal: registra o último treino sincronizado, espera o treino declarado e avisa quando vai sem ele; texto genérico', async () => {
  let t = FIM_MS - 4 * DIA;
  const avisos = [];
  let chamadas = 0;
  const config = configDe({}, { fusoIana: 'America/Sao_Paulo' });
  const base = criarHermes(config);
  const hermes = async (p, o) => { chamadas++; return base(p, o); };
  const s = await subir({ extras: { fusoIana: 'America/Sao_Paulo' }, agora: () => t, hermes, notificar: async (u, x) => { avisos.push(x); return true; } });
  const lotes = structuredClone(perfil.lotes);
  lotes.at(-1).declarado = { sessoes: perfil.sessoes.length + 1, ultimoTreinoMs: FIM_MS - 3600_000 };
  await s.enviar(lotes);
  const auto = s.app.automatico;
  t = FIM_MS + 60_000; // domingo 18h01 em São Paulo
  assert.equal(auto.chaveAgenda(t, 'teste'), '2026-12-13');
  const r1 = await auto.agendar('teste');
  assert.equal(r1.estado, 'aguardando_dados');
  assert.equal(chamadas, 0, 'não gasta modelo com número que vai mudar');
  assert.deepEqual(avisos, [TEXTO_SINCRONIZAR]);
  t = FIM_MS + 25 * 3600_000; // passou a espera de 24 h: segue com o que tem e avisa
  const r2 = await auto.agendar('teste');
  assert.equal(r2.estado, 'pronto', JSON.stringify(r2));
  assert.equal(chamadas, 1);
  assert.equal(avisos.at(-1), TEXTO_AVALIACAO_PRONTA);
  assert.ok(avisos.every((x) => !/\d/.test(x)), 'nenhum aviso carrega número, exercício ou resumo');
  const { itens } = (await json(s.req('GET', '/caixa'))).corpo;
  const item = itens[0];
  assert.equal(item.ultimoTreinoSincronizado, '2026-12-11');
  assert.equal(item.aviso, 'dados_desatualizados');
  assert.equal(item.defasagem.sessoesFaltando, 1);
  assert.equal(item.simulada, true, 'modo demo: a avaliação é marcada como simulada');
  // todas as fichas juntas, num único pedido
  assert.equal(item.pedido.tipo, 'semanal');
  assert.equal(item.pedido.fichas.length, 4);
  await s.fechar();
});

test('agenda: domingo 18h America/Sao_Paulo, configurável por fuso IANA, independente do celular', async () => {
  const dom1759 = Date.UTC(2026, 11, 13, 20, 59); const dom1800 = Date.UTC(2026, 11, 13, 21, 0);
  const s = await subir({ extras: { fusoIana: 'America/Sao_Paulo' }, agora: () => Date.UTC(2026, 11, 9, 12, 0) });
  await s.enviar();
  const auto = s.app.automatico;
  assert.equal(auto.chaveAgenda(dom1759, 'teste'), '2026-12-06');
  assert.equal(auto.chaveAgenda(dom1800, 'teste'), '2026-12-13');
  assert.equal(auto.proxima('teste'), '2026-12-13T21:00:00.000Z');
  // o usuário muda dia/hora/fuso pelo /automatico/config; o servidor passa a agendar assim
  const c = await json(s.req('PUT', '/automatico/config', { diaSemana: 3, hora: 20, fuso: 'Asia/Tokyo' }));
  assert.equal(c.status, 200);
  assert.equal(auto.proxima('teste'), '2026-12-16T11:00:00.000Z'); // quarta 20h em Tóquio (UTC+9); a de 9/12 (11:00Z) já passou
  // horário de verão: Nova York, domingo 18h depois do fim do horário de verão (1/11/2026)
  assert.equal(new Date(proximaOcorrencia(Date.UTC(2026, 10, 1, 0), { diaSemana: 0, hora: 18 }, { fusoIana: 'America/New_York' })).toISOString(), '2026-11-01T23:00:00.000Z');
  assert.equal(new Date(proximaOcorrencia(Date.UTC(2026, 9, 25, 0), { diaSemana: 0, hora: 18 }, { fusoIana: 'America/New_York' })).toISOString(), '2026-10-25T22:00:00.000Z');
  await s.fechar();
});

// ---------------------------------------------------------------------------
// B6. Configuração versionada
// ---------------------------------------------------------------------------
test('/automatico/config é versionado: revisão, atualizadoEm, conflito 409 e config efetiva', async () => {
  let t = 5_000_000;
  const s = await subir({ agora: () => t });
  const ini = (await json(s.req('GET', '/status'))).corpo.config;
  assert.equal(ini.revisao, 0); assert.equal(ini.atualizadoEm, null);
  const p1 = await json(s.req('PUT', '/automatico/config', { revisaoAtiva: false }));
  assert.equal(p1.status, 200);
  assert.equal(p1.corpo.revisao, 1); assert.equal(p1.corpo.atualizadoEm, 5_000_000); assert.equal(p1.corpo.revisaoAtiva, false); assert.equal(p1.corpo.aplicado, true);
  assert.equal(p1.corpo.proximaAnalise, null, 'desligada: sem próxima análise');
  t = 6_000_000;
  // o app estava na revisão 0: perdeu a corrida -> nada é aplicado e recebe a configuração efetiva
  const velho = await json(s.req('PUT', '/automatico/config', { revisaoAtiva: true, baseRevisao: 0 }));
  assert.equal(velho.status, 409);
  assert.equal(velho.corpo.conflito, true); assert.equal(velho.corpo.aplicado, false);
  assert.equal(velho.corpo.revisaoAtiva, false); assert.equal(velho.corpo.revisao, 1);
  const ok = await json(s.req('PUT', '/automatico/config', { revisaoAtiva: true, baseRevisao: 1, hora: 19 }));
  assert.equal(ok.status, 200); assert.equal(ok.corpo.revisao, 2); assert.equal(ok.corpo.hora, 19); assert.equal(ok.corpo.atualizadoEm, 6_000_000);
  for (const ruim of [{}, { hora: 25 }, { diaSemana: 7 }, { fuso: 'Marte/Olimpo' }, { revisaoAtiva: 'sim' }, { baseRevisao: -1, hora: 1 }, { inventado: 1 }, { consentimentos: { nada: true } }]) {
    assert.equal((await s.req('PUT', '/automatico/config', ruim)).status, 422, JSON.stringify(ruim));
  }
  assert.equal((await json(s.req('GET', '/status'))).corpo.config.revisao, 2, 'pedidos inválidos não mudam a revisão');
  await s.fechar();
});

// ---------------------------------------------------------------------------
// B7. Consentimentos independentes
// ---------------------------------------------------------------------------
test('consentimentos independentes: revogar apaga e deixa de usar só aquele tipo', async () => {
  const s = await subir();
  await s.enviar();
  const estado = async () => (await json(s.req('GET', '/historico/estado'))).corpo;
  let e = await estado();
  assert.deepEqual(e.consentimentos, { historico: true, medidas: true, restricoes: false, avaliacaoSemanal: true });
  assert.equal(e.medidas, 6);
  // medidas: apaga só as medidas
  assert.equal((await s.req('PUT', '/automatico/config', { consentimentos: { medidas: false } })).status, 200);
  e = await estado();
  assert.equal(e.medidas, 0); assert.equal(e.sessoes, perfil.sessoes.length); assert.equal(e.consentimentos.medidas, false);
  assert.equal((await s.mcp('historico_de_medidas', { tipo: 'peso' })).dados.status, 'nao_autorizado');
  // reenviar medidas sem consentimento não as grava
  await s.req('PUT', '/historico', perfil.lotes[0]);
  assert.equal((await estado()).medidas, 0);
  // restrições: só entram com consentimento
  const rest = await json(s.req('PUT', '/historico', { versao: 1, sessoes: [], restricoes: ['joelho'] }));
  assert.ok(rest.corpo.rejeitados.planos.some((x) => x.motivo === 'sem_consentimento_restricoes'));
  assert.equal((await s.mcp('consultar_restricoes')).dados.status, 'nao_autorizado');
  await s.req('PUT', '/automatico/config', { baseRevisao: 1, consentimentos: { restricoes: true } });
  await s.req('PUT', '/historico', { versao: 1, sessoes: [], restricoes: ['joelho'] });
  assert.deepEqual((await s.mcp('consultar_restricoes')).dados.restricoes, ['joelho']);
  await s.req('PUT', '/automatico/config', { baseRevisao: 2, consentimentos: { restricoes: false } });
  assert.equal((await s.mcp('consultar_restricoes')).dados.status, 'nao_autorizado');
  // avaliação semanal: desliga a revisão sem apagar histórico
  await s.req('PUT', '/automatico/config', { baseRevisao: 3, consentimentos: { avaliacaoSemanal: false } });
  e = await estado();
  assert.equal(e.revisaoAtiva, false); assert.equal(e.sessoes, perfil.sessoes.length);
  const auto = await s.app.automatico.agendar('teste', { semana: '2026-12-20' });
  assert.equal(auto.motivo, 'revisao_desligada', JSON.stringify(auto));
  // histórico: apaga treino, fichas, recomendações, resumos e memória; novas sessões são rejeitadas
  assert.ok(s.app.historico.memoria.fatos('teste').length > 0);
  await s.req('PUT', '/automatico/config', { baseRevisao: 4, consentimentos: { historico: false } });
  e = await estado();
  assert.equal(e.sessoes, 0); assert.equal(e.versoes, 0); assert.equal(e.sugestoes, 0);
  assert.equal(s.app.historico.memoria.fatos('teste').length, 0);
  assert.equal(s.app.historico.memoria.recomendacoesDe('teste').length, 0);
  assert.equal(s.app.historico.memoria.resumosDe('teste', { tipo: 'semana' }).length, 0);
  const r = await json(s.req('PUT', '/historico', { versao: 1, sessoes: [perfil.sessoes[0]] }));
  assert.equal(r.corpo.rejeitados.sessoes[0].motivo, 'sem_consentimento_historico');
  assert.equal((await estado()).sessoes, 0);
  await s.fechar();
});

// ---------------------------------------------------------------------------
// C. Memória do Hermes
// ---------------------------------------------------------------------------
test('memória: ciclo das recomendações (aceita sem treino x treino sem alteração x alteração executada) e resultado observado', () => {
  const h = abrirHistorico(':memory:');
  for (const l of perfil.lotes) h.receber('u', l, FIM_MS);
  const recs = Object.fromEntries(h.memoria.recomendacoesDe('u', { limite: 20 }).map((r) => [r.id, r]));
  const ids = perfil.recomendacoes;
  const exec = recs[ids.resultadoObservado];
  assert.equal(exec.estado, 'resultado'); assert.equal(exec.situacao, 'alteracao_executada');
  assert.ok(exec.sessaoTesteId, 'ligada à sessão que testou a mudança');
  assert.ok(exec.aplicadaEm >= exec.decididaEm);
  assert.deepEqual(Object.keys(exec.resultado).filter((k) => ['veredito', 'variacaoPct', 'sessoesAntes', 'sessoesDepois'].includes(k)).sort(), ['sessoesAntes', 'sessoesDepois', 'variacaoPct', 'veredito']);
  assert.ok(['melhorou', 'manteve', 'piorou'].includes(exec.resultado.veredito));
  assert.equal(exec.resultado.sessoesDepois.length, 3);
  assert.equal(recs[ids.recusada].estado, 'recusada');
  assert.equal(recs[ids.treinoSemAlteracao].situacao, 'treino_sem_alteracao');
  assert.equal(recs[ids.treinoSemAlteracao].sessaoTesteId, null, 'treinou sem a mudança: não há sessão-teste');
  assert.equal(recs[ids.aceitaSemTreino].situacao, 'aceita_sem_treino');
  assert.equal(recs[ids.aceitaSemTreino].estado, 'aceita');
  // fatos: decisões do usuário, "não repetir" após recusa e o resultado calculado pelo servidor
  const chaves = h.memoria.fatos('u', { limite: 50 }).map((f) => f.chave);
  assert.ok(chaves.includes(`decisao:${ids.resultadoObservado}`));
  assert.ok(chaves.includes('nao_repetir:ajustar_series:ex_b2'));
  assert.ok(chaves.includes(`resultado:${ids.resultadoObservado}`));
  const nr = h.memoria.fatos('u', { tipo: 'preferencia' })[0];
  assert.equal(nr.fonte, 'decisao_do_usuario');
  assert.equal(h.memoria.fatos('u', { tipo: 'aprendizado' })[0].fonte, 'calculado_pelo_servidor');
  // um treino novo com a carga sugerida do leg press muda o ciclo da recomendação que estava "sem treino"
  const alvo = perfil.sugestoes.find((x) => x.id === ids.aceitaSemTreino).alteracao.cargaSugeridaKg;
  h.receber('u', {
    versao: 1, sessoes: [{
      id: 'sess_novo', fichaId: 'ficha_c', inicio: FIM_MS + DIA, fim: FIM_MS + DIA + 3e6, duracaoMs: 3e6, cargas: [], esforco: [],
      seriesRealizadas: [{ exercicioId: 'ex_c2', exercicioNome: 'LEG PRESS', serie: 1, repeticoes: 10, carga: alvo, meta: 12, motivo: 'pausa' }],
    }],
  }, FIM_MS + DIA);
  const depois = h.memoria.recomendacoesDe('u', { limite: 20 }).find((r) => r.id === ids.aceitaSemTreino);
  assert.equal(depois.situacao, 'alteracao_executada');
  assert.equal(depois.estado, 'aplicada');
});

test('memória: resumos semanais e de ciclo (6 semanas) determinísticos, deload e semanas com falta distintos', () => {
  const h = abrirHistorico(':memory:');
  for (const l of perfil.lotes) h.receber('u', l, FIM_MS);
  const g1 = h.memoria.garantirResumos('u', { ate: FIM_MS, fusoHoras: -3 });
  assert.equal(g1.semanas, 25); assert.equal(g1.ciclos, 4);
  const g2 = h.memoria.garantirResumos('u', { ate: FIM_MS, fusoHoras: -3 });
  assert.equal(g2.escritas, 0, 'idempotente: nada muda sem dado novo');
  const semanas = h.memoria.resumosDe('u', { tipo: 'semana', limite: 100 });
  assert.equal(semanas.length, 25);
  assert.equal(semanas[0].semanaInicio, '2026-06-15');
  assert.deepEqual(semanas.filter((s) => s.deload).map((s) => s.semanaInicio), ['2026-07-27', '2026-09-14', '2026-11-02']);
  const feitas = semanas.reduce((n, s) => n + s.sessoes, 0);
  assert.ok(feitas <= perfil.sessoes.length && feitas >= perfil.sessoes.length - 4, 'só a semana em curso fica fora');
  assert.ok(semanas.every((s) => s.volumePorMusculo !== undefined && s.aderencia));
  assert.equal(semanas[1].aderencia.diasPlanejados, 4);
  const w = semanas[1];
  assert.ok(w.exercicios.every((e) => e.volumeKg >= 0 && e.series > 0));
  const ciclos = h.memoria.resumosDe('u', { tipo: 'ciclo', limite: 10 });
  assert.equal(ciclos.length, 4);
  assert.equal(ciclos[0].semanas.length, 6);
  assert.deepEqual(ciclos[0].recomendacoes.resultados.map((r) => r.id), [perfil.recomendacoes.resultadoObservado]);
  const supino = ciclos[0].progressao.find((p) => p.exercicioId === 'ex_a1');
  assert.ok(supino && supino.cargaMaxFimKg >= supino.cargaMaxInicioKg, 'progressão do supino no 1º ciclo');
  assert.ok(ciclos[1].semanasDeDeload.includes('2026-07-27') || ciclos[0].semanasDeDeload.includes('2026-07-27'));
  // determinístico: outro banco com os mesmos dados gera exatamente o mesmo resumo
  const h2 = abrirHistorico(':memory:');
  for (const l of perfil.lotes) h2.receber('u', l, FIM_MS);
  h2.memoria.garantirResumos('u', { ate: FIM_MS, fusoHoras: -3 });
  assert.deepEqual(h2.memoria.resumosDe('u', { tipo: 'ciclo', limite: 10 }), ciclos);
  assert.deepEqual(h2.memoria.resumosDe('u', { tipo: 'semana', limite: 100 }), semanas);
});

test('memória sobrevive a reinício (banco em arquivo) e a migração v1 -> v2 não perde dados', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fp-mem-'));
  const arquivo = join(dir, 'h.sqlite');
  try {
    let h = abrirHistorico(arquivo);
    for (const l of perfil.lotes) h.receber('u', l, FIM_MS);
    h.memoria.garantirResumos('u', { ate: FIM_MS, fusoHoras: -3 });
    const fatos1 = h.memoria.fatos('u', { limite: 50 });
    const recs1 = h.memoria.recomendacoesDe('u', { limite: 50 });
    const sid = h.servidorId();
    h.fechar();

    h = abrirHistorico(arquivo); // "reinício"
    assert.equal(h.servidorId(), sid);
    assert.deepEqual(h.memoria.fatos('u', { limite: 50 }), fatos1);
    assert.deepEqual(h.memoria.recomendacoesDe('u', { limite: 50 }), recs1);
    assert.equal(h.memoria.resumosDe('u', { tipo: 'ciclo' }).length, 4);
    assert.equal(h.contar('u').sessoes, perfil.sessoes.length);
    h.fechar();

    // banco antigo (v1: sem as tabelas novas) é migrado sem apagar nada
    const db = new DatabaseSync(arquivo);
    db.exec('DROP TABLE conflitos; DROP TABLE recomendacoes; DROP TABLE resumos; DROP TABLE memoria; PRAGMA user_version = 1');
    db.close();
    h = abrirHistorico(arquivo);
    assert.equal(h.contar('u').sessoes, perfil.sessoes.length, 'dados antigos intactos');
    assert.equal(h.contar('u').sugestoes, perfil.sugestoes.length);
    h.receber('u', { versao: 1, sessoes: [] }, FIM_MS + 1); // recalcula o ciclo a partir das sugestões guardadas
    assert.equal(h.memoria.recomendacoesDe('u', { limite: 50 }).length, perfil.sugestoes.length);
    h.fechar();
    const v = new DatabaseSync(arquivo);
    assert.equal(v.prepare('PRAGMA user_version').get().user_version, VERSAO_ESQUEMA);
    v.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('gerador do perfil fictício é determinístico e realista', () => {
  const a = JSON.stringify(gerarPerfil({ seed: 7 })); const b = JSON.stringify(gerarPerfil({ seed: 7 }));
  assert.equal(a, b);
  assert.notEqual(a, JSON.stringify(gerarPerfil({ seed: 8 })));
  assert.equal(JSON.stringify(perfil), JSON.stringify(gerarPerfil()));
  assert.ok(perfil.sessoes.length > 70 && perfil.faltas.length > 5);
  assert.equal(perfil.medidas.length, 6);
  assert.ok(perfil.sessoes.every((s) => s.esforco.every((e) => ['0', '1', '2', '3'].includes(e.resposta))));
  assert.ok(new Set(perfil.sessoes.map((s) => s.fichaId)).size === 4, 'ABC e depois ABCD');
});

// ---------------------------------------------------------------------------
// C. Ferramentas de consulta com o perfil fictício (sem mandar tudo ao modelo)
// ---------------------------------------------------------------------------
test('ferramentas de consulta: desde o primeiro treino, paginadas e limitadas', async () => {
  const s = await subir({ agora: () => FIM_MS });
  await s.enviar();
  const dia = (ms) => new Date(ms - 3 * 3600_000).toISOString().slice(0, 10);
  const sem = (await s.mcp('desempenho_do_exercicio', { exercicio: 'supino reto' })).dados;
  assert.equal(sem.encontrado, true);
  assert.equal(sem.primeiraData, dia(perfil.sessoes.find((x) => x.seriesRealizadas.some((y) => y.exercicioId === 'ex_a1')).inicio));
  assert.ok(sem.totalItens >= 20 && sem.itens.length === 12 && sem.temMais, 'semanas: 12 por página, não o histórico inteiro');
  assert.ok(sem.itens[0].cargaMaxKg > 0 && sem.itens[0].volumeKg > 0 && sem.itens[0].e1rmKg > 0);
  const p2 = (await s.mcp('desempenho_do_exercicio', { exercicio: 'ex_a1', pagina: 1 })).dados;
  assert.ok(p2.itens[0].semanaInicio > sem.itens.at(-1).semanaInicio, 'páginas do mais antigo para o mais novo');
  const sess = (await s.mcp('desempenho_do_exercicio', { exercicio: 'ex_a1', agrupar: 'sessao', limite: 5 })).dados;
  assert.equal(sess.itens.length, 5);
  assert.ok(sess.itens[0].seriesDetalhe.length >= 3 && sess.itens[0].rirUltimaSerie !== undefined);
  const recorte = (await s.mcp('desempenho_do_exercicio', { exercicio: 'ex_a1', desde: '2026-09-01', ate: '2026-09-30', agrupar: 'sessao' })).dados;
  assert.ok(recorte.itens.length > 0 && recorte.itens.every((x) => x.data >= '2026-09-01' && x.data <= '2026-09-30'));
  // fichas atuais e anteriores
  const f = (await s.mcp('fichas_e_versoes')).dados;
  const a = f.fichas.find((x) => x.fichaId === 'ficha_a');
  assert.equal(a.totalVersoes, 2);
  assert.ok(a.exercicios.some((e) => e.nome === 'CRUZAMENTO DE CABOS') && !a.exercicios.some((e) => e.nome === 'CRUCIFIXO'));
  assert.equal(a.versoesAnteriores.length, 1);
  assert.equal(f.fichas.find((x) => x.fichaId === 'ficha_d').totalVersoes, 1);
  const so = (await s.mcp('fichas_e_versoes', { fichaId: 'ficha_a' })).dados;
  assert.equal(so.fichas.length, 1);
  // volume e frequência por grupo
  const vol = (await s.mcp('volume_por_musculo', { musculo: 'peito', limite: 4 })).dados;
  assert.equal(vol.semanas.length, 4);
  assert.ok(vol.semanas.every((x) => typeof x.series.direto === 'number' && typeof x.diasComTreino === 'number'));
  // resumos, recomendações, memória e medidas
  assert.equal((await s.mcp('resumos_semanais_e_ciclos', { tipo: 'ciclo', limite: 4 })).dados.total, 4);
  const sm = (await s.mcp('resumos_semanais_e_ciclos', { tipo: 'semana' })).dados;
  assert.equal(sm.resumos.length, 6);
  const rr = (await s.mcp('resultado_das_recomendacoes', { estado: 'resultado' })).dados;
  assert.equal(rr.total, 1);
  assert.ok(rr.recomendacoes[0].sessaoQueTestouAMudanca && rr.recomendacoes[0].resultadoObservado.veredito);
  const todas = (await s.mcp('resultado_das_recomendacoes', {})).dados;
  assert.deepEqual(todas.recomendacoes.map((x) => x.situacao ?? 'recusada').sort(), ['aceita_sem_treino', 'alteracao_executada', 'recusada', 'treino_sem_alteracao']);
  assert.ok((await s.mcp('consultar_memoria', { tipo: 'preferencia' })).dados.fatos.length === 1);
  const pesos = (await s.mcp('historico_de_medidas', { tipo: 'peso' })).dados;
  assert.equal(pesos.status, 'ok'); assert.equal(pesos.pontos.length, 6);
  // o limite de tamanho de uma resposta nunca é estourado
  for (const [nome, args] of [['resumo_do_periodo', { semanas: 26 }], ['volume_por_musculo', { limite: 52 }], ['resumos_semanais_e_ciclos', { tipo: 'semana', limite: 26 }]]) {
    const r = await fetch(`${s.baseInterna}/mcp`, {
      method: 'POST', headers: { Authorization: `Bearer ${TOKEN_AGENTE}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: nome, arguments: args } }),
    });
    assert.ok((await r.json()).result.content[0].text.length <= 24_000, nome);
  }
  await s.fechar();
});

test('ferramentas respeitam o instante da revisão: nada de depois entra nos resumos nem nas recomendações', async () => {
  const s = await subir();
  await s.enviar();
  const antes = Date.UTC(2026, 8, 1); // 1/9/2026: a recomendação r1 (semana 6) é de 25/7, as demais são depois
  const cons = s.app.historico;
  const { criarConsultas } = await import('../src/consultas.js');
  const c = criarConsultas({ historico: cons, config: s.config });
  const r = c.executar('teste', 'resultado_das_recomendacoes', {}, antes).dados;
  assert.deepEqual(r.recomendacoes.map((x) => x.id).sort(), [perfil.recomendacoes.recusada, perfil.recomendacoes.resultadoObservado].sort());
  assert.ok(r.recomendacoes.every((x) => x.criadaEm <= '2026-09-01'));
  const sem = c.executar('teste', 'resumos_semanais_e_ciclos', { tipo: 'semana', limite: 26 }, antes).dados;
  assert.ok(sem.resumos.every((x) => x.semanaFim <= '2026-09-01'));
  await s.fechar();
});

// ---------------------------------------------------------------------------
// C. O servidor IMPÕE as regras do personal (fora do prompt)
// ---------------------------------------------------------------------------
test('validar impõe: no máximo 3 ações, evidência que existe nos dados, nenhuma alteração automática', () => {
  const h = abrirHistorico(':memory:');
  for (const l of perfil.lotes) h.receber('u', l, FIM_MS);
  const pedido = h.montarPedido('u', { avaliacaoId: 'aval_perfil_0001', agora: FIM_MS, fusoHoras: -3 });
  const base = () => { const r = responderMock(pedido); delete r.demonstracao; return r; };
  assert.doesNotThrow(() => validarResposta(base(), pedido));
  // 6 semanas sem revisar a divisão: o servidor EXIGE a ação revisar_divisao (não depende do prompt)
  assert.equal(pedido.revisaoDivisao.devida, true);
  const semRevisar = base(); semRevisar.sugestoes = semRevisar.sugestoes.filter((x) => x.acao !== 'revisar_divisao');
  assert.throws(() => validarResposta(semRevisar, pedido), (e) => e instanceof Invalido && /revisar_divisao/.test(e.message));
  // "manter" é válido quando a revisão da divisão não está devida
  const recente = structuredClone(perfil.lotes); recente[0].ultimaRevisaoDivisaoMs = FIM_MS - 7 * DIA;
  const h2 = abrirHistorico(':memory:');
  for (const l of recente) h2.receber('u', l, FIM_MS);
  const pedido2 = h2.montarPedido('u', { avaliacaoId: 'aval_perfil_0002', agora: FIM_MS, fusoHoras: -3 });
  assert.equal(pedido2.revisaoDivisao.devida, false);
  const manter = responderMock(pedido2); delete manter.demonstracao;
  manter.sugestoes = []; manter.recomendacao = 'manter';
  assert.doesNotThrow(() => validarResposta(manter, pedido2));
  // mais de 3 ações
  const quatro = base(); const molde = quatro.sugestoes[0];
  quatro.sugestoes = [0, 1, 2, 3].map((i) => ({ ...structuredClone(molde), id: `s${i}` }));
  assert.throws(() => validarResposta(quatro, pedido), (e) => e instanceof Invalido && /no máximo 3/.test(e.message));
  // evidência que não existe nos dados
  const inventada = base();
  inventada.sugestoes[0].evidencia = [{ sessaoId: 'sessao_que_nao_existe', exercicioId: inventada.sugestoes[0].evidencia?.[0]?.exercicioId ?? 'ex_a1', texto: 'Algo.' }];
  assert.throws(() => validarResposta(inventada, pedido), Invalido);
  // carga/reps inventadas na evidência de uma sessão real
  const numeros = base();
  const ev = numeros.sugestoes[0].evidencia?.[0];
  if (ev) { ev.texto = 'Fez 999 repetições com 777 kg.'; assert.throws(() => validarResposta(numeros, pedido), Invalido); }
  // a IA nunca aplica: qualquer chave de aplicação é recusada, no topo ou na sugestão
  for (const k of ['aplicar', 'aplicado', 'autoAplicar']) {
    const a = base(); a[k] = true;
    assert.throws(() => validarResposta(a, pedido), (e) => e instanceof Invalido && /só sugerir/.test(e.message), k);
    const b = base(); b.sugestoes[0][k] = true;
    assert.throws(() => validarResposta(b, pedido), (e) => e instanceof Invalido && /só sugerir/.test(e.message), `sugestão.${k}`);
  }
});


test('coleção inválida não apaga medidas nem planos; reenvio antigo não reativa consentimento', () => {
  const h = abrirHistorico();
  try {
    for (const l of perfil.lotes) h.receber('teste', l);
    const lote = structuredClone(perfil.lotes.find(l => l.medidas));
    const antes = h.estadoPublico('teste', { detalhe: true });
    lote.medidas[0].data = 'invalida';
    lote.planos = [];
    const r = h.receber('teste', lote);
    assert.equal(r.rejeitados.medidas.length, 1);
    assert.equal(r.confirmados.resto, false);
    assert.deepEqual(h.estadoPublico('teste', { detalhe: true }).ids.medidas, antes.ids.medidas);
    const rev = h.configEfetiva('teste').revisao;
    h.atualizarConfig('teste', { baseRevisao: rev, consentimentos: { medidas: false } });
    h.receber('teste', { versao: 1, consentimentos: { medidas: true } });
    assert.equal(h.consentimentos('teste').medidas, false);
    assert.equal(h.atualizarConfig('teste', { consentimentos: { medidas: true } }).conflito, true);
    assert.equal(h.estadoPublico('teste').medidas, 0);
  } finally { h.fechar(); }
});
