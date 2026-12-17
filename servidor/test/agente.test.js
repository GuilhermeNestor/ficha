// Sincronização completa, ferramentas do Hermes (MCP), chat, ciclo das sugestões e
// revisão semanal pelo agente. O "agente" aqui é um servidor HTTP falso que fala o
// formato /v1/responses e CHAMA DE VERDADE as ferramentas pelo /mcp (JSON-RPC por HTTP).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { lerConfig } from '../src/config.js';
import { criarLog } from '../src/log.js';
import { criarHermes, ErroProvedor } from '../src/hermes.js';
import { criarApp } from '../src/app.js';
import { responderMock } from '../src/mock.js';
import { validarResposta } from '../src/validar.js';

const TOKEN = 'token-de-teste-com-mais-de-24-caracteres';
const TOKEN_AGENTE = 'token-do-agente-com-mais-de-24-caracteres';
const fx = (n) => JSON.parse(readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8'));
const lotes = () => fx('historico_lotes.json');
const H = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

const WED = Date.UTC(2026, 10, 25, 12, 0);
const SUN = Date.UTC(2026, 10, 29, 18, 30);
const TER = Date.UTC(2026, 11, 1, 10, 0); // terça: o PC ligou atrasado
const SUN2 = Date.UTC(2026, 11, 6, 18, 30);

async function subir({ env = {}, agora, hermes, notificar = async () => true, fetchAgente } = {}) {
  const config = lerConfig({
    ARQUIVO_USO: '', ARQUIVO_SNAPSHOTS: '', ARQUIVO_CAIXA: '', ARQUIVO_HISTORICO: '',
    FUSO_HORAS: '0', AGENDA_ATIVA: '0',
    API_TOKENS: `teste:${TOKEN}`, AGENTE_TOKENS: `teste:${TOKEN_AGENTE}`,
    HERMES_MODO: 'mock', ...env,
  });
  const linhas = [];
  const app = criarApp({
    config, hermes: hermes ?? criarHermes(config), log: criarLog((l) => linhas.push(l)),
    ...(agora ? { agora } : {}), notificar,
  });
  const portas = await app.escutar();
  const porta = portas.interna; // /mcp vive na socket interna
  const base = `http://127.0.0.1:${portas.publica}`;
  const baseInterna = `http://127.0.0.1:${portas.interna}`;
  const req = (metodo, caminho, corpo, headers = H) => fetch(`${base}${caminho}`, {
    method: metodo, headers, ...(corpo !== undefined ? { body: JSON.stringify(corpo) } : {}),
  });
  const enviar = async (ls = lotes()) => { let r; for (const l of ls) r = await req('PUT', '/historico', l); return r; };
  return {
    app, porta, base, baseInterna, req, enviar, linhas,
    mcp: (corpo, token = TOKEN_AGENTE, extra = {}) => fetch(`${baseInterna}/mcp`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...extra }, body: JSON.stringify(corpo),
    }),
    fechar: () => new Promise((r) => { app.close(r); app.closeAllConnections(); }),
  };
}

