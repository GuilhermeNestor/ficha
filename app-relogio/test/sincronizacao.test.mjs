// Sincronização relógio <-> celular com falhas de rede, ACK perdido e reenvio.
// O "celular" aqui imita a ponte.dart: grava por ID, só confirma depois do commit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { memoria } from './zos-storage.mjs';
import { estado as z } from './zepp.mjs';
import { criarResultado, salvarResultado, carregarResultadosPendentes, ultimoResultado,
  podeIniciarTreino } from '../page/gt/resultados.js';
import { receberFichas, pacoteFichas } from '../page/gt/ficha.js';

let Pagina;
globalThis.Page = p => { Pagina = p; };
await import('../page/gt/sincronizacao/index.page.js');

let lado;
globalThis.AppSideService = s => { lado = s; };
await import('../app-side/index.js');

const ficha = { id: 'f1', nome: 'PEITO', exercicios: [
  { id: 'e1', nome: 'SUPINO', series: 2, reps: 10, carga: 40, descanso: 60 }] };

function celular({ revisao = 5, fichas = [ficha], mesclar = true } = {}) {
  const banco = new Map();
  const c = { banco, revisao, fichas, pedidos: [], falhar: null, perderAck: null };
  c.request = async req => {
    c.pedidos.push(req);
    if (c.falhar && c.falhar(req)) throw new Error('Sem resposta do celular');
    if (req.method === 'resultado.salvar') {
      const r = req.params.resultado;
      banco.set(r.id, r);                       // idempotente por ID
      if (c.perderAck && c.perderAck(req)) { c.perderAck = null; throw new Error('Conexão caiu'); }
      return { versao: 1, persistido: true, resultadoId: r.id,
        seriesPersistidas: (r.seriesRealizadas || []).length };
    }
    if (req.method === 'fichas.obter') {
      const doRelogio = req.params.pacote;
      if (mesclar && doRelogio && doRelogio.revisao > c.revisao) {
        const ids = new Set(c.fichas.map(f => f.id));
        c.fichas = [...doRelogio.fichas.filter(f => !ids.has(f.id)).map(({ id, nome, exercicios }) =>
          ({ id, nome, exercicios: exercicios.map(({ nomeLegado, ...e }) => e) })), ...c.fichas];
        c.revisao = doRelogio.revisao + 1;
      }
      if (req.params.revisao > c.revisao) return { erro: 'O relógio tem uma revisão mais recente.' };
      return { versao: 1, pacote: { versao: 1, revisao: c.revisao, fichas: c.fichas } };
    }
    if (req.method === 'gravacao.parte') return { erro: 'sem gravações' };
    return { erro: 'Operação desconhecida' };
  };
  return c;
}

function abrir(c) {
  z.widgets = [];
  const p = { ...Pagina, request: c.request };
  p.build();
  return p;
}
const texto = () => z.widgets[1].text;

function treinoPendente(id = 't1') {
  const r = criarResultado({ id, inicio: 1000, fim: 61000, feitas: 2, exs: 1, seriesRealizadas: [
    { exercicioId: 'e1', exercicioNome: 'SUPINO', serie: 1, meta: 10, repeticoes: 10, carga: 40, fim: 2, motivo: 'coroa' },
    { exercicioId: 'e1', exercicioNome: 'SUPINO', serie: 2, meta: 10, repeticoes: 9, carga: 40, fim: 3, motivo: 'coroa' }] }, ficha);
  salvarResultado(r);
  return r;
}

test('sincronização normal: envia, confirma, libera o próximo treino e atualiza fichas', async () => {
  memoria.clear();
  receberFichas({ versao: 1, revisao: 1, fichas: [ficha] });
  treinoPendente();
  const c = celular();
  await abrir(c).sincronizar();
  assert.match(texto(), /CONCLUÍDA/);
  assert.equal(c.banco.size, 1);
  assert.equal(podeIniciarTreino(), true);
  assert.equal(ultimoResultado().estado, 'sincronizado');
  assert.equal(pacoteFichas().revisao, 5);
});

test('celular fora do ar: o treino continua pendente e nada é perdido', async () => {
  memoria.clear();
  receberFichas({ versao: 1, revisao: 1, fichas: [ficha] });
  treinoPendente();
  const c = celular();
  c.falhar = () => true;
  await abrir(c).sincronizar();
  assert.match(texto(), /Pendências preservadas/);
  assert.equal(carregarResultadosPendentes().length, 1);
  assert.equal(podeIniciarTreino(), false);
});

test('ACK perdido depois de gravar no celular: reenvio não duplica e libera', async () => {
  memoria.clear();
  receberFichas({ versao: 1, revisao: 1, fichas: [ficha] });
  treinoPendente();
  const c = celular();
  c.perderAck = () => true;
  await abrir(c).sincronizar();
  assert.equal(c.banco.size, 1, 'celular já gravou');
  assert.equal(carregarResultadosPendentes().length, 1, 'relógio ainda não recebeu confirmação');
  await abrir(c).sincronizar();
  assert.equal(c.banco.size, 1, 'reenvio com o mesmo ID não duplica');
  assert.equal(carregarResultadosPendentes().length, 0);
});

