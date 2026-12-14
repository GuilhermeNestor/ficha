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

// ---------- app-side: só repassa ACK que confere ----------

function chamarLado(req, body) {
  globalThis.fetch = async () => ({ body: typeof body === 'function' ? body(req) : body });
  return new Promise(res => lado.onRequest(req, (_, dados) => res(dados)));
}
const envelope = dados => opts => ({ app: 'ficha-treino', requestId: JSON.parse(opts.body).requestId, dados });

test('app-side recusa método desconhecido', async () => {
  assert.match((await chamarLado({ method: 'apagar.tudo' }, {})).erro, /desconhecida/);
});

test('app-side só aceita ACK do mesmo resultado e persistido', async () => {
  const req = { method: 'resultado.salvar', params: { resultado: { id: 'r1' } } };
  const comCorpo = d => { let capturado; globalThis.fetch = async o => { capturado = o; return { body: envelope(d)(o) }; };
    return new Promise(res => lado.onRequest(req, (_, x) => res(x))); };
  assert.equal((await comCorpo({ versao: 1, persistido: true, resultadoId: 'r1' })).resultadoId, 'r1');
  assert.match((await comCorpo({ versao: 1, persistido: true, resultadoId: 'r2' })).erro, /inválida/);
  assert.match((await comCorpo({ versao: 1, persistido: false, resultadoId: 'r1' })).erro, /inválida/);
  assert.match((await comCorpo({ versao: 2, persistido: true, resultadoId: 'r1' })).erro, /incompatível/);
});

test('app-side recusa resposta com requestId trocado (resposta de outro pedido)', async () => {
  const r = await chamarLado({ method: 'fichas.obter', params: {} },
    { app: 'ficha-treino', requestId: 'velho', dados: { versao: 1, pacote: {} } });
  assert.match(r.erro, /inválida/);
});
