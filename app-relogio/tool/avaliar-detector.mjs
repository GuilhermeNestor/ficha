// Mede a precisão do contador de repetições com gravações reais rotuladas.
// 1. No celular: Gravações > rotule as reps reais > Exportar (arquivo .json).
// 2. node tool/avaliar-detector.mjs gravacoes_treino_123.json
// Repete cada gravação no detector do relógio e compara com o rótulo.
// Use antes e depois de mexer em page/gt/detector-novo.js.
import { readFileSync } from 'node:fs';
import { criarDetectorAdaptativo } from '../page/gt/detector-novo.js';

export function contar(amostras, opcoes) {
  const d = criarDetectorAdaptativo(opcoes);
  const T0 = 1e12;
  let total = 0;
  for (const [t, x, y, z] of amostras) total += d.feed(x, y, z, T0 + t);
  return total;
}

export function avaliar(gravacoes, opcoes) {
  const linhas = [];
  for (const g of gravacoes) {
    const real = g.rotulos && g.rotulos.repsReais;
    if (!Number.isInteger(real) || !Array.isArray(g.amostras) || !g.amostras.length) continue;
    const contado = contar(g.amostras, opcoes);
    linhas.push({ exercicio: g.exercicioNome || g.exercicioId || '?', real, contado, erro: contado - real });
  }
  const n = linhas.length;
  const mae = n ? linhas.reduce((s, l) => s + Math.abs(l.erro), 0) / n : 0;
  const exatas = linhas.filter(l => l.erro === 0).length;
  return { linhas, n, mae, exatas };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arquivo = process.argv[2];
  if (!arquivo) {
    console.error('Uso: node tool/avaliar-detector.mjs gravacoes.json');
    process.exit(2);
  }
  const dados = JSON.parse(readFileSync(arquivo, 'utf8'));
  const r = avaliar(dados.gravacoes || []);
  for (const l of r.linhas) {
    console.log(`${l.exercicio.padEnd(22)} real ${String(l.real).padStart(3)}  contou ${String(l.contado).padStart(3)}  ${l.erro > 0 ? '+' : ''}${l.erro}`);
  }
  console.log(`\n${r.n} séries rotuladas · ${r.exatas} exatas (${r.n ? Math.round(100 * r.exatas / r.n) : 0}%) · erro médio ${r.mae.toFixed(2)} rep`);
}
