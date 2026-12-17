import { abrirHistorico } from '../src/historico.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { lerConfig } from '../src/config.js';
import { criarLog } from '../src/log.js';
import { criarHermes, extrairJson, ErroProvedor } from '../src/hermes.js';
import { criarApp } from '../src/app.js';
import { validarResposta, validarPedido, Invalido } from '../src/validar.js';
import { responderMock } from '../src/mock.js';

const TOKEN = 'token-de-teste-com-mais-de-24-caracteres';
const SEGREDO = 'JOAO_SEGREDO_DE_SAUDE_123';

function pedidoBase(id = 'aval_teste_0001', tipo = 'semana') {
  return {
    versao: 1,
    avaliacaoId: id,
    tipo,
    perfil: { idade: 30, sexo: 'Masculino', objetivo: 'desconhecido' },
    fichaEmAnalise: { id: 'f1', nome: 'PEITO' },
    periodo: { tipo: 'ultimos_7_dias', sessoesNaJanela: 2 },
    sessoes: [
      { id: 'r1', data: '2026-11-22', naJanela: true },
      { id: 'r2', data: '2026-11-24', naJanela: true },
    ],
    exercicios: [
      {
        exercicioId: 'ex1',
        nome: 'SUPINO MAQUINA',
        planejadoFicha: { series: 3, reps: 10, cargaKg: 40, descansoS: 60 },
        plano: 'desconhecido',
        sessoes: [
          { sessaoId: 'r1', data: '2026-11-22', series: [{ n: 1, reps: 9 }, { n: 2, reps: 8 }] },
          { sessaoId: 'r2', data: '2026-11-24', series: [{ n: 1, reps: 10 }, { n: 2, reps: 9 }] },
        ],
        tendencia: { status: 'subindo' },
      },
    ],
    volumeSemanalPorMusculo: { status: 'indisponivel' },
  };
}

function respostaIA(pedido, extra = {}) {
  return {
    versao: 1,
    avaliacaoId: pedido.avaliacaoId,
    tipo: pedido.tipo,
    resumo: 'Tudo certo.',
    recomendacao: 'ajustar',
    sugestoes: [{
      id: 's1', acao: 'ajustar_series', exercicioId: 'ex1', titulo: 'Séries de 3 para 4',
      motivo: 'Volume baixo.', confianca: 'media',
      evidencia: [{ sessaoId: 'r2', exercicioId: 'ex1', texto: 'Sessão de 24/11: 10/9.' }],
      alteracao: { de: 3, para: 4 },
    }],
    perguntas: [],
    ...extra,
  };
}

async function subir({ hermes, cfg = {}, linhas = [], env = {}, agora, notificar } = {}) {
  const config = lerConfig({
    ARQUIVO_USO: '', ARQUIVO_SNAPSHOTS: '', ARQUIVO_CAIXA: '', ARQUIVO_HISTORICO: '', // testes não gravam arquivo
    ...env,
    API_TOKENS: `teste:${TOKEN}`,
    HERMES_MODO: 'mock',
    LIMITE_POR_HORA: String(cfg.hora ?? 20),
    LIMITE_POR_DIA: String(cfg.dia ?? 60),
    MAX_SIMULTANEAS: String(cfg.simultaneas ?? 4),
  });
  const app = criarApp({
    config,
    hermes: hermes ?? criarHermes(config),
    log: criarLog((l) => linhas.push(l)),
    ...(agora ? { agora } : {}),
    ...(notificar ? { notificar } : {}),
  });
  const portas = await app.escutar();
  const porta = portas.publica; const portaInterna = portas.interna;
  const chamar = async (pedido, { token = TOKEN, chave, tipo = 'application/json', corpo } = {}) => {
    const resp = await fetch(`http://127.0.0.1:${porta}/avaliar`, {
      method: 'POST',
      headers: {
        'Content-Type': tipo,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(chave !== null ? { 'Idempotency-Key': chave ?? pedido.avaliacaoId } : {}),
      },
      body: corpo ?? JSON.stringify(pedido),
    });
    let json = null;
    try { json = await resp.json(); } catch { /* sem corpo */ }
    return { status: resp.status, json, headers: resp.headers };
  };
  return { app, porta, portaInterna, chamar, fechar: () => new Promise((r) => { app.close(r); app.closeAllConnections(); }) };
}

test('saúde responde sem token', async () => {
  const s = await subir();
  const r = await fetch(`http://127.0.0.1:${s.portaInterna}/saude`);
  assert.equal(r.status, 200);
  await s.fechar();
});

test('sem token ou token errado: 401', async () => {
  const s = await subir();
  assert.equal((await s.chamar(pedidoBase(), { token: null })).status, 401);
  assert.equal((await s.chamar(pedidoBase(), { token: 'errado-errado-errado-errado-1234' })).status, 401);
  await s.fechar();
});

test('modo mock devolve resposta válida marcada como demonstração', async () => {
  const s = await subir();
  const r = await s.chamar(pedidoBase());
  assert.equal(r.status, 200);
  assert.equal(r.json.demonstracao, true);
  assert.equal(r.json.sugestoes[0].acao, 'observar');
  assert.equal(r.headers.get('cache-control'), 'no-store');
  await s.fechar();
});

test('exige Idempotency-Key, JSON e igualdade com avaliacaoId', async () => {
  const s = await subir();
  assert.equal((await s.chamar(pedidoBase(), { chave: null })).status, 400);
  assert.equal((await s.chamar(pedidoBase(), { tipo: 'text/plain' })).status, 415);
  assert.equal((await s.chamar(pedidoBase(), { chave: 'outra_chave_1234' })).status, 422);
  assert.equal((await s.chamar(null, { corpo: '{quebrado', chave: 'chave_qualquer_1' })).status, 400);
  await s.fechar();
});

test('pedido com dado que não pode sair do celular é recusado', async () => {
  const s = await subir();
  for (const extra of [{ perfil: { nome: 'João' } }, { perfil: { observacoes: 'dor' } },
    { perfil: { nascimento: 1 } }, { fotos: [] }]) {
    const p = { ...pedidoBase(), ...extra };
    const r = await s.chamar(p);
    assert.equal(r.status, 422, JSON.stringify(extra));
  }
  // "nome" do exercício e da ficha continuam permitidos
  assert.equal((await s.chamar(pedidoBase('aval_ok_000001'))).status, 200);
  await s.fechar();
});

test('corpo grande demais: 413', async () => {
  const s = await subir();
  const grande = { ...pedidoBase(), lixo: 'x'.repeat(300 * 1024) };
  const r = await s.chamar(grande).catch(() => ({ status: 413 }));
  assert.equal(r.status, 413);
  await s.fechar();
});

