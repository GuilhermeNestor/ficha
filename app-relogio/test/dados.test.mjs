// Integridade dos dados no relógio: resultados, fichas, treino e armazenamento.
import test from 'node:test';
import assert from 'node:assert/strict';
import { memoria, LocalStorage } from './zos-storage.mjs';
import {
  criarResultado, salvarResultado, confirmarResultado, carregarResultadosPendentes,
  ultimoResultado, podeIniciarTreino,
} from '../page/gt/resultados.js';
import { receberFichas, pacoteFichas, validarFichas } from '../page/gt/ficha.js';
import { salvarSessao, limparSessao } from '../page/gt/sessao.js';
import { pausar, retomar, concluirSerie, escolher, finalizar, progresso } from '../page/gt/treino.js';
import { gravar } from '../page/gt/armazenamento.js';

const ficha = { id: 'f1', nome: 'PEITO', exercicios: [
  { id: 'e1', nome: 'SUPINO', series: 2, reps: 10, carga: 40, descanso: 60 },
  { id: 'e2', nome: 'CRUCIFIXO', series: 1, reps: 12, carga: 12, descanso: 60 }] };

const serie = (exercicioId, n, carga = 40) => ({ exercicioId, exercicioNome: exercicioId, serie: n,
  meta: 10, repeticoes: 10, carga, fim: 2000, motivo: 'coroa' });

function resultado(id, extra = {}) {
  return criarResultado({ id, inicio: 1000, fim: 61000, feitas: 1, exs: 0,
    seriesRealizadas: [serie('e1', 1)], ...extra }, ficha);
}
const ack = (r, extra = {}) => ({ versao: 1, persistido: true, resultadoId: r.id,
  seriesPersistidas: r.seriesRealizadas.length, ...extra });

// ---------- resultados: sem perda e sem duplicação ----------

test('salvar o mesmo resultado duas vezes (resumo reaberto) não duplica', () => {
  memoria.clear();
  const r = resultado('t1');
  salvarResultado(r);
  salvarResultado(r);
  assert.equal(carregarResultadosPendentes().length, 1);
  assert.equal(podeIniciarTreino(), false);
});

test('um segundo treino com o primeiro pendente é recusado e o primeiro fica intacto', () => {
  memoria.clear();
  salvarResultado(resultado('t1'));
  assert.throws(() => salvarResultado(resultado('t2')), /Sincronize/);
  assert.deepEqual(carregarResultadosPendentes().map(r => r.id), ['t1']);
});

test('confirmação de outro treino não libera o pendente', () => {
  memoria.clear();
  const r = resultado('t1');
  salvarResultado(r);
  assert.throws(() => confirmarResultado({ ...ack(r), resultadoId: 'outro' }), /outro treino/);
  assert.equal(carregarResultadosPendentes().length, 1);
});

test('confirmação sem todas as séries persistidas não libera o pendente', () => {
  memoria.clear();
  const r = resultado('t1', { seriesRealizadas: [serie('e1', 1), serie('e1', 2)] });
  salvarResultado(r);
  assert.throws(() => confirmarResultado(ack(r, { seriesPersistidas: 1 })), /séries/);
  assert.equal(carregarResultadosPendentes().length, 1);
});

test('confirmação malformada é recusada', () => {
  memoria.clear();
  const r = resultado('t1');
  salvarResultado(r);
  for (const ruim of [null, {}, { ...ack(r), versao: 2 }, { ...ack(r), persistido: false }]) {
    assert.throws(() => confirmarResultado(ruim));
  }
  assert.equal(carregarResultadosPendentes().length, 1);
});

test('confirmar duas vezes (ACK repetido) é inofensivo e libera novo treino', () => {
  memoria.clear();
  const r = resultado('t1');
  salvarResultado(r);
  confirmarResultado(ack(r));
  confirmarResultado(ack(r));
  assert.equal(ultimoResultado().estado, 'sincronizado');
  assert.equal(podeIniciarTreino(), true);
  salvarResultado(resultado('t2'));
  assert.deepEqual(carregarResultadosPendentes().map(x => x.id), ['t2']);
});

