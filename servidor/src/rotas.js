// Tabela de rotas (SEGURANCA.md §3.3): fonte única do que cada socket expõe.
// `limite` é só documentação aqui; a aplicação dos limites por token é de auth.js (Fase 4).
// Tipos de credencial: app | mcp | agd | nenhuma.
const KiB = 1024;

export const ROTAS = [
  { id: 'status', socket: 'publica', metodo: 'GET', caminho: '/status', tipos: ['app'], corpoMax: 0, limite: '30/min' },
  { id: 'uso', socket: 'publica', metodo: 'GET', caminho: '/uso', tipos: ['app'], corpoMax: 0, limite: '30/min' },
  { id: 'historico_put', socket: 'publica', metodo: 'PUT', caminho: '/historico', tipos: ['app'], corpoMax: 512 * KiB, limite: '60/min' },
  { id: 'historico_delete', socket: 'publica', metodo: 'DELETE', caminho: '/historico', tipos: ['app'], corpoMax: 0, limite: '3/h' },
  { id: 'historico_estado', socket: 'publica', metodo: 'GET', caminho: '/historico/estado', tipos: ['app'], corpoMax: 0, limite: '30/min' },
  { id: 'config_put', socket: 'publica', metodo: 'PUT', caminho: '/automatico/config', tipos: ['app'], corpoMax: 4 * KiB, limite: '10/min' },
  { id: 'rodar_agora', socket: 'publica', metodo: 'POST', caminho: '/automatico/rodar-agora', tipos: ['app'], corpoMax: 0, limite: '1/h' },
  { id: 'chat_get', socket: 'publica', metodo: 'GET', caminho: '/chat', tipos: ['app'], corpoMax: 0, limite: '90/min' },
  { id: 'chat_post', socket: 'publica', metodo: 'POST', caminho: '/chat', tipos: ['app'], corpoMax: 16 * KiB, limite: '30/h + 6/min' },
  { id: 'caixa', socket: 'publica', metodo: 'GET', caminho: '/caixa', tipos: ['app'], corpoMax: 0, limite: '30/min' },
  { id: 'caixa_lido', socket: 'publica', metodo: 'POST', caminho: '/caixa/lido', tipos: ['app'], corpoMax: 16 * KiB, limite: '30/min' },
  { id: 'avaliar', socket: 'publica', metodo: 'POST', caminho: '/avaliar', tipos: ['app'], corpoMax: 256 * KiB, limite: '20/h, 60/dia' },
  { id: 'mcp', socket: 'interna', metodo: 'POST', caminho: '/mcp', tipos: ['mcp'], corpoMax: 64 * KiB, limite: '120/min' },
  { id: 'agendar', socket: 'interna', metodo: 'POST', caminho: '/interno/agendar', tipos: ['agd'], corpoMax: 4 * KiB, corpoOpcional: true, limite: '12/h' },
  { id: 'interno_estado', socket: 'interna', metodo: 'GET', caminho: '/interno/estado', tipos: ['agd'], corpoMax: 0, limite: '60/h' },
  { id: 'saude', socket: 'interna', metodo: 'GET', caminho: '/saude', tipos: [], corpoMax: 0, limite: '-' },
];

/** Resolve (socket, método, caminho) -> { rota } | { metodos } (405) | null (404). */
export function resolverRota(socket, metodo, caminho) {
  const doCaminho = ROTAS.filter((r) => r.socket === socket && r.caminho === caminho);
  if (doCaminho.length === 0) return null;
  const rota = doCaminho.find((r) => r.metodo === metodo);
  if (rota) return { rota };
  return { metodos: [...new Set(doCaminho.map((r) => r.metodo))] };
}