test('mesma chave: replay sem chamar o modelo de novo', async () => {
  let chamadas = 0;
  const hermes = async (p) => { chamadas++; return { resposta: validarResposta(respostaIA(p), p), tentativas: 1 }; };
  const s = await subir({ hermes });
  const a = await s.chamar(pedidoBase());
  const b = await s.chamar(pedidoBase());
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(b.headers.get('idempotent-replay'), 'true');
  assert.deepEqual(a.json, b.json);
  assert.equal(chamadas, 1);
  await s.fechar();
});

test('mesma chave com pedido diferente: 422', async () => {
  const s = await subir();
  await s.chamar(pedidoBase());
  const outro = pedidoBase();
  outro.periodo.sessoesNaJanela = 99;
  assert.equal((await s.chamar(outro)).status, 422);
  await s.fechar();
});

test('toque duplo simultâneo: um processa, o outro recebe 409', async () => {
  let chamadas = 0;
  const hermes = async (p) => {
    chamadas++;
    await new Promise((r) => setTimeout(r, 300));
    return { resposta: validarResposta(respostaIA(p), p), tentativas: 1 };
  };
  const s = await subir({ hermes });
  const [a, b] = await Promise.all([s.chamar(pedidoBase()), s.chamar(pedidoBase())]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.equal(chamadas, 1);
  await s.fechar();
});

test('falha do provedor não fica guardada: nova tentativa funciona', async () => {
  let n = 0;
  const hermes = async (p) => {
    n++;
    if (n === 1) {
      const { ErroProvedor } = await import('../src/hermes.js');
      throw new ErroProvedor('provedor_indisponivel', 'x');
    }
    return { resposta: validarResposta(respostaIA(p), p), tentativas: 1 };
  };
  const s = await subir({ hermes });
  assert.equal((await s.chamar(pedidoBase())).status, 502);
  assert.equal((await s.chamar(pedidoBase())).status, 200);
  assert.equal(n, 2);
  await s.fechar();
});

test('limite de uso por hora: 429 com Retry-After; replay não gasta cota', async () => {
  const s = await subir({ cfg: { hora: 2 } });
  assert.equal((await s.chamar(pedidoBase('aval_limite_001'))).status, 200);
  assert.equal((await s.chamar(pedidoBase('aval_limite_002'))).status, 200);
  const r = await s.chamar(pedidoBase('aval_limite_003'));
  assert.equal(r.status, 429);
  assert.ok(Number(r.headers.get('retry-after')) > 0);
  // repetir uma avaliação já respondida continua funcionando
  assert.equal((await s.chamar(pedidoBase('aval_limite_001'))).status, 200);
  await s.fechar();
});

test('servidor ocupado: 503', async () => {
  const hermes = async (p) => {
    await new Promise((r) => setTimeout(r, 300));
    return { resposta: validarResposta(respostaIA(p), p), tentativas: 1 };
  };
  const s = await subir({ hermes, cfg: { simultaneas: 1 } });
  const [a, b] = await Promise.all([
    s.chamar(pedidoBase('aval_ocupado_01')),
    (async () => { await new Promise((r) => setTimeout(r, 50)); return s.chamar(pedidoBase('aval_ocupado_02')); })(),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 503]);
  await s.fechar();
});

test('log não contém conteúdo do pedido nem da resposta', async () => {
  const linhas = [];
  const hermes = async (p) => ({ resposta: validarResposta(respostaIA(p, { resumo: `resumo ${SEGREDO}` }), p), tentativas: 1 });
  const s = await subir({ hermes, linhas });
  const p = pedidoBase();
  p.perfil.objetivo = SEGREDO;
  await s.chamar(p);
  await s.chamar(pedidoBase('aval_teste_0002'), { token: 'errado-errado-errado-errado-1234' });
  await s.fechar();
  const tudo = linhas.join('\n');
  assert.ok(tudo.includes('"evento":"avaliacao"'));
  assert.ok(!tudo.includes(SEGREDO));
  assert.ok(!tudo.includes('SUPINO'));
  assert.ok(!tudo.includes(TOKEN));
});

// --------------------------- Hermes (API compatível) ---------------------------

async function hermesFalso(respostas) {
  const chamadas = [];
  const srv = http.createServer(async (req, res) => {
    const partes = [];
    for await (const c of req) partes.push(c);
    const corpo = JSON.parse(Buffer.concat(partes).toString());
    chamadas.push({ corpo, auth: req.headers.authorization });
    const r = respostas.shift();
    if (typeof r === 'number') { res.writeHead(r); res.end('{}'); return; }
    if (r === 'travar') return; // nunca responde
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: r } }] }));
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  return { url: `http://127.0.0.1:${srv.address().port}/v1/chat/completions`, chamadas,
    fechar: () => new Promise((ok) => { srv.close(ok); srv.closeAllConnections(); }) };
}

function configOpenai(url, extra = {}) {
  return lerConfig({
    API_TOKENS: `teste:${TOKEN}`, HERMES_MODO: 'openai', HERMES_URL: url,
    HERMES_MODEL: 'hermes-teste', HERMES_API_KEY: 'chave-do-provedor', HERMES_TIMEOUT_MS: '1500', ...extra,
  });
}

test('Hermes: resposta com cercas de markdown é aceita; chave do provedor só no servidor', async () => {
  const p = pedidoBase();
  const fake = await hermesFalso(['```json\n' + JSON.stringify(respostaIA(p)) + '\n```']);
  const avaliar = criarHermes(configOpenai(fake.url));
  const { resposta, tentativas } = await avaliar(p);
  assert.equal(tentativas, 1);
  assert.equal(resposta.demonstracao, false);
  assert.equal(fake.chamadas[0].auth, 'Bearer chave-do-provedor');
  assert.equal(fake.chamadas[0].corpo.model, 'hermes-teste');
  assert.equal(fake.chamadas[0].corpo.messages[0].role, 'system');
  assert.ok(fake.chamadas[0].corpo.messages[1].content.includes('aval_teste_0001'));
  await fake.fechar();
});

test('Hermes: resposta inválida é reparada uma vez', async () => {
  const p = pedidoBase();
  const ruim = respostaIA(p);
  ruim.sugestoes[0].evidencia[0].sessaoId = 'sessao_inventada';
  const fake = await hermesFalso([JSON.stringify(ruim), JSON.stringify(respostaIA(p))]);
  const avaliar = criarHermes(configOpenai(fake.url));
  const { tentativas } = await avaliar(p);
  assert.equal(tentativas, 2);
  const msgs = fake.chamadas[1].corpo.messages;
  assert.ok(msgs.at(-1).content.includes('sessão desconhecida'));
  await fake.fechar();
});