// ---- Hermes Agent falso (API /v1/responses) que usa as ferramentas pelo /mcp ----
async function agenteFalso(porta, { aoRevisar } = {}) {
  const pedidos = [];
  const chamarMcp = async (nome, args) => {
    const r = await fetch(`http://127.0.0.1:${porta}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN_AGENTE}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: nome, arguments: args } }),
    });
    const j = await r.json();
    return JSON.parse(j.result.content[0].text);
  };
  const srv = http.createServer(async (req, res) => {
    const partes = [];
    for await (const c of req) partes.push(c);
    const corpo = JSON.parse(Buffer.concat(partes).toString());
    pedidos.push({ auth: req.headers.authorization, corpo });
    let texto;
    if (corpo.input.startsWith('Revisão semanal')) {
      const pedido = JSON.parse(corpo.input.slice(corpo.input.indexOf('\n') + 1));
      const h = await chamarMcp('historico_do_exercicio', { exercicio: 'ex1', limite: 2, fpExecucao: corpo.instructions.match(/fpExecucao=([a-f0-9-]+)/)?.[1] });
      const resp = aoRevisar ? aoRevisar(pedido, h) : (() => {
        const r = responderMock(pedido);
        delete r.demonstracao;
        r.sugestoes[0].evidencia = [{ sessaoId: h.primeiraSessao.sessaoId, exercicioId: 'ex1', texto: 'Primeira sessão registrada, vinda da consulta de histórico.' }];
        return r;
      })();
      texto = JSON.stringify(resp);
    } else {
      const r = await chamarMcp('historico_do_exercicio', { exercicio: 'SUPINO RETO', limite: 2, fpExecucao: corpo.instructions.match(/fpExecucao=([a-f0-9-]+)/)?.[1] });
      texto = `Pelas ferramentas: ${r.totalSessoes} sessões de supino; primeira em ${r.primeiraSessao.data} (${r.primeiraSessao.sessaoId}).`;
    }
    const corpoResp = JSON.stringify({ output: [{ type: 'message', content: [{ type: 'output_text', text: texto }] }], usage: { input_tokens: 1200, output_tokens: 300 } });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(corpoResp);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { pedidos, url: `http://127.0.0.1:${srv.address().port}`, fechar: () => new Promise((r) => { srv.close(r); srv.closeAllConnections(); }) };
}

async function esperar(fn, ms = 4000) {
  const ini = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - ini > ms) throw new Error('tempo esgotado');
    await new Promise((r) => setTimeout(r, 25));
  }
}

// ---------------------------------------------------------------------------
// 1. Sincronização
// ---------------------------------------------------------------------------
test('sync: o servidor confirma cada registro recebido e tem identidade própria', async () => {
  const s = await subir();
  const antes = await (await s.req('GET', '/historico/estado')).json();
  assert.match(antes.servidorId, /^srv_/);
  assert.equal(antes.enviadoEm, null);
  const r = await (await s.req('PUT', '/historico', lotes()[0])).json();
  assert.equal(r.servidorId, antes.servidorId);
  assert.deepEqual(r.confirmados.sessoes, lotes()[0].sessoes.map((x) => x.id));
  assert.deepEqual(r.confirmados.versoes, lotes()[0].fichasVersoes.map((x) => `${x.fichaId}:${x.desde}`));
  assert.equal(r.confirmados.resto, true);
  const n1 = s.app.historico.contar('teste');
  await s.req('PUT', '/historico', lotes()[0]); // reenvio do mesmo treino: não duplica
  assert.deepEqual(s.app.historico.contar('teste'), n1);
  const dep = await (await s.req('GET', '/historico/estado')).json();
  assert.equal(dep.servidorId, antes.servidorId);
  assert.equal(dep.sessoes, n1.sessoes);
  assert.equal((await fetch(`${s.base}/historico/estado`)).status, 401);
  await s.fechar();
});

