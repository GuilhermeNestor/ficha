// Log só de metadados. NUNCA recebe corpo de pedido nem de resposta:
// o conteúdo tem dados de saúde.
const PERMITIDOS = new Set([
  'usuario', 'avaliacao', 'tipo', 'status', 'ms', 'bytesPedido',
  'bytesResposta', 'tentativasModelo', 'tokensEntrada', 'tokensSaida', 'codigo', 'replay', 'modo', 'ferramenta',
  // SEGURANCA §3.4: id PÚBLICO do token (nunca o token/hash), socket, id canônico da rota e método.
  'tokenId', 'socket', 'rota', 'metodo',
]);

// Defesa em profundidade: mesmo um campo permitido nunca leva algo com cara de credencial.
const PARECE_SEGREDO = /fp(app|mcp|agd|ponte)_|bearer\s|nvapi-|sk-[A-Za-z0-9]{8}/i;

export function criarLog(saida = (linha) => console.log(linha)) {
  return function log(evento, campos = {}) {
    const limpo = { ts: new Date().toISOString(), evento };
    for (const [k, v] of Object.entries(campos)) {
      if (PERMITIDOS.has(k) && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) {
        if (typeof v === 'string' && PARECE_SEGREDO.test(v)) { limpo[k] = '[removido]'; continue; }
        limpo[k] = typeof v === 'string' ? v.slice(0, 80) : v;
      }
    }
    saida(JSON.stringify(limpo));
  };
}