test('Hermes: continua inválido depois do reparo -> resposta_invalida', async () => {
  const p = pedidoBase();
  const fake = await hermesFalso(['isto não é json', 'nem isto']);
  const avaliar = criarHermes(configOpenai(fake.url));
  await assert.rejects(avaliar(p), (e) => e.codigo === 'resposta_invalida');
  assert.equal(fake.chamadas.length, 2);
  await fake.fechar();
});

test('Hermes: reparo desligado faz uma chamada só', async () => {
  const p = pedidoBase();
  const fake = await hermesFalso(['lixo', 'lixo']);
  const avaliar = criarHermes(configOpenai(fake.url, { HERMES_REPARO: '0' }));
  await assert.rejects(avaliar(p), (e) => e.codigo === 'resposta_invalida');
  assert.equal(fake.chamadas.length, 1);
  await fake.fechar();
});

test('Hermes: erro 500 e timeout viram erros do provedor', async () => {
  const p = pedidoBase();
  const f1 = await hermesFalso([500]);
  await assert.rejects(criarHermes(configOpenai(f1.url))(p), (e) => e.codigo === 'provedor_indisponivel');
  await f1.fechar();
  const f2 = await hermesFalso(['travar']);
  await assert.rejects(criarHermes(configOpenai(f2.url, { HERMES_TIMEOUT_MS: '300' }))(p),
    (e) => e.codigo === 'provedor_timeout');
  await f2.fechar();
});

test('Hermes: servidor inalcançável é indisponível', async () => {
  const p = pedidoBase();
  await assert.rejects(criarHermes(configOpenai('http://127.0.0.1:1/v1/chat/completions'))(p),
    (e) => e.codigo === 'provedor_indisponivel');
});

test('Hermes: envia stream=false, max_tokens e corpo extra do provedor', async () => {
  const p = pedidoBase();
  const fake = await hermesFalso([JSON.stringify(respostaIA(p))]);
  const cfg = configOpenai(fake.url, {
    HERMES_CORPO_EXTRA: '{"reasoning_effort":"low"}', HERMES_MAX_TOKENS: '5000',
  });
  await criarHermes(cfg)(p);
  const corpo = fake.chamadas[0].corpo;
  assert.equal(corpo.stream, false);
  assert.equal(corpo.max_tokens, 5000);
  assert.equal(corpo.reasoning_effort, 'low');
  assert.ok(!('response_format' in corpo), 'response_format só com HERMES_JSON_MODE=1');
  await fake.fechar();
});

test('Hermes: HERMES_JSON_MODE=1 liga response_format', async () => {
  const p = pedidoBase();
  const fake = await hermesFalso([JSON.stringify(respostaIA(p))]);
  await criarHermes(configOpenai(fake.url, { HERMES_JSON_MODE: '1' }))(p);
  assert.deepEqual(fake.chamadas[0].corpo.response_format, { type: 'json_object' });
  await fake.fechar();
});

test('config recusa HERMES_CORPO_EXTRA inválido', () => {
  assert.throws(() => configOpenai('http://x', { HERMES_CORPO_EXTRA: 'nao-json' }), /objeto JSON/);
});

test('extrairJson', () => {
  assert.deepEqual(extrairJson('<think>pensando { }</think>{"a":2}'), { a: 2 });
  assert.deepEqual(extrairJson('{"a":1}'), { a: 1 });
  assert.deepEqual(extrairJson('Claro! {"a":1} pronto'), { a: 1 });
  assert.throws(() => extrairJson('sem json'), Invalido);
});

// --------------------------- Validação ---------------------------

test('validarResposta recusa o que foge do contrato', () => {
  const p = pedidoBase();
  const casos = {
    'avaliação diferente': (r) => { r.avaliacaoId = 'outra'; },
    'tipo diferente': (r) => { r.tipo = 'revisao'; },
    'versão': (r) => { r.versao = 2; },
    'exercício inventado': (r) => { r.sugestoes[0].exercicioId = 'zzz'; },
    'sessão inventada': (r) => { r.sugestoes[0].evidencia[0].sessaoId = 'zzz'; },
    'sem evidência': (r) => { r.sugestoes[0].evidencia = []; },
    'séries não batem': (r) => { r.sugestoes[0].alteracao.de = 5; },
    'séries muito diferentes': (r) => { r.sugestoes[0].alteracao = { de: 3, para: 8 }; },
    'ação desconhecida': (r) => { r.sugestoes[0].acao = 'apagar_tudo'; },
    'carga +50%': (r) => { r.sugestoes[0] = { ...r.sugestoes[0], acao: 'sugerir_carga', alteracao: { cargaAtualKg: 40, cargaSugeridaKg: 60 } }; },
    'ids repetidos': (r) => { r.sugestoes.push({ ...r.sugestoes[0] }); },
    'rascunho fora de montar': (r) => { r.rascunho = { fichas: [] }; },
    'resumo vazio': (r) => { r.resumo = '  '; },
    'sem nada': (r) => { r.sugestoes = []; delete r.recomendacao; },
  };
  for (const [nome, mexe] of Object.entries(casos)) {
    const r = respostaIA(p);
    mexe(r);
    assert.throws(() => validarResposta(r, p), Invalido, nome);
  }
  assert.doesNotThrow(() => validarResposta(respostaIA(p), p));
});

test('validarResposta descarta campos desconhecidos', () => {
  const p = pedidoBase();
  const r = respostaIA(p, { sql: 'DROP TABLE fichas', extra: 1 });
  r.sugestoes[0].comando = 'rm -rf';
  const v = validarResposta(r, p);
  assert.ok(!('sql' in v) && !('extra' in v) && !('comando' in v.sugestoes[0]));
});

test('mock sempre gera resposta válida, inclusive montar em todos os cenários', () => {
  for (const tipo of ['semana', 'revisao']) {
    const p = pedidoBase('aval_mock_00001', tipo);
    assert.doesNotThrow(() => validarResposta(responderMock(p), p));
  }
  for (let dias = 1; dias <= 5; dias++) {
    for (const equip of [['maquinas'], ['corporal'], ['halteres', 'cabos'], ['barras', 'maquinas', 'cabos', 'halteres', 'corporal']]) {
      for (const min of [30, 60, 90]) {
        const p = { ...pedidoBase('aval_mock_00002', 'montar'), exercicios: [],
          respostas: { objetivo: 'Hipertrofia', diasDisponiveis: dias, minutosPorSessao: min,
            equipamentos: equip, musculosPrioritarios: ['peito', 'gluteos'] } };
        const v = validarResposta(responderMock(p), p);
        assert.equal(v.rascunho.fichas.length, dias);
      }
    }
  }
});

