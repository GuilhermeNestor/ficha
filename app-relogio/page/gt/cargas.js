import { lerCarga, gravarCarga } from "./armazenamento.js";

const chave = (ficha, ex) =>
  `carga_v2_${JSON.stringify([ficha.id, ex.id])}`;

export function ultimaCarga(ficha, ex) {
  let v = lerCarga(chave(ficha, ex));

  if (
    (v === undefined || v === null || v === "") &&
    ex.nomeLegado
  ) {
    v = lerCarga(`ultimo_${ex.nomeLegado}`);
  }

  if (v === undefined || v === null || v === "") {
    return ex.carga;
  }

  // Valor novo: "carga|cargaDaFichaNaEpoca". Se a ficha mudou a carga depois,
  // a carga da ficha vale (o usuário acabou de editá-la no celular).
  if (typeof v === "string" && v.includes("|")) {
    const [guardada, base] = v.split("|");
    if (Number(base) !== Number(ex.carga)) return ex.carga;
    v = guardada;
  }

  const n = Number(v);

  if (!Number.isFinite(n) || n < 0 || n > 500) {
    throw new Error("Carga salva inválida");
  }

  return n;
}

export function salvarCarga(ficha, ex, carga) {
  gravarCarga(chave(ficha, ex), `${carga}|${ex.carga}`);
}