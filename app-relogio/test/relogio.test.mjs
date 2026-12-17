import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { memoria } from './zos-storage.mjs';
import { salvarSessao, carregarSessao, limparSessao } from '../page/gt/sessao.js';
import { ultimaCarga, salvarCarga } from '../page/gt/cargas.js';
import { criarResultado } from '../page/gt/resultados.js';

const limpo = () => memoria.clear();
const ficha = { id: 'f1', nome: 'PEITO', exercicios: [
  { id: 'e1', nome: 'SUPINO', series: 3, reps: 10, carga: 40, descanso: 60 },
  { id: 'e2', nome: 'CRUCIFIXO', series: 3, reps: 12, carga: 12, descanso: 60 }] };

test('o arquivo multi-detectores.js não termina com lixo', () => {
  const s = readFileSync(new URL('../page/gt/multi-detectores.js', import.meta.url), 'utf8').trimEnd();
  assert.ok(s.endsWith('}'), 'termina com }');
  assert.doesNotMatch(s, /\}\s*f$/);
});

test('multi-detectores.js carrega de verdade (sem ReferenceError)', async () => {
  await import('../page/gt/multi-detectores.js');
});

test('iniciar outra ficha com treino aberto é recusado e a sessão original fica intacta', () => {
  limpo();
  salvarSessao({ fase: 'exercicio', id: 'treino_1', t: 0, ex: 0, serie: 2, fichaId: 'f1', inicio: 1000, feitas: 1, exs: 0,
    seriesRealizadas: [{ exercicioId: 'e1', serie: 1, repeticoes: 10, carga: 40 }] });
  assert.throws(() => salvarSessao({ fase: 'exercicio', id: 'treino_2', t: 1, ex: 0, serie: 1, fichaId: 'f2', inicio: 2000, feitas: 0, exs: 0 }), /em andamento/);
  const s = carregarSessao();
  assert.equal(s.id, 'treino_1');
  assert.equal(s.seriesRealizadas.length, 1);
  // depois de descartar, pode iniciar outra
  limparSessao();
  assert.equal(salvarSessao({ fase: 'exercicio', id: 'treino_2', t: 1, inicio: 2000 }).id, 'treino_2');
});

test('a sessão do mesmo treino continua podendo ser atualizada', () => {
  limpo();
  salvarSessao({ fase: 'exercicio', id: 'a', t: 0, inicio: 1, ex: 0, serie: 1 });
  assert.equal(salvarSessao({ fase: 'descanso', id: 'a', t: 0, inicio: 1, ex: 0, serie: 2 }).serie, 2);
});

test('sessão parada há mais de 6h NÃO é apagada', () => {
  limpo();
  salvarSessao({ fase: 'exercicio', id: 'velha', t: 0, inicio: 1, ex: 0, serie: 3,
    seriesRealizadas: [{ exercicioId: 'e1', serie: 1 }, { exercicioId: 'e1', serie: 2 }] });
  const raw = JSON.parse(memoria.get('sessao_treino'));
  raw.atualizado = Date.now() - 7 * 3600_000; memoria.set('sessao_treino', JSON.stringify(raw));
  const s = carregarSessao();
  assert.ok(s, 'continua existindo');
  assert.equal(s.antiga, true);
  assert.equal(s.seriesRealizadas.length, 2);
  assert.ok(memoria.get('sessao_treino'), 'e continua gravada');
});

test('a carga da ficha vence a carga antiga guardada quando a ficha muda', () => {
  limpo();
  salvarCarga(ficha, ficha.exercicios[0], 55);               // treinou com 55 numa ficha cuja carga era 40
  assert.equal(ultimaCarga(ficha, ficha.exercicios[0]), 55);  // ficha igual: vale o que treinou
  const nova = { ...ficha, exercicios: [{ ...ficha.exercicios[0], carga: 30 }, ficha.exercicios[1]] };
  assert.equal(ultimaCarga(nova, nova.exercicios[0]), 30);    // usuário reduziu a carga no celular: vale a nova
  salvarCarga(nova, nova.exercicios[0], 32);
  assert.equal(ultimaCarga(nova, nova.exercicios[0]), 32);
});

test('carga legada (sem "|") continua sendo lida', () => {
  limpo();
  memoria.set(`carga_v2_${JSON.stringify(['f1', 'e1'])}`, '47.5');
  assert.equal(ultimaCarga(ficha, ficha.exercicios[0]), 47.5);
});

test('resultado só lista cargas dos exercícios que tiveram série concluída', () => {
  limpo();
  const r = criarResultado({ id: 't', inicio: 1, fim: 2, feitas: 1, exs: 0,
    seriesRealizadas: [{ exercicioId: 'e1', exercicioNome: 'SUPINO', serie: 1, meta: 10, repeticoes: 10, carga: 40, fim: 2, motivo: 'coroa' }] }, ficha);
  assert.deepEqual(r.cargas.map((c) => c.exercicioId), ['e1']);
});