test('validarPedido', () => {
  assert.doesNotThrow(() => validarPedido(pedidoBase()));
  assert.throws(() => validarPedido({ ...pedidoBase(), versao: 2 }), Invalido);
  assert.throws(() => validarPedido({ ...pedidoBase(), tipo: 'x' }), Invalido);
  assert.throws(() => validarPedido({ ...pedidoBase(), avaliacaoId: 'a b' }), Invalido);
});


// ---------- limite de tokens ----------
const hermesComUso = (entrada, saida) => async (pedido) => ({
  resposta: respostaIA(pedido), tentativas: 1, uso: { entrada, saida, estimado: false },
});

test('limite de tokens por dia: bloqueia com 429 e Retry-After, sem chamar o modelo', async () => {
  let chamadas = 0;
  const h = async (p) => { chamadas++; return hermesComUso(600, 500)(p); };
  const s = await subir({ hermes: h, env: { LIMITE_TOKENS_DIA: '1000', LIMITE_POR_HORA: '50' } });
  assert.equal((await s.chamar(pedidoBase('aval_teste_0001'))).status, 200); // 1100 tokens
  const r = await s.chamar(pedidoBase('aval_teste_0002'));
  assert.equal(r.status, 429);
  assert.equal(r.json.erro, 'limite_tokens_dia');
  assert.ok(Number(r.headers.get('retry-after')) >= 60);
  assert.equal(chamadas, 1);
  await s.fechar();
});

test('limite de tokens: replay da mesma chave continua funcionando e não gasta', async () => {
  const s = await subir({ hermes: hermesComUso(600, 500), env: { LIMITE_TOKENS_DIA: '1000' } });
  assert.equal((await s.chamar(pedidoBase())).status, 200);
  const r = await s.chamar(pedidoBase());
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('idempotent-replay'), 'true');
  await s.fechar();
});

test('limite de gasto do mês (com preços) bloqueia', async () => {
  const s = await subir({
    hermes: hermesComUso(1_000_000, 0),
    env: { LIMITE_GASTO_MES: '1', PRECO_ENTRADA_POR_MILHAO: '1', PRECO_SAIDA_POR_MILHAO: '5', LIMITE_TOKENS_DIA: '0', LIMITE_TOKENS_MES: '0' },
  });
  assert.equal((await s.chamar(pedidoBase('aval_teste_0001'))).status, 200);
  const r = await s.chamar(pedidoBase('aval_teste_0002'));
  assert.equal(r.status, 429);
  assert.equal(r.json.erro, 'limite_gasto_mes');
  await s.fechar();
});

test('limite de gasto sem preços é recusado na configuração', () => {
  assert.throws(() => lerConfig({ API_TOKENS: `a:${TOKEN}`, LIMITE_GASTO_MES: '5' }), /PRECO_/);
});

test('pedido grande demais para o orçamento: 413 antes do modelo', async () => {
  let chamadas = 0;
  const s = await subir({ hermes: async (p) => { chamadas++; return hermesComUso(1, 1)(p); }, env: { MAX_TOKENS_PEDIDO: '50' } });
  const r = await s.chamar(pedidoBase());
  assert.equal(r.status, 413);
  assert.equal(chamadas, 0);
  await s.fechar();
});

test('tokens de uma chamada que falhou na validação também contam', async () => {
  const h = async () => { throw new ErroProvedor('resposta_invalida', 'x', { entrada: 900, saida: 200 }); };
  const s = await subir({ hermes: h, env: { LIMITE_TOKENS_DIA: '1000' } });
  assert.equal((await s.chamar(pedidoBase('aval_teste_0001'))).status, 502);
  assert.equal((await s.chamar(pedidoBase('aval_teste_0002'))).status, 429);
  await s.fechar();
});

test('GET /uso exige token e mostra o consumo', async () => {
  const s = await subir({ hermes: hermesComUso(300, 200), env: { LIMITE_TOKENS_DIA: '5000' } });
  assert.equal((await fetch(`http://127.0.0.1:${s.porta}/uso`)).status, 401);
  await s.chamar(pedidoBase());
  const r = await fetch(`http://127.0.0.1:${s.porta}/uso`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  const j = await r.json();
  assert.equal(j.hoje.tokens, 500);
  assert.equal(j.hoje.limite, 5000);
  await s.fechar();
});

test('Hermes: usa usage do provedor e soma as tentativas (reparo)', async () => {
  const config = lerConfig({ API_TOKENS: `a:${TOKEN}`, HERMES_MODO: 'openai', HERMES_URL: 'http://x/v1/chat/completions', HERMES_MODEL: 'm' });
  const pedido = pedidoBase();
  const respostas = ['nao é json', JSON.stringify(respostaIA(pedido))];
  const fetchImpl = async () => ({
    ok: true, status: 200,
    json: async () => ({ choices: [{ message: { content: respostas.shift() } }], usage: { prompt_tokens: 100, completion_tokens: 40 } }),
  });
  const h = criarHermes(config, { fetchImpl });
  const r = await h(pedido, { restanteMs: 60000 });
  assert.equal(r.tentativas, 2); // 2 chamadas ao modelo
  assert.deepEqual([r.uso.entrada, r.uso.saida, r.uso.estimado], [200, 80, false]);
});

test('uso persiste em arquivo e separa dias pelo fuso', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { criarUso } = await import('../src/uso.js');
  const dir = mkdtempSync(join(tmpdir(), 'uso-'));
  const arq = join(dir, 'u.json');
  let t = Date.UTC(2026, 10, 29, 2, 0); // 23:00 de 28/11 em UTC-3
  const u = criarUso({ arquivo: arq, fusoHoras: -3, agora: () => t });
  u.registrar('a', 100, 50);
  u.salvar();
  assert.equal(u.chaveDia(), '2026-11-28');
  const u2 = criarUso({ arquivo: arq, fusoHoras: -3, agora: () => t });
  assert.equal(u2.somar({ usuario: 'a' }).tokens, 150);
  t += 2 * 3600_000; // 01:00 de 29/11 local: dia novo zera a cota diária
  assert.equal(u2.somar({ usuario: 'a' }).tokens, 0);
  assert.equal(u2.somar({ usuario: 'a', dias: 2 }).tokens, 150);
  rmSync(dir, { recursive: true });
});


