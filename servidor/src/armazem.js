// Armazém mínimo em arquivo JSON (escrita atômica, permissão 600).
// Sem arquivo (null/''), vive só em memória — usado nos testes.
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function criarArmazem(arquivo, inicial) {
  let dados = structuredClone(inicial);
  if (arquivo) {
    try {
      const lido = JSON.parse(readFileSync(arquivo, 'utf8'));
      if (lido && typeof lido === 'object') dados = { ...dados, ...lido };
    } catch { /* arquivo novo */ }
  }
  function salvar() {
    if (!arquivo) return;
    try {
      mkdirSync(dirname(arquivo), { recursive: true });
      const tmp = `${arquivo}.tmp`;
      writeFileSync(tmp, JSON.stringify(dados), { mode: 0o600 });
      renameSync(tmp, arquivo);
    } catch { /* sem disco: segue em memória */ }
  }
  return { get dados() { return dados; }, salvar };
}
