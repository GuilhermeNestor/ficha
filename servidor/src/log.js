// Log só de metadados. NUNCA recebe corpo de pedido nem de resposta:
// o conteúdo tem dados de saúde.
const PERMITIDOS = new Set([
  'usuario', 'avaliacao', 'tipo', 'status', 'ms', 'bytesPedido',
  'bytesResposta', 'tentativasModelo', 'tokensEntrada', 'tokensSaida', 'codigo', 'replay', 'modo', 'ferramenta',
]);

export function criarLog(saida = (linha) => console.log(linha)) {
  return function log(evento, campos = {}) {
    const limpo = { ts: new Date().toISOString(), evento };
    for (const [k, v] of Object.entries(campos)) {
      if (PERMITIDOS.has(k) && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) {
        limpo[k] = typeof v === 'string' ? v.slice(0, 80) : v;
      }
    }
    saida(JSON.stringify(limpo));
  };
}