test('resultados do formato antigo migram sem duplicar e saem um a um', () => {
  memoria.clear();
  const a = { id: 'v1a', fichaId: 'f1' }, b = { id: 'v1b', fichaId: 'f1' };
  memoria.set('resultados_treino_v1', JSON.stringify([a, b, a]));
  assert.deepEqual(carregarResultadosPendentes().map(r => r.id), ['v1a', 'v1b']);
  confirmarResultado({ versao: 1, persistido: true, resultadoId: 'v1a' });
  assert.deepEqual(carregarResultadosPendentes().map(r => r.id), ['v1b']);
});

test('pausa maior que a duração ou negativa é recusada', () => {
  memoria.clear();
  assert.throws(() => resultado('x', { pausaMs: 70000 }), /pausa/);
  assert.throws(() => resultado('x', { pausaMs: -1 }), /pausa/);
  assert.equal(resultado('x', { pausaMs: 30000 }).pausaMs, 30000);
  assert.equal(resultado('x', { pausaMs: 30000 }).duracaoMs, 60000, 'protocolo v1 envia a duração bruta');
});

test('falha de gravação no armazenamento lança erro e não troca o estado', t => {
  memoria.clear();
  const r = resultado('t1');
  salvarResultado(r);
  const original = LocalStorage.prototype.setItem;
  t.mock.method(LocalStorage.prototype, 'setItem', function () { /* disco cheio: não grava */ });
  assert.throws(() => confirmarResultado(ack(r)), /confirmar/);
  LocalStorage.prototype.setItem = original;
  assert.equal(carregarResultadosPendentes().length, 1, 'continua pendente');
});

test('dado corrompido não é apagado: lança erro e preserva o texto', () => {
  memoria.clear();
  memoria.set('resultado_treino_v2', '{quebrado');
  assert.throws(() => carregarResultadosPendentes(), /inválidos/);
  assert.equal(memoria.get('resultado_treino_v2'), '{quebrado');
});

// ---------- fichas e revisões ----------

const pacote = (revisao, fichas = [ficha]) => ({ versao: 1, revisao, fichas });

test('revisão mais nova substitui; mais antiga é recusada', () => {
  memoria.clear();
  receberFichas(pacote(3));
  assert.throws(() => receberFichas(pacote(2)), /antiga/);
  const nova = { ...ficha, nome: 'PEITO B' };
  receberFichas(pacote(4, [nova]));
  assert.equal(pacoteFichas().fichas[0].nome, 'PEITO B');
  assert.equal(pacoteFichas().revisao, 4);
});

test('mesma revisão: igual é aceita, diferente é conflito e nada muda', () => {
  memoria.clear();
  receberFichas(pacote(3));
  assert.deepEqual(receberFichas(pacote(3)), { revisao: 3 });
  assert.throws(() => receberFichas(pacote(3, [{ ...ficha, nome: 'OUTRA' }])), /Conflito/);
  assert.equal(pacoteFichas().fichas[0].nome, 'PEITO');
});

test('fichas não mudam com treino em andamento', () => {
  memoria.clear();
  receberFichas(pacote(1));
  salvarSessao({ fase: 'exercicio', id: 's', t: 0, inicio: 1, ex: 0, serie: 1 });
  assert.throws(() => receberFichas(pacote(2)), /sessão/);
  limparSessao();
  receberFichas(pacote(2));
  assert.equal(pacoteFichas().revisao, 2);
});

test('o vínculo com cargas antigas (nomeLegado) sobrevive a uma atualização', () => {
  memoria.clear();
  memoria.set('fichas_treino_v1', JSON.stringify([{ id: 'f1', nome: 'PEITO', exercicios: [
    { nome: 'SUPINO', series: 2, reps: 10, carga: 40, descanso: 60 }] }]));
  const legado = pacoteFichas().fichas[0].exercicios[0];
  assert.equal(legado.id, 'f1_ex_1');
  receberFichas(pacote(1, [{ id: 'f1', nome: 'PEITO', exercicios: [
    { id: 'f1_ex_1', nome: 'SUPINO RETO', series: 3, reps: 8, carga: 42.5, descanso: 90 }] }]));
  assert.equal(pacoteFichas().fichas[0].exercicios[0].nomeLegado, 'SUPINO');
});