test('sync: sugestões e decisões chegam; o ciclo só passa a "treinou" com treino DEPOIS da mudança', async () => {
  const s = await subir();
  await s.enviar();
  const sug = {
    id: 'av1:s1', avaliacaoId: 'av1', avaliacaoTipo: 'semanal', criadoEm: Date.UTC(2026, 10, 22), estado: 'pendente', decididoEm: null,
    acao: 'sugerir_carga', exercicioId: 'ex1', fichaId: 'fa', titulo: 'Subir a carga do supino',
    motivo: 'Todas as séries no topo da faixa.', confianca: 'media',
    evidencia: [{ sessaoId: 'r3', exercicioId: 'ex1', texto: 'Sessão r3.' }],
    alteracao: { cargaAtualKg: 42, cargaSugeridaKg: 44 },
  };
  const put = (g) => s.req('PUT', '/historico', { versao: 1, sessoes: [], sugestoes: [g] });
  const r0 = await put(sug);
  assert.equal(r0.status, 200, JSON.stringify(await r0.clone().json()));
  let r = await r0.json();
  assert.deepEqual(r.confirmados.sugestoes, ['av1:s1']);
  const ciclo = async () => (await consultar(s, 'consultar_recomendacoes', { estado: 'todas' })).recomendacoes[0];
  assert.equal((await ciclo()).ciclo, 'pendente');

  // aceita ANTES de existir treino com a mudança: r4 (24/11) é anterior à decisão (25/11 12h)
  r = await (await put({ ...sug, estado: 'aceita', decididoEm: WED })).json();
  assert.equal(r.confirmados.sugestoes.length, 1);
  let c = await ciclo();
  assert.equal(c.ciclo, 'aceita_sem_treino', 'aceitar não é treinar: treinos anteriores à decisão não contam');
  assert.deepEqual(c.treinosDepoisDaMudanca.filter((t) => t.sessaoId === 'r4'), []);

  // chega um treino DEPOIS, ainda com a carga antiga -> vinculado, mas não seguiu
  const treino = (id, inicio, carga) => ({
    id, fichaId: 'fa', inicio, fim: inicio + 3_000_000, duracaoMs: 3_000_000, cargas: [], esforco: [],
    seriesRealizadas: [{ exercicioId: 'ex1', exercicioNome: 'SUPINO RETO', serie: 1, repeticoes: 12, carga, meta: 12, motivo: 'meta' }],
  });
  await s.req('PUT', '/historico', { versao: 1, sessoes: [treino('t_a', Date.UTC(2026, 10, 26, 10), 42)] });
  c = await ciclo();
  assert.equal(c.ciclo, 'aceita_treinou_sem_seguir');
  assert.equal(c.treinosDepoisDaMudanca[0].sessaoId, 't_a');

  // depois treina com a carga nova -> "aceita_e_treinou"; reenviar não duplica vínculos
  await s.req('PUT', '/historico', { versao: 1, sessoes: [treino('t_b', Date.UTC(2026, 10, 28, 10), 44)] });
  await s.req('PUT', '/historico', { versao: 1, sessoes: [treino('t_b', Date.UTC(2026, 10, 28, 10), 44)] });
  c = await ciclo();
  assert.equal(c.ciclo, 'aceita_e_treinou');
  assert.equal(c.treinosDepoisDaMudanca.length, 2);
  assert.equal(c.treinosDepoisDaMudanca.find((t) => t.sessaoId === 't_b').aderencia, 'seguiu');
  assert.equal(c.motivo, 'Todas as séries no topo da faixa.');
  assert.equal(c.evidencia[0].sessaoId, 'r3');

  // ignorada / inválida
  assert.equal((await put({ ...sug, id: 'av1:s2', estado: 'ignorada', decididoEm: WED })).status, 200);
  // registro inválido: só ele é rejeitado (com o motivo); não entra nos confirmados
  const rj = await (await put({ ...sug, id: 'av1:s3', estado: 'inventado' })).json();
  assert.deepEqual(rj.confirmados.sugestoes, []);
  assert.equal(rj.rejeitados.sugestoes[0].id, 'av1:s3');
  assert.match(rj.rejeitados.sugestoes[0].motivo, /estado/);
  await s.fechar();
});

async function consultar(s, nome, args = {}) {
  const r = await s.mcp({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: nome, arguments: args } });
  const j = await r.json();
  assert.equal(j.result.isError, false, JSON.stringify(j));
  return JSON.parse(j.result.content[0].text);
}