test('ACK de outro treino não libera o pendente', async () => {
  memoria.clear();
  receberFichas({ versao: 1, revisao: 1, fichas: [ficha] });
  treinoPendente();
  const c = celular();
  const original = c.request;
  c.request = async req => {
    const r = await original(req);
    return req.method === 'resultado.salvar' ? { ...r, resultadoId: 'outro' } : r;
  };
  await abrir(c).sincronizar();
  assert.match(texto(), /não corresponde/);
  assert.equal(carregarResultadosPendentes().length, 1);
});

test('falha ao baixar fichas não desfaz a confirmação do treino', async () => {
  memoria.clear();
  receberFichas({ versao: 1, revisao: 1, fichas: [ficha] });
  treinoPendente();
  const c = celular();
  c.falhar = req => req.method === 'fichas.obter';
  await abrir(c).sincronizar();
  assert.equal(carregarResultadosPendentes().length, 0);
  assert.equal(pacoteFichas().revisao, 1);
});

test('o relógio envia as próprias fichas; celular reinstalado as recupera', async () => {
  memoria.clear();
  const minha = { id: 'minha', nome: 'MINHA A', exercicios: [
    { id: 'm1', nome: 'REMADA', series: 3, reps: 8, carga: 50, descanso: 90 }] };
  receberFichas({ versao: 1, revisao: 12, fichas: [minha] });
  const c = celular({ revisao: 1 });            // celular novo, só com a ficha padrão
  await abrir(c).sincronizar();
  const enviado = c.pedidos.find(p => p.method === 'fichas.obter').params;
  assert.equal(enviado.revisao, 12);
  assert.deepEqual(enviado.pacote.fichas.map(f => f.id), ['minha']);
  assert.deepEqual(c.fichas.map(f => f.id).sort(), ['f1', 'minha']);
  assert.equal(pacoteFichas().revisao, 13, 'relógio aceita o pacote mesclado');
  assert.deepEqual(pacoteFichas().fichas.map(f => f.id).sort(), ['f1', 'minha']);
});

test('celular antigo (sem mesclar) continua recusando sem apagar nada', async () => {
  memoria.clear();
  receberFichas({ versao: 1, revisao: 12, fichas: [ficha] });
  const c = celular({ revisao: 1, mesclar: false });
  await abrir(c).sincronizar();
  assert.match(texto(), /mais recente/);
  assert.equal(pacoteFichas().revisao, 12);
});

test('detalhes mostra o tempo ativo descontando pausas', () => {
  memoria.clear();
  salvarResultado(criarResultado({ id: 'p', inicio: 0, fim: 600000, pausaMs: 120000, feitas: 1, exs: 1,
    seriesRealizadas: [{ exercicioId: 'e1', exercicioNome: 'SUPINO', serie: 1, meta: 10, repeticoes: 10, carga: 40, fim: 1, motivo: 'coroa' }] }, ficha));
  abrir(celular()).detalhes();
  assert.match(texto(), /8 min/);
});

// ---------- app-side: só repassa ACK que confere (protocolo v2 com HMAC, SEGURANCA §3.6) ----------

const { macPedido, macResposta } = await import('../app-side/index.js');
const TOKEN_PONTE = 'fpponte_' + 'k'.repeat(43);
const guardado = new Map();
globalThis.settings = { settingsStorage: {
  getItem: k => guardado.get(k), setItem: (k, v) => guardado.set(k, v), removeItem: k => guardado.delete(k) } };

/** Celular falso: confere o MAC do pedido e assina a resposta; `dados(params)` decide o conteúdo. */
function celularPonte(dados, { token = TOKEN_PONTE, assinar = true, adulterar = false } = {}) {
  const pedidos = [];
  globalThis.fetch = async o => {
    const env = JSON.parse(o.body);
    pedidos.push({ url: o.url, env });
    assert.equal(env.versao, 2);
    assert.ok(!o.body.includes(token), 'o segredo não pode trafegar no pedido');
    assert.equal(env.mac, macPedido(token, env.requestId, env.ts, env.method, env.paramsJson));
    const d = typeof dados === 'function' ? dados(JSON.parse(env.paramsJson)) : dados;
    let dj = JSON.stringify(d);
    const mac = assinar ? macResposta(token, env.requestId, dj) : undefined;
    if (adulterar) dj = dj.replace('true', 'false ');
    return { body: assinar ? { app: 'ficha-treino', requestId: env.requestId, dadosJson: dj, mac } : { app: 'ficha-treino', requestId: env.requestId, dados: d } };
  };
  return pedidos;
}
const chamarLado = req => new Promise(res => lado.onRequest(req, (_, dados) => res(dados)));

test('app-side recusa método desconhecido', async () => {
  assert.match((await chamarLado({ method: 'apagar.tudo' })).erro, /desconhecida/);
});