test('validação recusa IDs repetidos e valores fora da faixa', () => {
  assert.throws(() => validarFichas([ficha, ficha]), /ID/);
  const ruim = v => ({ ...ficha, exercicios: [{ ...ficha.exercicios[0], ...v }] });
  for (const v of [{ series: 0 }, { reps: 201 }, { carga: -1 }, { carga: 501 }, { descanso: 4 }, { id: '' }]) {
    assert.throws(() => validarFichas([ruim(v)]));
  }
  assert.throws(() => validarFichas([]));
  assert.throws(() => validarFichas(Array.from({ length: 21 }, (_, i) => ({ ...ficha, id: 'f' + i }))));
});

// ---------- treino: pausa, séries e ordem ----------

const base = () => ({ id: 's', t: 0, ex: 0, serie: 1, fase: 'exercicio', reps: 10, carga: 40, inicio: 0 });

test('pausa congela o descanso atual e os adiados e soma o tempo pausado', () => {
  let p = { ...base(), fase: 'descanso', fimAbs: 100000,
    adiados: [{ ex: 1, fimAbs: 90000 }, { ex: 2 }] };
  p = pausar(p, 50000);
  assert.equal(pausar(p, 60000).pausadaEm, 50000, 'pausar de novo não reinicia');
  p = retomar(p, 170000);
  assert.equal(p.pausaMs, 120000);
  assert.equal(p.fimAbs, 220000);
  assert.deepEqual(p.adiados, [{ ex: 1, fimAbs: 210000 }, { ex: 2 }]);
  assert.equal(retomar(p, 999999), p, 'retomar sem pausa não muda nada');
  p = retomar(pausar(p, 300000), 310000);
  assert.equal(p.pausaMs, 130000, 'várias pausas acumulam');
});

test('não conclui série pausada, com 0 reps ou sem carga', () => {
  assert.throws(() => concluirSerie({ ...base(), pausadaEm: 1 }, ficha, 'coroa', 2), /inválida/);
  assert.throws(() => concluirSerie({ ...base(), reps: 0 }, ficha, 'coroa', 2), /inválida/);
  assert.throws(() => concluirSerie({ ...base(), carga: undefined }, ficha, 'coroa', 2), /inválida/);
  assert.throws(() => escolher({ ...base(), pausadaEm: 1 }, ficha, 1, 2), /Retome/);
});

test('série fora de ordem é recusada (evita duplicar a mesma série)', () => {
  const p = { ...base(), serie: 1, seriesRealizadas: [serie('e1', 1)] };
  assert.throws(() => concluirSerie(p, ficha, 'coroa', 2), /Confira/);
});

test('ficha inteira: descanso entre séries, troca de exercício e finalização', () => {
  let p = concluirSerie(base(), ficha, 'coroa', 1000);
  assert.equal(p.fase, 'descanso');
  assert.equal(p.fimAbs, 61000);
  p = { ...p, fase: 'exercicio', reps: 8 };
  p = concluirSerie(p, ficha, 'coroa', 70000);
  assert.equal(p.ex, 1, 'vai para o próximo exercício');
  assert.equal(p.fase, 'exercicio');
  p = concluirSerie({ ...p, reps: 12, carga: 12 }, ficha, 'coroa', 90000);
  assert.equal(p.fase, 'finalizacao');
  assert.equal(p.feitas, 3);
  assert.equal(p.exs, 2);
  assert.deepEqual(progresso(p, ficha), [2, 1]);
  assert.deepEqual(p.seriesRealizadas.map(s => [s.exercicioId, s.serie, s.repeticoes, s.carga]),
    [['e1', 1, 10, 40], ['e1', 2, 8, 40], ['e2', 1, 12, 12]]);
});

test('ao terminar o último da lista, volta ao primeiro exercício pendente', () => {
  let p = escolher(base(), ficha, 1, 0);
  p = concluirSerie({ ...p, reps: 12, carga: 12 }, ficha, 'coroa', 1000);
  assert.equal(p.ex, 0);
  assert.equal(p.serie, 1);
});

test('finalizar sem séries é recusado; finalizar pausado desconta a pausa', () => {
  assert.throws(() => finalizar(base(), 1), /Nenhuma/);
  const p = finalizar({ ...base(), seriesRealizadas: [serie('e1', 1)], pausadaEm: 1000 }, 5000);
  assert.equal(p.pausaMs, 4000);
  assert.equal(p.pausadaEm, undefined);
  assert.equal(p.fim, 5000);
});

test('gravar confere o que foi escrito', () => {
  memoria.clear();
  gravar('x', { a: 1 });
  assert.equal(memoria.get('x'), '{"a":1}');
});