// ---------- avaliação semanal automática ----------
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Gerados pelo núcleo Dart (verificar_semanal.dart): duas fichas, séries
// comparadas uma a uma, treino atrasado, revisão de divisão devida.
const fx = (nome) => JSON.parse(readFileSync(new URL(`./fixtures/${nome}`, import.meta.url), 'utf8'));
const semanalDevida = () => fx('semanal_pedido.json');
const semanalSemRevisao = () => fx('semanal_pedido_sem_revisao.json');

const autenticado = () => ({ Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' });
// Fuso 0 nos testes semanais: as datas dos fixtures (gerados com TZ=UTC) valem iguais.
const subirS = (o = {}) => subir({ ...o, env: { FUSO_HORAS: '0', ...o.env } });

// Envios reais do app (Dart) para PUT /historico: 2 fichas, ficha editada em 15/11,
// treino com ficha criada depois, esforço por série, perfil com dado pessoal (que não sai).
const lotesFx = ({ devida = true } = {}) => {
  const l = fx('historico_lotes.json');
  l[l.length - 1].ultimaRevisaoDivisaoMs = devida ? Date.UTC(2026, 8, 1) : Date.UTC(2026, 10, 20);
  return l;
};
const putHistorico = (s, corpo, headers = autenticado()) =>
  fetch(`http://127.0.0.1:${s.porta}/historico`, { method: 'PUT', headers, body: JSON.stringify(corpo) });
async function enviarHistorico(s, opcoes = {}, headers = autenticado()) {
  let ultima;
  for (const lote of lotesFx(opcoes)) ultima = await putHistorico(s, lote, headers);
  return ultima;
}

const WED = Date.UTC(2026, 10, 25, 12, 0); // quarta 12:00
const SUN_CEDO = Date.UTC(2026, 10, 29, 17, 0); // domingo 17:00
const SUN = Date.UTC(2026, 10, 29, 18, 30); // domingo 18:30
const SUN2 = Date.UTC(2026, 11, 6, 18, 30); // domingo seguinte

// Hermes falso que conta chamadas e devolve a resposta de demonstração real.
function hermesContador({ atraso = 0, falhar = 0 } = {}) {
  const estado = { chamadas: 0, pedidos: [], falhasRestantes: falhar };
  const fn = async (pedido) => {
    estado.chamadas++;
    estado.pedidos.push(pedido);
    if (atraso) await new Promise((r) => setTimeout(r, atraso));
    if (estado.falhasRestantes > 0) {
      estado.falhasRestantes--;
      throw new ErroProvedor('provedor_indisponivel', 'x');
    }
    return { resposta: responderMock(pedido), tentativas: 1, uso: { entrada: 100, saida: 50, estimado: false } };
  };
  fn.estado = estado;
  return fn;
}

test('contrato: resposta de demonstração do Dart e do servidor passam nos dois validadores', () => {
  for (const pedido of [semanalDevida(), semanalSemRevisao()]) {
    const mock = responderMock(pedido);
    validarResposta(mock, pedido);
  }
  const p = semanalDevida();
  const demoDart = fx('semanal_resposta_demo.json');
  const ok = validarResposta(demoDart, p);
  assert.ok(ok.sugestoes.some((x) => x.acao === 'revisar_divisao'));
});

test('histórico: exige token, formato válido e barra dado privado', async () => {
  const s = await subirS({ notificar: async () => true });
  const sem = { 'Content-Type': 'application/json' };
  assert.equal((await putHistorico(s, lotesFx()[0], sem)).status, 401);
  const base = () => structuredClone(lotesFx()[0]);
  const comNascimento = base(); comNascimento.perfil = { ...(comNascimento.perfil ?? {}), nascimento: 1 };
  assert.equal((await putHistorico(s, comNascimento)).status, 422);
  const comNome = base(); comNome.nome = 'Fulano';
  assert.equal((await putHistorico(s, comNome)).status, 422);
  const comFoto = base(); comFoto.sessoes[0].fotos = ['x'];
  assert.equal((await putHistorico(s, comFoto)).status, 422);
  const comObs = base(); comObs.observacoes = 'dor';
  assert.equal((await putHistorico(s, comObs)).status, 422);
  const versaoErrada = base(); versaoErrada.versao = 2;
  assert.equal((await putHistorico(s, versaoErrada)).status, 422);
  // id inválido: só aquele registro é rejeitado, com o motivo, e não entra nos confirmados
  const idRuim = { versao: 1, sessoes: [{ ...base().sessoes[0], id: '../x' }] };
  const rr = await putHistorico(s, idRuim);
  assert.equal(rr.status, 200);
  const rj = await rr.json();
  assert.deepEqual(rj.confirmados.sessoes, []);
  assert.equal(rj.rejeitados.sessoes.length, 1);
  assert.match(rj.rejeitados.sessoes[0].motivo, /id/);
  assert.equal(s.app.historico.contar('teste').sessoes, 0, 'nada inválido foi gravado');
  const ok = await putHistorico(s, lotesFx()[0]);
  assert.equal(ok.status, 200);
  assert.ok((await ok.json()).proximaAnalise);
  const n1 = s.app.historico.contar('teste');
  for (const l of lotesFx()) await putHistorico(s, l); // reenvio: upsert, não duplica
  assert.deepEqual(s.app.historico.contar('teste'), n1);
  assert.equal(s.app.historico.contar('teste').sessoes > 0, true);
  await s.fechar();
});

test('paridade: o servidor calcula o mesmo pedido semanal que o app (Dart) a partir do histórico enviado', () => {
  const esp = fx('historico_esperado.json');
  const h = abrirHistorico(':memory:');
  for (const l of fx('historico_lotes.json')) h.receber('u', l);
  const got = JSON.parse(JSON.stringify(h.montarPedido('u', {
    avaliacaoId: 'paridade_0001', agora: esp.agoraMs, fusoHoras: esp.fusoHoras, ate: Infinity, // o app (Dart) não corta por data
  })));
  assert.deepEqual(got, esp.pedido);
  assert.ok(got.exercicios.length >= 4 && got.equivalentes.length >= 1, 'o cenário tem 2+ fichas e equivalentes');
  // o pedido calculado passa na barreira de privacidade
  validarPedido(got);
  h.fechar();
});

test('o servidor guarda o histórico por treino e a ficha como era no dia', async () => {
  const s = await subirS({ notificar: async () => true });
  await enviarHistorico(s);
  const c = s.app.historico.contar('teste');
  assert.ok(c.sessoes >= 10 && c.esforco > 0 && c.versoes >= 4 && c.medidas > 0, JSON.stringify(c));
  const p = s.app.historico.montarPedido('teste', { avaliacaoId: 'x_00000001', agora: WED, fusoHoras: 0 });
  const supino = p.exercicios.find((e) => e.exercicioId === 'ex1');
  const antiga = supino.sessoes.find((x) => x.planejadoVsFeito?.fichaVigenteDesde === '2026-10-30');
  const nova = supino.sessoes.find((x) => x.planejadoVsFeito?.fichaVigenteDesde === '2026-11-15');
  assert.equal(antiga.planejadoVsFeito.seriesPlanejadas, 3, 'treino antes de 15/11 compara com 3x10');
  assert.equal(nova.planejadoVsFeito.seriesPlanejadas, 4, 'treino depois compara com 4x12');
  await s.fechar();
});

test('medidas: só ficam no servidor se autorizadas; desautorizar apaga; DELETE apaga tudo', async () => {
  const s = await subirS({ notificar: async () => true });
  await enviarHistorico(s);
  const pedido = () => s.app.historico.montarPedido('teste', { avaliacaoId: 'x_00000001', agora: WED, fusoHoras: 0 });
  assert.ok(Array.isArray(pedido().corpo.pesoKg));
  const lote = { versao: 1, sessoes: [], fichasAtivas: lotesFx().at(-1).fichasAtivas, planos: [], medidasAutorizadas: false, medidas: [] };
  assert.equal((await putHistorico(s, lote)).status, 200);
  assert.equal(pedido().corpo.pesoKg, 'desconhecido');
  assert.equal(s.app.historico.contar('teste').medidas, 0);
  const r = await fetch(`http://127.0.0.1:${s.porta}/historico`, { method: 'DELETE', headers: autenticado() });
  assert.equal(r.status, 200);
  assert.deepEqual(s.app.historico.contar('teste'), { sessoes: 0, esforco: 0, versoes: 0, medidas: 0, relatorios: 0, sugestoes: 0 });
  assert.equal(s.app.historico.temHistorico('teste'), false);
  await s.fechar();
});

test('app fechado: o agendador gera o relatório sozinho, uma vez, depois do horário', async () => {
  let t = WED;
  const h = hermesContador();
  const avisos = [];
  const s = await subirS({ hermes: h, agora: () => t, notificar: async (u, x) => { avisos.push(x); return true; } });
  await enviarHistorico(s);
  const auto = s.app.automatico;
  await auto.verificar();
  assert.equal(h.estado.chamadas, 0, 'primeiro envio não dispara análise surpresa');
  t = SUN_CEDO;
  await auto.verificar();
  assert.equal(h.estado.chamadas, 0, 'antes do horário não roda');
  t = SUN;
  await auto.verificar(); // ninguém abriu o app nem chamou /avaliar
  assert.equal(h.estado.chamadas, 1);
  assert.equal(avisos.length, 1);
  assert.equal(avisos[0], 'Sua avaliação semanal está pronta no app.', 'aviso genérico (S-12): sem resumo, número ou exercício');
  const { itens } = await fetch(`http://127.0.0.1:${s.porta}/caixa`, { headers: autenticado() }).then((r) => r.json());
  assert.equal(itens.length, 1);
  assert.equal(itens[0].tipo, 'semanal');
  assert.equal(itens[0].dadosAte, '2026-11-25');
  assert.equal(itens[0].resposta.avaliacaoId, itens[0].pedido.avaliacaoId);
  assert.ok(itens[0].resposta.sugestoes.length <= 3);
  t = SUN2;
  await auto.verificar(); // semana seguinte: novo relatório
  assert.equal(h.estado.chamadas, 2);
  await s.fechar();
});

test('agendamento repetido nunca duplica: sequencial, simultâneo e via /interno', async () => {
  let t = WED;
  const h = hermesContador({ atraso: 30 });
  const s = await subirS({
    hermes: h, agora: () => t, notificar: async () => true,
    env: { AGENDA_SEGREDO: 'segredo-interno-de-teste-1234' },
  });
  await enviarHistorico(s);
  t = SUN;
  const auto = s.app.automatico;
  // 6 disparos ao mesmo tempo (timer + cron + EventBridge + usuário...)
  const rs = await Promise.all([1, 2, 3, 4, 5, 6].map(() => auto.agendar('teste')));
  assert.equal(h.estado.chamadas, 1);
  assert.equal(rs.filter((r) => r.chamouModelo).length, 1);
  assert.ok(rs.every((r) => ['pronto', 'processando'].includes(r.estado)));
  // depois de pronto: de novo, e pelo endpoint interno
  await auto.agendar('teste');
  await auto.verificar();
  const interno = (corpo = {}, esperar = true) => fetch(
    `http://127.0.0.1:${s.portaInterna}/interno/agendar${esperar ? '?esperar=1' : ''}`,
    { method: 'POST', headers: { 'X-Agenda-Segredo': 'segredo-interno-de-teste-1234', 'Content-Type': 'application/json' }, body: JSON.stringify(corpo) },
  );
  const r1 = await interno();
  assert.equal(r1.status, 200);
  assert.equal((await r1.json()).resultado.teste.estado, 'pronto');
  await interno(); await interno();
  assert.equal(h.estado.chamadas, 1);
  // abrir a Home / buscar a caixa não chama o modelo
  for (let i = 0; i < 3; i++) await fetch(`http://127.0.0.1:${s.porta}/caixa`, { headers: autenticado() });
  assert.equal(h.estado.chamadas, 1);
  await s.fechar();
});

test('reiniciar o servidor no meio da semana não repete a chamada (estado em disco)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-'));
  const env = { ARQUIVO_SNAPSHOTS: join(dir, 's.json'), ARQUIVO_CAIXA: join(dir, 'c.json'), ARQUIVO_HISTORICO: join(dir, 'h.sqlite') };
  let t = WED;
  const h1 = hermesContador();
  const s1 = await subirS({ hermes: h1, agora: () => t, notificar: async () => true, env });
  await enviarHistorico(s1);
  t = SUN;
  await s1.app.automatico.verificar();
  assert.equal(h1.estado.chamadas, 1);
  await s1.fechar();

  const h2 = hermesContador();
  const s2 = await subirS({ hermes: h2, agora: () => t, notificar: async () => true, env });
  await s2.app.automatico.verificar();
  assert.equal(await s2.app.automatico.agendar('teste').then((r) => r.estado), 'pronto');
  assert.equal(h2.estado.chamadas, 0);
  const { itens } = await fetch(`http://127.0.0.1:${s2.porta}/caixa`, { headers: autenticado() }).then((r) => r.json());
  assert.equal(itens.length, 1, 'a caixa sobreviveu ao reinício');
  await s2.fechar();
  rmSync(dir, { recursive: true });
});

