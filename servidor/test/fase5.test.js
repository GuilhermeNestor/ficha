// Fase 5: nenhuma chamada de IA fora da avaliação, e consultas MCP simultâneas não se contaminam.
import test from 'node:test';
import assert from 'node:assert/strict';
import { lerConfig } from '../src/config.js';
import { criarLog } from '../src/log.js';
import { criarApp } from '../src/app.js';
import { criarMcp } from '../src/mcp.js';
import { aplicarExtras } from '../src/ambiente.js';
import { gerarPerfil } from './fixtures/perfil-ficticio/gerar.js';

const TOKEN = 'token-de-teste-com-mais-de-24-caracteres';
const H = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
const perfil = gerarPerfil();

test('sync, estado, status, caixa, uso, chat (leitura), consentimentos e config: zero chamadas ao modelo', async () => {
  const config = aplicarExtras(lerConfig({
    ARQUIVO_USO: '', ARQUIVO_SNAPSHOTS: '', ARQUIVO_CAIXA: '', ARQUIVO_HISTORICO: '', AGENDA_ATIVA: '0',
    API_TOKENS: `teste:${TOKEN}`, HERMES_MODO: 'mock',
  }), { fusoIana: null, portaInterna: 0 });
  let chamadasModelo = 0;
  const hermes = async () => { chamadasModelo++; throw new Error('o modelo não pode ser chamado aqui'); };
  const app = criarApp({ config, hermes, log: criarLog(() => {}), notificar: async () => true });
  const portas = await app.escutar();
  const base = `http://127.0.0.1:${portas.publica}`;
  const req = (m, c, corpo) => fetch(base + c, { method: m, headers: H, ...(corpo !== undefined ? { body: JSON.stringify(corpo) } : {}) });
  try {
    for (const lote of perfil.lotes) assert.equal((await req('PUT', '/historico', lote)).status, 200);
    for (const [m, c, corpo] of [
      ['GET', '/status'], ['GET', '/historico/estado'], ['GET', '/historico/estado?detalhe=1'], ['GET', '/caixa'], ['GET', '/uso'],
      ['GET', '/chat'], ['GET', '/chat?limite=100'], ['GET', '/automatico/config'],
      ['PUT', '/automatico/config', { revisaoAtiva: true, consentimentos: { historico: true, medidas: true, restricoes: false, avaliacaoSemanal: true } }],
      ['PUT', '/historico', perfil.lotes[0]], // reenvio idempotente
    ]) {
      const r = await req(m, c, corpo);
      assert.ok(r.status < 500, `${m} ${c} -> ${r.status}`);
      await r.text();
    }
    assert.equal(chamadasModelo, 0);
  } finally {
    await new Promise((r) => { app.close(r); app.closeAllConnections(); });
  }
});

test('MCP: execuções simultâneas do mesmo instante, de usuários diferentes, não misturam a evidência', async () => {
  class ErroFerramenta extends Error {}
  const consultas = { ErroFerramenta, FERRAMENTAS: [], executar: (u) => ({ texto: JSON.stringify({ u }), dados: { u } }) };
  const mcp = criarMcp({ consultas });
  const usuarios = Array.from({ length: 8 }, (_, i) => `u${i}`);
  const exs = usuarios.map((u) => mcp.iniciarExecucao({ execucao: `aval_${u}`, usuario: u, ate: 1 }));
  const chamada = (id) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'f', arguments: {} } });
  await Promise.all(usuarios.flatMap((u) => [1, 2, 3].map((i) => Promise.resolve(mcp.tratar(u, chamada(i))))));
  exs.forEach((ex, i) => {
    assert.equal(ex.chamadas.length, 3, `execução ${usuarios[i]}`);
    assert.ok(ex.chamadas.every((c) => !JSON.stringify(c).match(/"u":"u\d"/) || JSON.stringify(c).includes(`"u":"${usuarios[i]}"`)), 'sem dados de outro usuário');
    ex.fim();
  });
  assert.equal(mcp.execucaoAtiva('u0'), null);
});