test('app-side só aceita ACK do mesmo resultado, persistido e ASSINADO', async () => {
  guardado.set('fp_ponte_token', TOKEN_PONTE);
  const req = { method: 'resultado.salvar', params: { resultado: { id: 'r1' } } };
  celularPonte({ versao: 1, persistido: true, resultadoId: 'r1' });
  assert.equal((await chamarLado(req)).resultadoId, 'r1');
  celularPonte({ versao: 1, persistido: true, resultadoId: 'r2' });
  assert.match((await chamarLado(req)).erro, /inválida/);
  celularPonte({ versao: 1, persistido: false, resultadoId: 'r1' });
  assert.match((await chamarLado(req)).erro, /inválida/);
  celularPonte({ versao: 2, persistido: true, resultadoId: 'r1' });
  assert.match((await chamarLado(req)).erro, /incompatível/);
  // porta ocupada por outro app (não conhece o segredo): resposta sem MAC válido nunca vira ACK
  celularPonte({ versao: 1, persistido: true, resultadoId: 'r1' }, { adulterar: true });
  assert.match((await chamarLado(req)).erro, /assinatura/);
  celularPonte({ versao: 1, persistido: true, resultadoId: 'r1' }, { assinar: false });
  assert.equal((await chamarLado(req)).resultadoId, undefined);
});

test('app-side recusa resposta com requestId trocado (resposta de outro pedido)', async () => {
  guardado.set('fp_ponte_token', TOKEN_PONTE);
  globalThis.fetch = async () => ({ body: { app: 'ficha-treino', requestId: 'velho', dadosJson: '{}', mac: 'x' } });
  assert.match((await chamarLado({ method: 'fichas.obter', params: {} })).erro, /inválida/);
});

test('app-side sem segredo pareia: guarda o token e mostra o código no relógio', async () => {
  guardado.clear();
  const urls = [];
  globalThis.fetch = async o => {
    urls.push(o.url);
    const env = JSON.parse(o.body);
    return { body: { app: 'ficha-treino', requestId: env.requestId, dados: { versao: 2, token: TOKEN_PONTE, codigo: '123456' } } };
  };
  const r = await chamarLado({ method: 'fichas.obter', params: { versao: 1, revisao: 0 } });
  assert.match(r.erro, /código 123456/);
  assert.deepEqual(urls, ['http://127.0.0.1:8765/parear']);
  assert.equal(guardado.get('fp_ponte_token'), TOKEN_PONTE);
  // pareamento fechado no celular
  guardado.clear();
  globalThis.fetch = async o => ({ body: { app: 'ficha-treino', requestId: JSON.parse(o.body).requestId, dados: { erro: 'Abra Ficha de Treino no celular e toque em "Parear relógio".' } } });
  assert.match((await chamarLado({ method: 'fichas.obter', params: {} })).erro, /Parear relógio/);
  assert.equal(guardado.has('fp_ponte_token'), false);
});

test('app-side: celular esqueceu o pareamento -> apaga o segredo e pareia de novo; aguardando confirmação mantém', async () => {
  guardado.set('fp_ponte_token', TOKEN_PONTE);
  let n = 0;
  globalThis.fetch = async o => {
    const env = JSON.parse(o.body);
    n++;
    if (o.url.endsWith('/rpc')) return { body: { app: 'ficha-treino', requestId: env.requestId, dados: { erro: 'aguardando_confirmacao' } } };
    throw new Error('não deveria parear');
  };
  assert.match((await chamarLado({ method: 'fichas.obter', params: {} })).erro, /Confirme o código/);
  assert.equal(guardado.get('fp_ponte_token'), TOKEN_PONTE);
  globalThis.fetch = async o => {
    const env = JSON.parse(o.body);
    if (o.url.endsWith('/rpc')) return { body: { app: 'ficha-treino', requestId: env.requestId, dados: { erro: 'pareamento_necessario' } } };
    return { body: { app: 'ficha-treino', requestId: env.requestId, dados: { versao: 2, token: 'fpponte_' + 'z'.repeat(43), codigo: '654321' } } };
  };
  assert.match((await chamarLado({ method: 'fichas.obter', params: {} })).erro, /654321/);
  assert.equal(guardado.get('fp_ponte_token'), 'fpponte_' + 'z'.repeat(43));
  assert.ok(n >= 1);
});

test('app-side: HMAC igual ao do celular (mesmos vetores do ponte_test.dart, inclusive UTF-8)', () => {
  assert.equal(macPedido('fpponte_k', 'r1', 1000, 'fichas.obter', '{"versao":1,"revisao":0}'),
    'd62ba46bad1b7de212052268a858961d7b348b015e49716d3c2062e78d42a069');
  assert.equal(macResposta('fpponte_k', 'r1', '{"ok":"ção"}'),
    '74dae797d069494d75bf12826dc1b3a51cdce87f608e83899a946935f19c08a2');
});

test('app-side: nenhum segredo fixo no código', async () => {
  const { readFileSync } = await import('node:fs');
  const fonte = readFileSync(new URL('../app-side/index.js', import.meta.url), 'utf8');
  assert.doesNotMatch(fonte, /ficha_9a7e2b46|X-Ficha-Token/);
});