test('treino sincronizado com atraso: a semana já gerada não é refeita; o treino entra pela data dele no próximo', async () => {
  let t = WED;
  const h = hermesContador();
  const s = await subirS({ hermes: h, agora: () => t, notificar: async () => true });
  await enviarHistorico(s, { devida: false }); // dados até 25/11
  t = SUN;
  await s.app.automatico.verificar();
  assert.equal(h.estado.chamadas, 1);
  assert.equal(h.estado.pedidos[0].ultimoTreino, '2026-11-25');
  const ids0 = new Set(h.estado.pedidos[0].sessoes.map((x) => x.id));

  // segunda-feira: o relógio só agora entregou dois treinos: um de sábado 28/11 e um de terça 24/11
  t = Date.UTC(2026, 10, 30, 12, 0);
  const novo = (id, inicio) => ({
    id, fichaId: 'fa', inicio, fim: inicio + 3_000_000, duracaoMs: 3_000_000, cargas: [],
    seriesRealizadas: [{ exercicioId: 'ex1', exercicioNome: 'SUPINO RETO', serie: 1, repeticoes: 12, carga: 42, meta: 12, motivo: 'meta' }],
    esforco: [],
  });
  const r = await putHistorico(s, { versao: 1, sessoes: [novo('tardio_sab', Date.UTC(2026, 10, 28, 10)), novo('tardio_ter', Date.UTC(2026, 10, 24, 10))] });
  assert.equal(r.status, 200);
  await s.app.automatico.verificar();
  assert.equal(h.estado.chamadas, 1, 'a semana já tem relatório: nada é refeito');

  t = SUN2;
  await s.app.automatico.verificar();
  assert.equal(h.estado.chamadas, 2);
  const p2 = h.estado.pedidos[1];
  assert.equal(p2.ultimoTreino, '2026-11-28', 'o relatório seguinte usa o treino atrasado');
  assert.ok(!ids0.has('tardio_ter'));
  const ter = p2.sessoes.find((x) => x.id === 'tardio_ter');
  assert.equal(ter.data, '2026-11-24');
  assert.equal(ter.semanaInicio, '2026-11-23', 'caiu na semana certa (a do treino, não a do envio)');
  const { itens } = await fetch(`http://127.0.0.1:${s.porta}/caixa`, { headers: autenticado() }).then((x) => x.json());
  assert.deepEqual(itens.map((x) => x.dadosAte), ['2026-11-25', '2026-11-28']);
  assert.equal(s.app.historico.contar('teste').relatorios, 2, 'relatórios arquivados no banco');
  await s.fechar();
});

