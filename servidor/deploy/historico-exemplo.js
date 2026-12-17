// Histórico de EXEMPLO (duas fichas, treino atrasado, esforço por série) para testar sem esperar uma semana.
// Vem de um teste do app (Dart) e é deslocado em semanas inteiras para terminar "agora".
// Uso:  node deploy/historico-exemplo.js        -> imprime um envio (JSON) por linha, pronto para PUT /historico
import { readFileSync } from 'node:fs';

const SEMANA = 7 * 86_400_000;

export function historicoExemplo(agora = Date.now()) {
  const lotes = JSON.parse(readFileSync(new URL('../test/fixtures/historico_lotes.json', import.meta.url), 'utf8'));
  const ref = JSON.parse(readFileSync(new URL('../test/fixtures/historico_esperado.json', import.meta.url), 'utf8')).agoraMs;
  const delta = Math.round((agora - ref) / SEMANA) * SEMANA;
  for (const l of lotes) {
    for (const s of l.sessoes ?? []) { s.inicio += delta; if (s.fim != null) s.fim += delta; }
    for (const v of l.fichasVersoes ?? []) v.desde += delta;
    for (const m of l.medidas ?? []) m.data += delta;
    if (l.ultimaRevisaoDivisaoMs != null) l.ultimaRevisaoDivisaoMs += delta;
  }
  return lotes;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  for (const l of historicoExemplo()) console.log(JSON.stringify(l));
}
