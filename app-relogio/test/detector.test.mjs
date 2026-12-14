// Referência de precisão do contador com sinais sintéticos (gravidade + movimento
// periódico + ruído). Não substitui gravações reais (tool/avaliar-detector.mjs),
// mas impede que uma mudança piore o básico sem ninguém perceber.
import test from 'node:test';
import assert from 'node:assert/strict';
import { contar, avaliar } from '../tool/avaliar-detector.mjs';

function rnd(seed) {
  return () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 - 0.5; };
}
// Amostras [t, x, y, z] a 25 Hz, como as gravações do relógio.
function serie({ reps, periodo = 2500, amp = 400, ruido = 30, seed = 1, antes = 3000, depois = 4000 }) {
  const r = rnd(seed), eixo = [0.6, 0.8, 0], amostras = [];
  const fim = reps * periodo;
  for (let t = 0; t < antes + fim + depois; t += 40) {
    const u = t - antes;
    let a = 0;
    if (u >= 0 && u < fim) a = -amp * Math.min(1, u / 400, (fim - u) / 400) * Math.cos(2 * Math.PI * u / periodo);
    amostras.push([t, eixo[0] * a + r() * ruido, eixo[1] * a + r() * ruido, 981 + eixo[2] * a + r() * ruido]);
  }
  return amostras;
}

test('parado, mesmo com ruído forte, não conta nada', () => {
  for (const ruido of [30, 150]) assert.equal(contar(serie({ reps: 0, ruido })), 0);
});

test('séries regulares: erro de no máximo 1 rep', () => {
  const casos = [];
  for (const reps of [5, 8, 12]) for (const periodo of [1800, 2500, 3500]) for (const seed of [1, 2, 3]) {
    casos.push({ rotulos: { repsReais: reps }, exercicioNome: `${reps}x${periodo}`, amostras: serie({ reps, periodo, seed }) });
  }
  const r = avaliar(casos);
  for (const l of r.linhas) assert.ok(Math.abs(l.erro) <= 1, `${l.exercicio}: real ${l.real}, contou ${l.contado}`);
  // Referência medida em 14/12/2026: erro médio 0,67. Melhorias devem baixar este número.
  assert.ok(r.mae <= 0.7, `erro médio piorou: ${r.mae}`);
});

test('gravações sem rótulo são ignoradas pelo avaliador', () => {
  assert.equal(avaliar([{ amostras: serie({ reps: 3 }) }]).n, 0);
});