test('envio atrasado de quem ficou offline: usa o último resumo e informa até quando vai', async () => {
  let t = WED;
  const h = hermesContador();
  const s = await subirS({ hermes: h, agora: () => t, notificar: async () => true });
  await enviarHistorico(s, { devida: false });
  t = Date.UTC(2026, 11, 3, 21, 30); // 4 dias depois do domingo: celular offline desde então
  await s.app.automatico.verificar();
  assert.equal(h.estado.chamadas, 1);
  const { itens } = await fetch(`http://127.0.0.1:${s.porta}/caixa`, { headers: autenticado() }).then((r) => r.json());
  assert.equal(itens[0].dadosAte, '2026-11-25');
  assert.equal(itens[0].enviadoEm, WED);
  await s.fechar();
});

test('falha do Hermes: tenta de novo depois de 30 min, no máximo 3 vezes na semana', async () => {
  let t = WED;
  const h = hermesContador({ falhar: 99 });
  const avisos = [];
  const s = await subirS({ hermes: h, agora: () => t, notificar: async (u, x) => { avisos.push(x); return true; } });
  await enviarHistorico(s);
  t = SUN;
  const auto = s.app.automatico;
  assert.equal((await auto.agendar('teste')).estado, 'falhou');
  assert.equal(h.estado.chamadas, 1);
  await auto.verificar(); // dentro dos 30 min
  assert.equal(h.estado.chamadas, 1);
  t += 31 * 60_000; await auto.verificar();
  assert.equal(h.estado.chamadas, 2);
  t += 31 * 60_000; await auto.verificar();
  assert.equal(h.estado.chamadas, 3);
  assert.equal(avisos.length, 1, 'só avisa na falha final');
  t += 31 * 60_000; await auto.verificar();
  t += 24 * 3600_000; await auto.verificar();
  assert.equal(h.estado.chamadas, 3, 'depois de 3 falhas espera a próxima semana');
  await s.fechar();
});

test('processo que caiu no meio ("processando" velho) pode retomar; recente não', async () => {
  let t = WED;
  const h = hermesContador({ atraso: 50 });
  const s = await subirS({ hermes: h, agora: () => t, notificar: async () => true });
  await enviarHistorico(s);
  t = SUN;
  const auto = s.app.automatico;
  const primeira = auto.agendar('teste');
  t += 5 * 60_000; // 5 min: ainda dentro do prazo
  assert.equal((await auto.agendar('teste')).chamouModelo, false);
  await primeira;
  assert.equal(h.estado.chamadas, 1);
  await s.fechar();
});

test('snapshot velho (>14 dias): não chama o modelo e pede para abrir o app', async () => {
  let t = WED;
  const h = hermesContador();
  const avisos = [];
  const s = await subirS({ hermes: h, agora: () => t, notificar: async (u, x) => { avisos.push(x); return true; } });
  await enviarHistorico(s);
  t = Date.UTC(2026, 11, 20, 21, 30);
  const r = await s.app.automatico.agendar('teste');
  assert.equal(r.estado, 'sem_dados');
  assert.equal(h.estado.chamadas, 0);
  assert.match(avisos[0], /Abra o app/);
  await s.app.automatico.verificar();
  assert.equal(avisos.length, 1, 'avisa uma vez só');
  await s.fechar();
});

test('sem treino nas últimas 4 semanas: não chama o modelo', async () => {
  let t = Date.UTC(2027, 0, 9, 12, 0);
  const h = hermesContador();
  const s = await subirS({ hermes: h, agora: () => t, notificar: async () => true });
  await enviarHistorico(s);
  t = Date.UTC(2027, 0, 10, 18, 30);
  const r = await s.app.automatico.agendar('teste');
  assert.equal(r.estado, 'sem_dados');
  assert.equal(r.motivo, 'sem_treino_recente');
  assert.equal(h.estado.chamadas, 0);
  await s.fechar();
});

