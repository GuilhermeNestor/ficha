import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { sha256 } from './config.js';
import { validarPedido, Invalido } from './validar.js';
import { ErroProvedor } from './hermes.js';
import { criarAutomatico } from './automatico.js';
import { abrirHistorico } from './historico.js';
import { criarNotificador } from './notificar.js';
import { criarConsultas } from './consultas.js';
import { criarMcp } from './mcp.js';
import { criarAgente } from './agente.js';
import { randomUUID } from 'node:crypto';
import { criarUso, estimarTokens, verificarOrcamento, custo } from './uso.js';

const HORA = 3600_000;
const DIA = 24 * HORA;
const VALIDADE_IDEMPOTENCIA = DIA;

function igual(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function criarApp({ config, hermes, log, agora = Date.now, uso: usoInjetado = null, automatico: autoInjetado = null, notificar = null, historico: histInjetado = null }) {
  const uso = usoInjetado ?? criarUso({ arquivo: config.arquivoUso, fusoHoras: config.fusoHoras, agora });
  const historico = histInjetado ?? abrirHistorico(config.arquivoHistorico || ':memory:');
  // Ferramentas do agente (MCP) e cliente do Hermes Agent. A revisão semanal pelo agente usa a MESMA
  // conversa do chat e as mesmas ferramentas; o servidor continua dono do agendamento.
  const consultas = criarConsultas({ historico, config });
  const mcp = criarMcp({ consultas, agora, log });
  const agente = criarAgente({ config });
  const hermesDaRevisao = config.modo === 'agente' ? agente.criarRevisao({ mcp }) : hermes;
  historico.chatFecharPendentes();
  const automatico = autoInjetado ?? criarAutomatico({
    config, hermes: hermesDaRevisao, uso, historico, log, notificar: notificar ?? criarNotificador(config), agora,
  });
  const ultimoRodarAgora = new Map();
  // usuario -> instantes (ms) das avaliações que chamaram o modelo
  const usoPorUsuario = new Map();
  // "usuario:chave" -> { estado, hash, resposta, expira }
  const idempotencia = new Map();
  let emAndamento = 0;

  const limpeza = setInterval(() => {
    const t = agora();
    for (const [k, v] of idempotencia) if (v.expira < t) idempotencia.delete(k);
    for (const [u, lista] of usoPorUsuario) {
      const recentes = lista.filter((x) => t - x < DIA);
      if (recentes.length) usoPorUsuario.set(u, recentes);
      else usoPorUsuario.delete(u);
    }
  }, 60_000);
  limpeza.unref();

  function responder(res, status, corpo, extra = {}) {
    const texto = JSON.stringify(corpo);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(texto),
      ...extra,
    });
    res.end(texto);
    return Buffer.byteLength(texto);
  }

  function usuarioDoToken(req) {
    const cab = req.headers.authorization ?? '';
    const m = /^Bearer\s+(.+)$/i.exec(cab);
    if (!m) return null;
    const hash = sha256(m[1].trim());
    for (const [h, usuario] of config.tokens) if (igual(h, hash)) return usuario;
    return null;
  }

  function lerCorpo(req, maximo = config.maxCorpoBytes) {
    return new Promise((resolve, reject) => {
      const partes = [];
      let total = 0;
      req.on('data', (c) => {
        total += c.length;
        if (total > maximo) {
          reject(Object.assign(new Error('grande'), { codigo: 'corpo_grande' }));
          req.destroy();
          return;
        }
        partes.push(c);
      });
      req.on('end', () => resolve({ buffer: Buffer.concat(partes), bytes: total }));
      req.on('error', reject);
    });
  }

  function consumirLimite(usuario) {
    const t = agora();
    const lista = (usoPorUsuario.get(usuario) ?? []).filter((x) => t - x < DIA);
    const naHora = lista.filter((x) => t - x < HORA);
    if (naHora.length >= config.limitePorHora) {
      const espera = Math.ceil((naHora[0] + HORA - t) / 1000);
      return { ok: false, espera };
    }
    if (lista.length >= config.limitePorDia) {
      const espera = Math.ceil((lista[0] + DIA - t) / 1000);
      return { ok: false, espera };
    }
    lista.push(t);
    usoPorUsuario.set(usuario, lista);
    return { ok: true };
  }

  async function tratar(req, res) {
    const inicio = agora();
    const url = new URL(req.url ?? '/', 'http://x');

    if (req.method === 'GET' && url.pathname === '/saude') {
      responder(res, 200, { ok: true, modo: config.modo });
      return;
    }
    if (url.pathname === '/mcp') {
      // Ferramentas de consulta para o Hermes Agent. Token próprio (AGENTE_TOKENS), só leitura.
      const cab = req.headers.authorization ?? '';
      const m = /^Bearer\s+(.+)$/i.exec(cab);
      const hashAg = m ? sha256(m[1].trim()) : null;
      let uAg = null;
      if (hashAg) for (const [h, usuario] of config.tokensAgente) if (igual(h, hashAg)) uAg = usuario;
      if (!uAg) {
        log('recusado', { status: 401, codigo: 'mcp_nao_autorizado' });
        responder(res, 401, { erro: 'nao_autorizado' }, { 'WWW-Authenticate': 'Bearer' });
        return;
      }
      if (req.headers.origin) { // um navegador não é o agente
        responder(res, 403, { erro: 'origem_nao_permitida' });
        return;
      }
      if (req.method !== 'POST') {
        responder(res, 405, { erro: 'metodo_nao_permitido' }, { Allow: 'POST' });
        return;
      }
      let corpoMcp;
      try {
        corpoMcp = JSON.parse((await lerCorpo(req, 64 * 1024)).buffer.toString('utf8'));
      } catch (e) {
        if (e.codigo === 'corpo_grande') { if (!res.headersSent) responder(res, 413, { erro: 'corpo_grande_demais' }, { Connection: 'close' }); return; }
        responder(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON inválido.' } });
        return;
      }
      const r = mcp.tratar(uAg, corpoMcp);
      if (r.corpo === null) { res.writeHead(202); res.end(); } else responder(res, r.status, r.corpo);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/uso') {
      const usuario = usuarioDoToken(req);
      if (!usuario) {
        responder(res, 401, { erro: 'nao_autorizado' }, { 'WWW-Authenticate': 'Bearer' });
        return;
      }
      const dia = uso.somar({ usuario, dias: 1 });
      const mes = uso.somarMes({ usuario });
      responder(res, 200, {
        hoje: { ...dia, limite: config.limiteTokensDia || null },
        mes: { ...mes, limite: config.limiteTokensMes || null },
        gastoMesGlobal: custo(uso.somarMes(), config),
        limiteGastoMes: config.limiteGastoMes || null,
        proximaAnalise: config.agendaAtiva ? automatico.proxima() : null,
      });
      return;
    }
    if (url.pathname === '/interno/agendar' || url.pathname === '/interno/estado') {
      // Para cron / EventBridge / testes na EC2. Fora do alcance da internet
      // (o Caddyfile bloqueia /interno) e protegido por segredo próprio.
      const dado = req.headers['x-agenda-segredo'];
      if (!config.agendaSegredo || typeof dado !== 'string' || !igual(sha256(dado), sha256(config.agendaSegredo))) {
        log('recusado', { status: 404, codigo: 'interno_sem_segredo' });
        responder(res, 404, { erro: 'nao_encontrado' });
        return;
      }
      if (url.pathname === '/interno/estado' && req.method === 'GET') {
        responder(res, 200, {
          semana: automatico.chaveAgenda(),
          proximaAnalise: automatico.proxima(),
          usuarios: Object.fromEntries(automatico.usuariosComSnapshot().map((x) => [x, automatico.estado(x)])),
        });
        return;
      }
      if (url.pathname === '/interno/agendar' && req.method === 'POST') {
        let corpo = {};
        try {
          const c = await lerCorpo(req, 4096);
          if (c.bytes) corpo = JSON.parse(c.buffer.toString('utf8'));
        } catch {
          responder(res, 400, { erro: 'json_invalido' });
          return;
        }
        if (corpo.semana != null && !/^\d{4}-\d{2}-\d{2}$/.test(String(corpo.semana))) {
          responder(res, 422, { erro: 'semana_invalida' });
          return;
        }
        const alvo = corpo.usuario ? [String(corpo.usuario)] : automatico.usuariosComSnapshot();
        const opcoes = { ...(corpo.semana ? { semana: corpo.semana } : {}), refazer: corpo.refazer === true };
        const rodar = async () => {
          const r = {};
          for (const x of alvo) r[x] = await automatico.agendar(x, opcoes);
          return r;
        };
        if (url.searchParams.get('esperar') === '1') {
          responder(res, 200, { resultado: await rodar() });
        } else {
          rodar().catch(() => log('erro', { codigo: 'interno_agendar' }));
          responder(res, 202, { ok: true });
        }
        return;
      }
      responder(res, 405, { erro: 'metodo_nao_permitido' });
      return;
    }
    const rotasAuto = ['/historico', '/historico/estado', '/caixa', '/caixa/lido', '/automatico/rodar-agora', '/automatico/config', '/chat'];
    if (rotasAuto.includes(url.pathname)) {
      const u = usuarioDoToken(req);
      if (!u) {
        log('recusado', { status: 401, codigo: 'nao_autorizado' });
        responder(res, 401, { erro: 'nao_autorizado' }, { 'WWW-Authenticate': 'Bearer' });
        return;
      }
      const lerJson = async (max) => {
        if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
          responder(res, 415, { erro: 'use_application_json' });
          return undefined;
        }
        try {
          const c = await lerCorpo(req, max);
          return JSON.parse(c.buffer.toString('utf8'));
        } catch (e) {
          if (e.codigo === 'corpo_grande') {
            if (!res.headersSent) responder(res, 413, { erro: 'corpo_grande_demais' }, { Connection: 'close' });
          } else {
            responder(res, 400, { erro: 'json_invalido' });
          }
          return undefined;
        }
      };
      if (url.pathname === '/historico' && req.method === 'PUT') {
        const corpo = await lerJson(512 * 1024);
        if (corpo === undefined) return;
        try {
          const r = automatico.receberHistorico(u, corpo);
          log('historico', { usuario: u, status: 200, sessoes: r.sessoes, versoes: r.versoes });
          responder(res, 200, r);
        } catch (e) {
          if (!(e instanceof Invalido)) throw e;
          log('historico', { usuario: u, status: 422, codigo: 'historico_invalido' });
          responder(res, 422, { erro: 'historico_invalido', detalhe: e.message });
        }
        return;
      }
      if (url.pathname === '/historico/estado' && req.method === 'GET') {
        responder(res, 200, historico.estadoPublico(u));
        return;
      }
      if (url.pathname === '/automatico/config' && req.method === 'PUT') {
        // O app liga/desliga a revisão semanal. Desligada: o servidor não dispara mais (nem ao ligar atrasado).
        const corpo = await lerJson(4 * 1024);
        if (corpo === undefined) return;
        if (typeof corpo?.revisaoAtiva !== 'boolean') { responder(res, 422, { erro: 'revisaoAtiva_deve_ser_booleano' }); return; }
        historico.definirRevisaoAtiva(u, corpo.revisaoAtiva);
        log('automatico', { usuario: u, status: 200, codigo: corpo.revisaoAtiva ? 'revisao_ligada' : 'revisao_desligada' });
        responder(res, 200, { revisaoAtiva: corpo.revisaoAtiva, proximaAnalise: corpo.revisaoAtiva && config.agendaAtiva ? automatico.proxima() : null });
        return;
      }
      if (url.pathname === '/chat' && req.method === 'GET') {
        const apos = Number.parseInt(url.searchParams.get('apos') ?? '0', 10);
        responder(res, 200, {
          mensagens: historico.chatListar(u, { apos: Number.isFinite(apos) && apos >= 0 ? apos : 0, limite: 100 }),
          agente: agente.conectado ? 'conectado' : 'demonstracao',
        });
        return;
      }
      if (url.pathname === '/chat' && req.method === 'POST') {
        const corpo = await lerJson(16 * 1024);
        if (corpo === undefined) return;
        const texto = typeof corpo?.mensagem === 'string' ? corpo.mensagem.trim() : '';
        const idMsg = typeof corpo?.id === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(corpo.id) ? corpo.id : null;
        if (!texto || texto.length > 2000 || !idMsg) {
          responder(res, 422, { erro: 'mensagem_invalida', detalhe: 'Envie "mensagem" (até 2000 caracteres) e "id" (8 a 64 letras, números, _ ou -).' });
          return;
        }
        const jaTem = historico.chatObter(u, idMsg);
        if (jaTem) { // mesmo envio repetido (rede ruim): não chama o agente de novo
          responder(res, 200, { id: `${idMsg}_r`, repetido: true });
          return;
        }
        if (historico.chatContarUltimaHora(u, agora()) >= config.agente.limiteChatPorHora) {
          responder(res, 429, { erro: 'muitas_mensagens' }, { 'Retry-After': '600' });
          return;
        }
        const bloqueio = verificarOrcamento(uso, config, u);
        if (bloqueio) { responder(res, 429, { erro: 'limite_de_tokens' }); return; }
        historico.chatAdicionar(u, { id: idMsg, papel: 'usuario', texto, estado: 'enviada' }, agora());
        const idResp = `${idMsg}_r`;
        historico.chatAdicionar(u, { id: idResp, papel: 'assistente', texto: '', estado: 'processando' }, agora());
        responder(res, 202, { id: idResp, estado: 'processando' });
        // Em segundo plano: o celular consulta GET /chat até a resposta chegar (o agente pode demorar).
        agente.responderChat({ usuario: u, mensagem: texto, consultas, idempotencia: idMsg })
          .then((r) => {
            if (r.uso) uso.registrar(u, r.uso.entrada, r.uso.saida);
            historico.chatAtualizar(u, idResp, { texto: r.texto, estado: r.demonstracao ? 'demonstracao' : 'pronta' });
            log('chat', { usuario: u, status: 200, tokensEntrada: r.uso?.entrada ?? 0, tokensSaida: r.uso?.saida ?? 0 });
          })
          .catch((e) => {
            const codigo = e instanceof ErroProvedor ? e.codigo : 'erro_interno';
            historico.chatAtualizar(u, idResp, { texto: 'Não consegui responder agora. Tente de novo em instantes.', estado: 'falhou' });
            log('chat', { usuario: u, status: 502, codigo });
          });
        return;
      }
      if (url.pathname === '/historico' && req.method === 'DELETE') {
        historico.apagarUsuario(u); // remoção de tudo o que o servidor guardou do usuário
        log('historico', { usuario: u, status: 200, codigo: 'apagado' });
        responder(res, 200, { apagado: true });
        return;
      }
      if (url.pathname === '/caixa' && req.method === 'GET') {
        responder(res, 200, { itens: automatico.listarCaixa(u) });
        return;
      }
      if (url.pathname === '/caixa/lido' && req.method === 'POST') {
        const corpo = await lerJson(16 * 1024);
        if (corpo === undefined) return;
        if (!Array.isArray(corpo.ids) || corpo.ids.some((x) => typeof x !== 'string')) {
          responder(res, 422, { erro: 'ids_invalidos' });
          return;
        }
        automatico.marcarLidos(u, corpo.ids);
        responder(res, 200, { ok: true });
        return;
      }
      if (url.pathname === '/automatico/rodar-agora' && req.method === 'POST') {
        const ultimo = ultimoRodarAgora.get(u) ?? 0;
        if (agora() - ultimo < HORA) {
          responder(res, 429, { erro: 'aguarde_1_hora' }, { 'Retry-After': '3600' });
          return;
        }
        ultimoRodarAgora.set(u, agora());
        // Teste pelo app: usa a data de hoje como "semana", então no máximo um
        // relatório de teste por dia (repetir não chama o modelo de novo).
        const hoje = new Date(agora() + config.fusoHoras * 3600_000).toISOString().slice(0, 10);
        automatico.agendar(u, { semana: hoje, manual: true }).catch(() => log('erro', { usuario: u, codigo: 'rodar_agora' }));
        responder(res, 202, { ok: true, aviso: 'analise_iniciada' });
        return;
      }
      responder(res, 405, { erro: 'metodo_nao_permitido' });
      return;
    }
    if (url.pathname !== '/avaliar') {
      responder(res, 404, { erro: 'nao_encontrado' });
      return;
    }
    if (req.method !== 'POST') {
      responder(res, 405, { erro: 'metodo_nao_permitido' }, { Allow: 'POST' });
      return;
    }

    // 1. Autenticação
    const usuario = usuarioDoToken(req);
    if (!usuario) {
      log('recusado', { status: 401, codigo: 'nao_autorizado' });
      responder(res, 401, { erro: 'nao_autorizado' }, { 'WWW-Authenticate': 'Bearer' });
      return;
    }

    const fim = (status, campos = {}) =>
      log('avaliacao', { usuario, status, ms: agora() - inicio, modo: config.modo, ...campos });

    // 2. Formato
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
      fim(415, { codigo: 'tipo_invalido' });
      responder(res, 415, { erro: 'use_application_json' });
      return;
    }
    const chave = req.headers['idempotency-key'];
    if (typeof chave !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(chave)) {
      fim(400, { codigo: 'sem_idempotency_key' });
      responder(res, 400, { erro: 'idempotency_key_invalida' });
      return;
    }

    let corpo;
    try {
      corpo = await lerCorpo(req);
    } catch (e) {
      if (e.codigo === 'corpo_grande') {
        fim(413, { codigo: 'corpo_grande' });
        if (!res.headersSent) responder(res, 413, { erro: 'pedido_grande_demais' }, { Connection: 'close' });
      }
      return;
    }

    let pedido;
    try {
      pedido = JSON.parse(corpo.buffer.toString('utf8'));
    } catch {
      fim(400, { codigo: 'json_invalido', bytesPedido: corpo.bytes });
      responder(res, 400, { erro: 'json_invalido' });
      return;
    }

    try {
      validarPedido(pedido);
      if (pedido.avaliacaoId !== chave) {
        throw new Invalido('Idempotency-Key diferente de avaliacaoId.');
      }
    } catch (e) {
      if (!(e instanceof Invalido)) throw e;
      fim(422, { codigo: 'pedido_invalido', bytesPedido: corpo.bytes });
      responder(res, 422, { erro: 'pedido_invalido', detalhe: e.message });
      return;
    }

    const avaliacao = chave;
    const base = { avaliacao, tipo: pedido.tipo, bytesPedido: corpo.bytes };

    // 3. Idempotência: mesma chave não gera outra chamada ao modelo
    const hashPedido = createHash('sha256').update(corpo.buffer).digest('hex');
    const idem = `${usuario}:${chave}`;
    const existente = idempotencia.get(idem);
    if (existente && existente.expira >= agora()) {
      if (existente.hash !== hashPedido) {
        fim(422, { ...base, codigo: 'chave_reutilizada' });
        responder(res, 422, { erro: 'chave_reutilizada_com_outro_pedido' });
        return;
      }
      if (existente.estado === 'processando') {
        fim(409, { ...base, codigo: 'em_processamento' });
        responder(res, 409, { erro: 'em_processamento' }, { 'Retry-After': '5' });
        return;
      }
      const bytes = responder(res, 200, existente.resposta, { 'Idempotent-Replay': 'true' });
      fim(200, { ...base, replay: true, bytesResposta: bytes });
      return;
    }

    // 4a. Pedido grande demais para o orçamento
    if (estimarTokens(corpo.buffer.toString('utf8')) > config.maxTokensPedido) {
      fim(413, { ...base, codigo: 'pedido_acima_do_limite_de_tokens' });
      responder(res, 413, { erro: 'pedido_grande_demais' });
      return;
    }

    // 4b. Orçamento de tokens (e gasto, se houver preços)
    const estourou = verificarOrcamento(uso, config, usuario);
    if (estourou) {
      fim(429, { ...base, codigo: estourou.codigo });
      responder(res, 429, { erro: estourou.codigo }, { 'Retry-After': String(estourou.espera) });
      return;
    }

    // 4c. Limites de frequência (repetição já respondida acima não gasta cota)
    const limite = consumirLimite(usuario);
    if (!limite.ok) {
      fim(429, { ...base, codigo: 'limite_de_uso' });
      responder(res, 429, { erro: 'limite_de_uso' }, { 'Retry-After': String(limite.espera) });
      return;
    }
    if (emAndamento >= config.maxSimultaneas) {
      fim(503, { ...base, codigo: 'servidor_ocupado' });
      responder(res, 503, { erro: 'servidor_ocupado' }, { 'Retry-After': '10' });
      return;
    }

    // 5. Chama o modelo
    idempotencia.set(idem, {
      estado: 'processando',
      hash: hashPedido,
      resposta: null,
      expira: agora() + VALIDADE_IDEMPOTENCIA,
    });
    emAndamento++;
    try {
      const restanteMs = config.prazoTotalMs - (agora() - inicio);
      const { resposta, tentativas, uso: gasto } = await hermes(pedido, { restanteMs });
      if (gasto) uso.registrar(usuario, gasto.entrada, gasto.saida);
      idempotencia.set(idem, {
        estado: 'pronta',
        hash: hashPedido,
        resposta,
        expira: agora() + VALIDADE_IDEMPOTENCIA,
      });
      const bytes = responder(res, 200, resposta);
      fim(200, {
        ...base, bytesResposta: bytes, tentativasModelo: tentativas,
        tokensEntrada: gasto?.entrada ?? 0, tokensSaida: gasto?.saida ?? 0,
      });
    } catch (e) {
      // Falha não fica guardada: o app pode tentar de novo com a mesma chave.
      idempotencia.delete(idem);
      // Tokens gastos em chamadas que falharam também contam.
      if (e instanceof ErroProvedor && e.uso) uso.registrar(usuario, e.uso.entrada, e.uso.saida);
      if (e instanceof ErroProvedor) {
        const status = e.codigo === 'provedor_timeout' ? 504 : 502;
        fim(status, { ...base, codigo: e.codigo });
        responder(res, status, { erro: e.codigo });
      } else if (e instanceof Invalido) {
        fim(502, { ...base, codigo: 'resposta_invalida' });
        responder(res, 502, { erro: 'resposta_invalida' });
      } else {
        fim(500, { ...base, codigo: 'erro_interno' });
        responder(res, 500, { erro: 'erro_interno' });
      }
    } finally {
      emAndamento--;
    }
  }

  const servidor = http.createServer((req, res) => {
    tratar(req, res).catch(() => {
      log('erro', { codigo: 'excecao' });
      if (!res.headersSent) responder(res, 500, { erro: 'erro_interno' });
      else res.end();
    });
  });
  servidor.requestTimeout = 30_000;
  servidor.headersTimeout = 15_000;
  servidor.on('close', () => { clearInterval(limpeza); automatico.parar(); if (!histInjetado) { try { historico.fechar(); } catch { /* já fechado */ } } });
  servidor.automatico = automatico;
  servidor.historico = historico;
  return servidor;
}