// ---------------------------------------------------------------------------
// 2. Ferramentas (MCP)
// ---------------------------------------------------------------------------
test('MCP: autenticação própria, só POST, sem origem de navegador, protocolo básico', async () => {
  const s = await subir();
  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } };
  assert.equal((await s.mcp(init, 'token-errado-com-mais-de-24-caracteres')).status, 401);
  assert.equal((await s.mcp(init, TOKEN)).status, 401, 'o token do app não abre o /mcp');
  assert.equal((await s.mcp(init, TOKEN_AGENTE, { Origin: 'http://evil.example' })).status, 403);
  assert.equal((await fetch(`${s.baseInterna}/mcp`, { headers: { Authorization: `Bearer ${TOKEN_AGENTE}` } })).status, 405);
  const j = await (await s.mcp(init)).json();
  assert.equal(j.result.protocolVersion, '2025-03-26');
  assert.ok(j.result.capabilities.tools);
  assert.equal((await s.mcp({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  const lista = await (await s.mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
  assert.deepEqual(lista.result.tools.map((t) => t.name),
    ['resumo_do_periodo', 'historico_do_exercicio', 'historico_de_medidas', 'consultar_recomendacoes',
      'desempenho_do_exercicio', 'fichas_e_versoes', 'volume_por_musculo', 'resumos_semanais_e_ciclos',
      'resultado_das_recomendacoes', 'consultar_memoria', 'consultar_restricoes']);
  assert.ok(lista.result.tools.every((t) => t.inputSchema.type === 'object'));
  const desconhecido = await (await s.mcp({ jsonrpc: '2.0', id: 3, method: 'foo/bar' })).json();
  assert.equal(desconhecido.error.code, -32601);
  const lote = await (await s.mcp([{ jsonrpc: '2.0', id: 4, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/x' }])).json();
  assert.equal(lote.length, 1);
  // o token do agente não serve para as rotas do app
  assert.equal((await fetch(`${s.base}/historico/estado`, { headers: { Authorization: `Bearer ${TOKEN_AGENTE}` } })).status, 401);
  await s.fechar();
});

test('ferramentas: "como meu supino evoluiu desde o início?" — primeira sessão e recentes, com datas, valores e IDs', async () => {
  const s = await subir({ agora: () => SUN });
  await s.enviar();
  const h = await consultar(s, 'historico_do_exercicio', { exercicio: 'supino reto', limite: 2 });
  assert.equal(h.encontrado, true);
  assert.equal(h.primeiraSessao.sessaoId, 'r_velho');
  assert.equal(h.primeiraSessao.data, '2026-09-01');
  assert.ok(h.primeiraSessao.series.length > 0 && 'reps' in h.primeiraSessao.series[0] && 'cargaKg' in h.primeiraSessao.series[0]);
  assert.equal(h.sessoes.at(-1).sessaoId, 'r7', 'a mais recente de ex1');
  assert.ok(h.totalSessoes >= 5);
  assert.ok(h.sessoes.length <= 3, 'primeira + 2 recentes: não manda o banco inteiro');
  assert.equal(h.dadosSincronizadosAte, '2026-11-25');
  // o que a ficha previa NAQUELE dia
  const antiga = h.sessoes.find((x) => x.sessaoId === 'r4');
  assert.equal(antiga.planejadoNoDia.series, 4);
  assert.equal(antiga.planejadoNoDia.fichaVigenteDesde, '2026-11-15');
  // por ID também; inexistente não inventa
  assert.equal((await consultar(s, 'historico_do_exercicio', { exercicio: 'ex1' })).encontrado, true);
  const nada = await consultar(s, 'historico_do_exercicio', { exercicio: 'LEVANTAMENTO TERRA' });
  assert.equal(nada.encontrado, false);
  // desde: corta recentes, mantém a primeira
  const recorte = await consultar(s, 'historico_do_exercicio', { exercicio: 'ex1', desde: '2026-11-20' });
  assert.deepEqual(recorte.sessoes.map((x) => x.sessaoId), ['r_velho', 'r4']);

  const r = await consultar(s, 'resumo_do_periodo', { semanas: 2 });
  assert.equal(r.periodo.semanas, 2);
  assert.ok(r.sessoes.every((x) => x.sessaoId && x.data && x.fichaId));
  assert.ok(r.sessoes.every((x) => x.data >= '2026-11-16'));
  assert.equal(r.volumeSemanalPorMusculo.status !== undefined, true);
  assert.equal(r.dadosSincronizadosAte, '2026-11-25');

  const m = await consultar(s, 'historico_de_medidas', { tipo: 'peso' });
  assert.equal(m.status, 'ok');
  assert.ok(m.pontos.every((p) => p.data && typeof p.valor === 'number'));
  assert.ok(m.tendencia && m.tendencia.variacao !== undefined);

  // erros de uso viram resultado com isError (o agente corrige), nunca estouram
  const ruim = await (await s.mcp({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'historico_de_medidas', arguments: { tipo: 'altura' } } })).json();
  assert.equal(ruim.result.isError, true);
  const sem = await (await s.mcp({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'apagar_tudo', arguments: {} } })).json();
  assert.equal(sem.result.isError, true);
  await s.fechar();
});

test('ferramentas: medidas não autorizadas não são devolvidas; nada privado existe no banco do servidor', async () => {
  const s = await subir();
  await s.enviar();
  const ultimo = lotes().at(-1);
  await s.req('PUT', '/historico', { versao: 1, sessoes: [], fichasAtivas: ultimo.fichasAtivas, planos: [], medidasAutorizadas: false, medidas: [] });
  const m = await consultar(s, 'historico_de_medidas', { tipo: 'peso' });
  assert.equal(m.status, 'nao_autorizado');
  const tudo = JSON.stringify([
    await consultar(s, 'resumo_do_periodo', {}),
    await consultar(s, 'historico_do_exercicio', { exercicio: 'ex1' }),
    await consultar(s, 'consultar_recomendacoes', {}),
  ]);
  for (const proibido of ['nascimento', 'observacoes', 'fotos', 'Guilherme', 'dor no ombro']) assert.ok(!tudo.includes(proibido), proibido);
  await s.fechar();
});

// ---------------------------------------------------------------------------
// 3. Chat da aba Personal
// ---------------------------------------------------------------------------
test('chat sem agente conectado: modo demonstração, idempotente, com histórico', async () => {
  const s = await subir();
  await s.enviar();
  const id = 'msg_teste_0001';
  const r = await s.req('POST', '/chat', { id, mensagem: 'Como foi meu SUPINO RETO?' });
  assert.equal(r.status, 202);
  const resp = await r.json();
  assert.equal(resp.id, `${id}_r`);
  const lista = await esperar(async () => {
    const j = await (await s.req('GET', '/chat')).json();
    return j.mensagens.find((m) => m.id === `${id}_r`)?.estado !== 'processando' ? j : null;
  });
  assert.equal(lista.agente, 'demonstracao');
  const resposta = lista.mensagens.find((m) => m.id === `${id}_r`);
  assert.equal(resposta.estado, 'demonstracao');
  assert.match(resposta.texto, /Modo demonstração/);
  assert.match(resposta.texto, /r_velho/);
  // mesmo envio repetido (rede ruim): não duplica
  assert.equal((await (await s.req('POST', '/chat', { id, mensagem: 'Como foi meu SUPINO RETO?' })).json()).repetido, true);
  assert.equal((await (await s.req('GET', '/chat')).json()).mensagens.length, 2);
  assert.equal((await s.req('POST', '/chat', { id: 'curto', mensagem: 'x' })).status, 422);
  assert.equal((await s.req('POST', '/chat', { id: 'msg_vazia_0001', mensagem: '   ' })).status, 422);
  assert.equal((await fetch(`${s.base}/chat`)).status, 401);
  await s.fechar();
});

test('chat com o agente: conversa vinculada ao usuário, o agente usa as ferramentas e a resposta volta', async () => {
  // Montagem correta: servidor e agente se conhecem (agente precisa da porta do servidor; servidor, a do agente)
  const placar = await subirComAgente();
  await placar.s.enviar();
  const id = 'msg_agente_0001';
  assert.equal((await placar.s.req('POST', '/chat', { id, mensagem: 'a troca por halteres funcionou?' })).status, 202);
  const j = await esperar(async () => {
    const x = await (await placar.s.req('GET', '/chat')).json();
    return x.mensagens.find((m) => m.id === `${id}_r`)?.estado === 'pronta' ? x : null;
  });
  assert.equal(j.agente, 'conectado');
  const texto = j.mensagens.find((m) => m.id === `${id}_r`).texto;
  assert.match(texto, /r_velho/, 'a resposta usa o que as ferramentas devolveram');
  const chamada = placar.ag.pedidos[0];
  assert.equal(chamada.auth, 'Bearer chave-do-agente-1234567890');
  assert.equal(chamada.corpo.conversation, 'ficha-teste', 'a conversa é vinculada ao usuário');
  assert.equal(chamada.corpo.input, 'a troca por halteres funcionou?');
  assert.match(chamada.corpo.instructions, /POR QUE vocês decidiram/);
  assert.ok(placar.s.linhas.map((l) => JSON.parse(l)).some((l) => l.evento === 'ferramenta' && l.ferramenta === 'historico_do_exercicio'));
  // tokens do agente entram no limite de gasto
  const uso = await (await placar.s.req('GET', '/uso')).json();
  assert.equal(uso.hoje.entrada, 1200);
  // log sem conteúdo
  const logs = JSON.stringify(placar.s.linhas);
  assert.ok(!logs.includes('halteres') && !logs.includes('r_velho'));
  await placar.fechar();
});

/** Sobe servidor e agente falso ligados um ao outro (portas conhecidas antes de configurar). */
async function subirComAgente({ env = {}, agora, aoRevisar, hermes } = {}) {
  // 1) servidor provisório só para reservar a porta
  const reserva = http.createServer(); await new Promise((r) => reserva.listen(0, '127.0.0.1', r));
  const portaServidor = reserva.address().port; await new Promise((r) => reserva.close(r));
  const portaAgente = await (async () => { const t = http.createServer(); await new Promise((r) => t.listen(0, '127.0.0.1', r)); const p = t.address().port; await new Promise((r) => t.close(r)); return p; })();
  const portaInterna = await (async () => { const t = http.createServer(); await new Promise((r) => t.listen(0, '127.0.0.1', r)); const p = t.address().port; await new Promise((r) => t.close(r)); return p; })();
  const ag = await agenteFalsoEm(portaAgente, portaInterna, { aoRevisar });
  const config = lerConfig({
    ARQUIVO_USO: '', ARQUIVO_SNAPSHOTS: '', ARQUIVO_CAIXA: '', ARQUIVO_HISTORICO: '', FUSO_HORAS: '0', AGENDA_ATIVA: '0',
    API_TOKENS: `teste:${TOKEN}`, AGENTE_TOKENS: `teste:${TOKEN_AGENTE}`,
    HERMES_MODO: 'mock', AGENTE_URL: `http://127.0.0.1:${portaAgente}`, AGENTE_CHAVE: 'chave-do-agente-1234567890', ...env,
  });
  const linhas = [];
  const app = criarApp({
    config, hermes: hermes ?? criarHermes(config), log: criarLog((l) => linhas.push(l)), ...(agora ? { agora } : {}), notificar: async () => true,
  });
  await app.escutar({ porta: portaServidor, portaInterna });
  const base = `http://127.0.0.1:${portaServidor}`;
  const req = (metodo, caminho, corpo) => fetch(`${base}${caminho}`, { method: metodo, headers: H, ...(corpo !== undefined ? { body: JSON.stringify(corpo) } : {}) });
  const s = {
    app, base, porta: portaServidor, req, linhas,
    enviar: async (ls = lotes()) => { for (const l of ls) await req('PUT', '/historico', l); },
  };
  return { s, ag, fechar: async () => { await ag.fechar(); await new Promise((r) => { app.close(r); app.closeAllConnections(); }); } };
}

async function agenteFalsoEm(porta, portaServidor, opcoes) {
  const ag = await agenteFalso(portaServidor, opcoes);
  // o agenteFalso escolhe porta livre; recria na porta pedida
  await ag.fechar();
  const novo = await agenteFalsoNaPorta(porta, portaServidor, opcoes);
  return novo;
}
async function agenteFalsoNaPorta(porta, portaServidor, opcoes) {
  const orig = http.createServer;
  let primeiro = true;
  http.createServer = (...a) => { const s = orig(...a); const l = s.listen.bind(s); s.listen = (p, ...r) => l(primeiro ? (primeiro = false, porta) : p, ...r); return s; };
  try { return await agenteFalso(portaServidor, opcoes); } finally { http.createServer = orig; }
}

// ---------------------------------------------------------------------------
// 4. Revisão semanal pelo agente
// ---------------------------------------------------------------------------
test('revisão pelo agente: usa as ferramentas, cita a primeira sessão (fora da janela) e o relatório é validado', async () => {
  let t = WED;
  const p = await subirComAgente({ env: { HERMES_MODO: 'agente' }, agora: () => t });
  await p.s.enviar();
  t = SUN;
  const r = await p.s.app.automatico.agendar('teste', { semana: '2026-11-29' });
  assert.equal(r.estado, 'pronto');
  const { itens } = await (await p.s.req('GET', '/caixa')).json();
  assert.equal(itens.length, 1);
  const item = itens[0];
  assert.equal(item.dadosAte, '2026-11-25', 'o relatório diz até quando os dados estavam sincronizados');
  assert.equal(item.resposta.demonstracao, false);
  const ev = item.resposta.sugestoes[0].evidencia[0];
  assert.equal(ev.sessaoId, 'r_velho');
  assert.ok(!item.pedido.sessoes.some((x) => x.id === 'r_velho'), 'a sessão está fora da janela do pedido');
  assert.ok(item.pedido.consultas.some((c) => c.ferramenta === 'historico_do_exercicio'), 'a consulta fica arquivada como evidência');
  // o servidor revalida o item final com o pedido completo
  validarResposta(item.resposta, item.pedido);
  if (process.env.DUMP_ITEM) (await import('node:fs')).writeFileSync(process.env.DUMP_ITEM, JSON.stringify(item));
  assert.ok(p.ag.pedidos[0].corpo.instructions.includes('FERRAMENTAS DE CONSULTA'));
  assert.equal(p.ag.pedidos[0].corpo.conversation, 'ficha-teste', 'a MESMA conversa do chat');
  await p.fechar();
});

test('revisão pelo agente: evidência inventada é recusada (e corrigida uma vez); sem correção, falha sem relatório', async () => {
  let t = WED;
  const inventa = (pedido) => {
    const r = responderMock(pedido); delete r.demonstracao;
    r.sugestoes[0].evidencia = [{ sessaoId: 'sessao_que_nao_existe', exercicioId: 'ex1', texto: 'Inventada.' }];
    return r;
  };
  const p = await subirComAgente({ env: { HERMES_MODO: 'agente' }, agora: () => t, aoRevisar: inventa });
  await p.s.enviar();
  t = SUN;
  const r = await p.s.app.automatico.agendar('teste', { semana: '2026-11-29' });
  assert.equal(r.estado, 'falhou');
  assert.equal(p.ag.pedidos.length, 2, 'tentou corrigir uma vez');
  assert.equal((await (await p.s.req('GET', '/caixa')).json()).itens.length, 0);
  await p.fechar();
});

test('revisão pelo agente: "manter" / "ainda faltam dados" é um relatório válido', async () => {
  let t = WED;
  const manter = (pedido) => ({
    versao: 1, avaliacaoId: pedido.avaliacaoId, tipo: 'semanal', resumo: 'Ainda faltam dados para mudar algo. Manter.',
    recomendacao: 'manter', sugestoes: [{ id: 's1', acao: 'manter', exercicioId: null, titulo: 'Manter a ficha', motivo: 'Poucos treinos com esforço registrado.', evidencia: [{ dado: 'volumeSemanalPorMusculo', texto: 'Volume registrado no período.' }], confianca: 'media' },
      ...(pedido.revisaoDivisao.devida ? [{ id: 's2', acao: 'revisar_divisao', exercicioId: null, titulo: 'Revisar a divisão', motivo: 'Prazo vencido.', evidencia: [{ dado: 'revisaoDivisao', texto: 'Revisão devida.' }], confianca: 'media' }] : [])],
    perguntas: [],
  });
  const p = await subirComAgente({ env: { HERMES_MODO: 'agente' }, agora: () => t, aoRevisar: manter });
  await p.s.enviar();
  t = SUN;
  assert.equal((await p.s.app.automatico.agendar('teste', { semana: '2026-11-29' })).estado, 'pronto');
  await p.fechar();
});

// ---------------------------------------------------------------------------
// 5. Agendamento: PC desligado, período correto, liga/desliga
// ---------------------------------------------------------------------------
function hermesRegistrador() {
  const e = { pedidos: [], chamadas: 0 };
  const fn = async (pedido, opcoes) => { e.chamadas++; e.pedidos.push({ pedido, opcoes }); return { resposta: responderMock(pedido), tentativas: 1, uso: { entrada: 10, saida: 5, estimado: false } }; };
  fn.e = e;
  return fn;
}

test('PC desligado no horário: roda UMA vez ao voltar e só enxerga o período da semana (não o que veio depois)', async () => {
  let t = WED;
  const h = hermesRegistrador();
  const s = await subir({ hermes: h, agora: () => t, env: { AGENDA_ATIVA: '1' } });
  await s.enviar();
  // o PC fica desligado no domingo 18h; segunda de manhã o usuário treina e sincroniza
  t = Date.UTC(2026, 10, 30, 10, 0);
  await s.req('PUT', '/historico', { versao: 1, sessoes: [{
    id: 'seg_manha', fichaId: 'fa', inicio: Date.UTC(2026, 10, 30, 9), fim: Date.UTC(2026, 10, 30, 10), duracaoMs: 3_000_000, cargas: [], esforco: [],
    seriesRealizadas: [{ exercicioId: 'ex1', exercicioNome: 'SUPINO RETO', serie: 1, repeticoes: 12, carga: 44, meta: 12, motivo: 'meta' }],
  }] });
  // terça: o PC liga. O verificador roda a semana de 29/11 (atrasada)
  t = TER;
  await s.app.automatico.verificar();
  await s.app.automatico.verificar(); // de novo (timer a cada minuto): não duplica
  assert.equal(h.e.chamadas, 1, 'uma única vez');
  const { pedido, opcoes } = h.e.pedidos[0];
  assert.equal(pedido.ultimoTreino, '2026-11-25', 'o treino de segunda é de DEPOIS do horário da semana: não entra');
  assert.ok(!pedido.sessoes.some((x) => x.id === 'seg_manha'));
  assert.equal(opcoes.ate, Date.UTC(2026, 10, 29, 18, 0), 'o corte é o horário agendado, não o "agora"');
  // domingo seguinte: o treino de segunda entra
  t = SUN2;
  await s.app.automatico.verificar();
  assert.equal(h.e.chamadas, 2);
  assert.equal(h.e.pedidos[1].pedido.ultimoTreino, '2026-11-30');
  await s.fechar();
});

test('desligar a revisão no celular cancela os próximos disparos (inclusive ao ligar atrasado); religar vale na semana seguinte', async () => {
  let t = WED;
  const h = hermesRegistrador();
  const s = await subir({ hermes: h, agora: () => t, env: { AGENDA_ATIVA: '1' } });
  await s.enviar();
  const off = await s.req('PUT', '/automatico/config', { revisaoAtiva: false });
  assert.equal((await off.json()).proximaAnalise, null);
  assert.equal((await (await s.req('GET', '/historico/estado')).json()).revisaoAtiva, false);
  t = SUN; // horário da revisão
  await s.app.automatico.verificar();
  assert.equal(h.e.chamadas, 0, 'desligada: não chama o modelo');
  // religa na terça: a semana de 29/11 NÃO roda atrasada
  t = TER;
  await s.req('PUT', '/automatico/config', { baseRevisao: 1, revisaoAtiva: true });
  await s.app.automatico.verificar();
  assert.equal(h.e.chamadas, 0, 'a semana perdida não roda depois');
  t = SUN2;
  await s.app.automatico.verificar();
  assert.equal(h.e.chamadas, 1, 'na semana seguinte volta ao normal');
  assert.equal((await s.req('PUT', '/automatico/config', { revisaoAtiva: 'sim' })).status, 422);
  await s.fechar();
});

test('o botão manual de teste ignora o desligado, mas o agendador não', async () => {
  let t = WED;
  const h = hermesRegistrador();
  const s = await subir({ hermes: h, agora: () => t });
  await s.enviar();
  await s.req('PUT', '/automatico/config', { revisaoAtiva: false });
  assert.equal((await s.app.automatico.agendar('teste', { semana: '2026-11-25' })).estado, 'pulado');
  assert.equal((await s.app.automatico.agendar('teste', { semana: '2026-11-26', manual: true })).estado, 'pronto');
  await s.fechar();
});

test('o servidor reiniciado ou restaurado tem outra identidade (o app reenvia tudo)', async () => {
  const a = await subir(); const b = await subir();
  const ia = (await (await a.req('GET', '/historico/estado')).json()).servidorId;
  const ib = (await (await b.req('GET', '/historico/estado')).json()).servidorId;
  assert.notEqual(ia, ib);
  await a.fechar(); await b.fechar();
});