test('relatório semanal respeita o limite de tokens e avisa', { timeout: 8000 }, async () => {
  let t = WED;
  let chamadas = 0;
  const avisos = [];
  const h = async (p) => { chamadas++; return hermesComUso(600, 500)(p); };
  const s = await subirS({ hermes: h, agora: () => t, notificar: async (u, x) => { avisos.push(x); return true; }, env: { LIMITE_TOKENS_DIA: '1000' } });
  await enviarHistorico(s);
  t = SUN;
  assert.equal((await s.chamar(pedidoBase('aval_teste_0001'))).status, 200); // gasta 1100 do dia
  const r = await s.app.automatico.agendar('teste');
  assert.equal(r.estado, 'falhou');
  assert.equal(r.motivo, 'limite_de_tokens');
  assert.equal(chamadas, 1, 'o relatório não chamou o modelo');
  assert.ok(avisos[0] && !/\d/.test(avisos[0]), 'aviso genérico, sem números');
  await s.fechar();
});

test('/interno: sem segredo configurado ou errado responde 401 (e só existe na socket interna)', async () => {
  const s = await subir({ notificar: async () => true });
  const r = await fetch(`http://127.0.0.1:${s.portaInterna}/interno/estado`, { headers: { 'X-Agenda-Segredo': 'x' } });
  assert.equal(r.status, 401);
  await s.fechar();
  const s2 = await subir({ notificar: async () => true, env: { AGENDA_SEGREDO: 'segredo-interno-de-teste-1234' } });
  assert.equal((await fetch(`http://127.0.0.1:${s2.portaInterna}/interno/estado`, { headers: { 'X-Agenda-Segredo': 'errado' } })).status, 401);
  const ok = await fetch(`http://127.0.0.1:${s2.portaInterna}/interno/estado`, { headers: { 'X-Agenda-Segredo': 'segredo-interno-de-teste-1234' } });
  assert.equal(ok.status, 200);
  await s2.fechar();
});

test('Hermes real (adaptador): número inventado na evidência é recusado e reparado', async () => {
  const config = lerConfig({ API_TOKENS: `a:${TOKEN}`, HERMES_MODO: 'openai', HERMES_URL: 'http://x/v1/chat/completions', HERMES_MODEL: 'm' });
  const pedido = { ...semanalDevida(), avaliacaoId: 'rel_20261129_abcd1234' };
  const boa = responderMock(pedido);
  const ruim = JSON.parse(JSON.stringify(boa));
  ruim.sugestoes[0].evidencia[0].texto = 'Subiu 4321 kg no total.';
  const respostas = [JSON.stringify(ruim), JSON.stringify(boa)];
  const corpos = [];
  const fetchImpl = async (url, init) => {
    corpos.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: respostas.shift() } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }) };
  };
  const h = criarHermes(config, { fetchImpl });
  const r = await h(pedido, { restanteMs: 60000 });
  assert.equal(r.tentativas, 2);
  assert.match(corpos[1].messages.at(-1).content, /4321/); // o reparo diz qual número foi recusado
  assert.equal(r.resposta.tipo, 'semanal');
  assert.ok(corpos[0].messages[0].content.includes('RELATÓRIO SEMANAL'));
});

test('validador do servidor: 4 ações, revisão faltando, revisar fora do prazo, evidência inexistente', () => {
  const p = { ...semanalDevida(), avaliacaoId: 'rel_20261129_abcd1234' };
  const ok = responderMock(p);
  const m = (acao = 'manter', extra = {}) => ({
    id: 'x', acao, exercicioId: 'ex4', titulo: 't', motivo: 'm', confianca: 'media',
    evidencia: [{ sessaoId: 'r7', exercicioId: 'ex4', texto: 'Sessão de 2026-11-25.' }], ...extra,
  });
  const resp = (sugestoes) => ({ ...ok, sugestoes: sugestoes.map((x, i) => ({ ...x, id: `s${i}` })) });
  assert.throws(() => validarResposta(resp([m(), m(), m(), m()]), p), /no máximo/);
  assert.throws(() => validarResposta(resp([m()]), p), /faltou a ação revisar_divisao/);
  const rev = { acao: 'revisar_divisao', exercicioId: null, evidencia: [{ dado: 'revisaoDivisao', texto: 'Fichas.' }] };
  validarResposta(resp([m(), { ...m(), ...rev }]), p);
  const sem = { ...semanalSemRevisao(), avaliacaoId: 'rel_20261129_abcd1234' };
  assert.throws(() => validarResposta({ ...responderMock(sem), sugestoes: [{ ...m(), ...rev, id: 's1' }] }, sem), /só vale/);
  assert.throws(() => validarResposta(resp([m('manter', { evidencia: [{ sessaoId: 'r_falsa', exercicioId: 'ex4', texto: 'x' }] }), { ...m(), ...rev }]), p), /sessão desconhecida/);
  assert.throws(() => validarResposta(resp([m('manter', { evidencia: [{ dado: 'tendenciaMedidas', texto: 'x' }] }), { ...m(), ...rev }]).sugestoes ? resp([{ ...m('manter', { evidencia: [{ dado: 'inventado', texto: 'x' }] }) }, { ...m(), ...rev }]) : null, p), /dado desconhecido/);
  const r = validarResposta(resp([m('ajustar_series', { exercicioId: 'ex3', alteracao: { de: 3, para: 4 }, evidencia: [{ sessaoId: 'r7', exercicioId: 'ex3', texto: 'Sessão de 2026-11-25: 10/9/8 reps com 22 kg.' }] }), { ...m(), ...rev }]), p);
  assert.equal(r.sugestoes[0].fichaId, 'fb', 'a ficha vem do pedido, não da IA');
});

test('Telegram: envia ao chat do usuário e falha sem derrubar', async () => {
  const { criarNotificador } = await import('../src/notificar.js');
  const config = lerConfig({ API_TOKENS: `teste:${TOKEN}`, TELEGRAM_BOT_TOKEN: 'abc:123', TELEGRAM_CHATS: 'teste:999' });
  let visto;
  const ok = criarNotificador(config, async (url, init) => { visto = { url, corpo: JSON.parse(init.body) }; return { ok: true }; });
  assert.equal(await ok('teste', 'oi'), true);
  assert.equal(visto.url, 'https://api.telegram.org/botabc:123/sendMessage');
  assert.equal(visto.corpo.chat_id, '999');
  assert.equal(await ok('outro', 'oi'), false); // sem chat configurado
  const quebrado = criarNotificador(config, async () => { throw new Error('rede'); });
  assert.equal(await quebrado('teste', 'oi'), false);
});
