// API HTTP do FP. Dois sockets (SEGURANCA.md §3.3), as duas a partir da MESMA tabela de rotas (rotas.js):
//   publica (8080): rotas do app, atrás do Tailscale Serve.   interna (8081): /mcp, /interno/*, /saude.
// `criarApp` devolve o servidor da socket PÚBLICA; `.interno` é o da interna; `.escutar(...)` abre os dois.
// Autenticação: função injetada `autenticar(req, tipos)` -> { tipo, usuario, tokenId } | null
// (a implementação padrão abaixo é a temporária, por token/segredo do config; auth.js, da Fase 4, a substitui).
import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { validarPedido, Invalido } from './validar.js';
import { ErroProvedor } from './hermes.js';
import { criarAutomatico } from './automatico.js';
import { abrirHistorico } from './historico.js';
import { criarNotificador } from './notificar.js';
import { criarConsultas } from './consultas.js';
import { criarMcp } from './mcp.js';
import { criarAgente, MAX_TEXTO_CHAT } from './agente.js';
import { criarAutenticador } from './auth.js';
import { criarUso, estimarTokens, verificarOrcamento, custo } from './uso.js';
import { resolverRota, ROTAS } from './rotas.js';
import { calendario } from './resumo.js';

const HORA = 3600_000;
const DIA = 24 * HORA;
const VALIDADE_IDEMPOTENCIA = DIA;
const API_VERSAO = 4;
const ID_CHAT = /^[A-Za-z0-9_-]{8,70}$/;
const CURSOR = /^\d{1,15}$/;


export function criarApp({
  config, hermes, log, agora = Date.now, uso: usoInjetado = null, automatico: autoInjetado = null,
  notificar = null, historico: histInjetado = null, autenticar: autenticarInjetado = null, agente: agenteInjetado = null,
  mcp: mcpInjetado = null,
}) {
  const uso = usoInjetado ?? criarUso({ arquivo: config.arquivoUso, fusoHoras: config.fusoHoras, agora });
  const historico = histInjetado ?? abrirHistorico(config.arquivoHistorico || ':memory:');
  // Ferramentas do agente (MCP) e cliente do Hermes Agent. A revisão semanal pelo agente usa a MESMA
  // conversa do chat e as mesmas ferramentas; o servidor continua dono do agendamento.
  const consultas = criarConsultas({ historico, config });
  const mcp = mcpInjetado ?? criarMcp({ consultas, agora, log });
  const agente = agenteInjetado ?? criarAgente({ config, agora });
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

  // ---- autenticação (auth.js). Padrão sem limites de taxa e só com os tokens do config (testes);
  // o index.js injeta o autenticador de produção (tokens.sqlite + limites). ----
  const autenticarPadrao = criarAutenticador({ config, store: null, legado: true, limitar: false, agora, log });
  const autenticar = autenticarInjetado ?? autenticarPadrao;

  function lerCorpo(req, maximo) {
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

  const padraoAgenda = () => ({ diaSemana: config.agendaDia, hora: config.agendaHora, fuso: config.fusoIana ?? null });
  const proximaDe = (u) => (config.agendaAtiva && historico.revisaoAtiva(u) ? automatico.proxima(u) : null);
  const diaLocal = calendario(config.fusoHoras).dia;

  // ---------------------------------------------------------------------------
  // Handlers (um por rota da tabela). `c` = { req, res, url, auth, usuario, rota, json(), inicio }
  // ---------------------------------------------------------------------------
  const handlers = {};

  handlers.saude = (c) => { responder(c.res, 200, { ok: true }); };

  handlers.mcp = async (c) => {
    const corpo = await c.json({ mcp: true });
    if (corpo === undefined) return;
    const r = mcp.tratar(c.usuario, corpo);
    if (r.corpo === null) { c.res.writeHead(202); c.res.end(); } else responder(c.res, r.status, r.corpo);
  };

  handlers.uso = (c) => {
    const usuario = c.usuario;
    const dia = uso.somar({ usuario, dias: 1 });
    const mes = uso.somarMes({ usuario });
    responder(c.res, 200, {
      hoje: { ...dia, limite: config.limiteTokensDia || null },
      mes: { ...mes, limite: config.limiteTokensMes || null },
      gastoMesGlobal: custo(uso.somarMes(), config),
      limiteGastoMes: config.limiteGastoMes || null,
      proximaAnalise: proximaDe(usuario),
    });
  };

  handlers.status = async (c) => {
    const u = c.usuario;
    const ag = await agente.estado();
    const est = historico.estadoPublico(u);
    const ultimoMs = historico.ultimoTreinoMs(u);
    const mc = est.marcadores;
    const pendencias = [];
    if (est.conflitosAbertos > 0) pendencias.push({ tipo: 'conflito_ficha', quantidade: est.conflitosAbertos, itens: historico.conflitosAbertos(u).map((x) => x.id) });
    const pend = historico.chatPendentes(u);
    if (pend.length) pendencias.push({ tipo: 'resposta_do_chat_pendente', quantidade: pend.length, ids: pend });
    const naoLidas = automatico.listarCaixa(u).length;
    if (naoLidas) pendencias.push({ tipo: 'avaliacao_na_caixa', quantidade: naoLidas });
    const def = historico.defasagem(u);
    if (def.atrasado) pendencias.push({ tipo: 'dados_do_app_atrasados', sessoesFaltando: def.sessoesFaltando });
    if (!est.consentimentos.historico) pendencias.push({ tipo: 'historico_sem_consentimento' });
    const cfg = historico.configEfetiva(u, padraoAgenda());
    const proxima = proximaDe(u);
    const mes = uso.somarMes({ usuario: u });
    responder(c.res, 200, {
      ok: true, api: API_VERSAO, servidorId: historico.servidorId(), usuario: u, tokenId: c.auth?.tokenId ?? null,
      horaServidor: agora(),
      agente: ag.estado, agenteVerificadoEm: ag.verificadoEm,
      hermes: { estado: ag.estado, verificadoEm: ag.verificadoEm, modo: config.modo === 'mock' ? 'demo' : config.modo },
      revisaoAtiva: cfg.revisaoAtiva, config: cfg,
      proximaAnalise: proxima, proximaAvaliacao: proxima ? { em: proxima, semana: automatico.chaveAgenda(agora(), u) } : null,
      dadosAte: ultimoMs == null ? null : diaLocal(ultimoMs),
      ultimoEnvioConfirmado: est.enviadoEm,
      ultimoRegistro: {
        sessoes: mc.sessoes.maisRecente, versoes: mc.versoes.maisRecente, medidas: mc.medidas.maisRecente,
        sugestoes: mc.sugestoes.maisRecente, chatSeq: est.chat,
      },
      contagens: { sessoes: est.sessoes, versoes: est.versoes, medidas: est.medidas, sugestoes: est.sugestoes, relatorios: est.relatorios },
      declarado: est.declarado,
      pendencias,
      usoMes: { ...mes, limite: config.limiteTokensMes || null },
    });
  };

  handlers.historico_put = async (c) => {
    const corpo = await c.json();
    if (corpo === undefined) return;
    const u = c.usuario;
    try {
      const r = automatico.receberHistorico(u, corpo);
      log('historico', { usuario: u, status: 200, sessoes: r.sessoes, versoes: r.versoes });
      responder(c.res, 200, r);
    } catch (e) {
      if (!(e instanceof Invalido)) throw e;
      log('historico', { usuario: u, status: 422, codigo: 'historico_invalido' });
      responder(c.res, 422, { erro: 'historico_invalido', detalhe: e.message });
    }
  };

  handlers.historico_estado = (c) => {
    const inicio = Number(c.url.searchParams.get('inicio') ?? 0);
    if (!Number.isSafeInteger(inicio) || inicio < 0) return responder(c.res, 422, { erro: 'inicio_invalido' });
    responder(c.res, 200, historico.estadoPublico(c.usuario, { detalhe: c.url.searchParams.get('detalhe') === '1', inicio }));
  };

  handlers.historico_delete = (c) => {
    historico.apagarUsuario(c.usuario); // remoção de tudo o que o servidor guardou do usuário
    automatico.apagarUsuario?.(c.usuario);
    log('historico', { usuario: c.usuario, status: 200, codigo: 'apagado' });
    responder(c.res, 200, { apagado: true });
  };

  handlers.config_put = async (c) => {
    // Configuração versionada (revisão + atualizadoEm). `baseRevisao` = a revisão que o app tinha: se o
    // servidor já passou dela, nada é aplicado (409) e o app adota a configuração efetiva devolvida.
    const corpo = await c.json();
    if (corpo === undefined) return;
    const u = c.usuario;
    let r;
    try {
      const geracao = historico.geracaoPrivacidade(u);
      r = historico.atualizarConfig(u, corpo, padraoAgenda(), agora());
      if (geracao !== historico.geracaoPrivacidade(u)) automatico.limparCaixa(u);
    } catch (e) {
      if (!(e instanceof Invalido)) throw e;
      responder(c.res, 422, { erro: 'config_invalida', detalhe: e.message });
      return;
    }
    if (r.aplicado) log('automatico', { usuario: u, status: 200, codigo: r.config.revisaoAtiva ? 'revisao_ligada' : 'revisao_desligada' });
    responder(c.res, r.conflito ? 409 : 200, {
      ...r.config, aplicado: r.aplicado, ...(r.conflito ? { conflito: true } : {}), proximaAnalise: proximaDe(u),
    });
  };

  handlers.chat_get = (c) => {
    const u = c.usuario;
    const p = c.url.searchParams;
    const apos = p.get('apos'); const antes = p.get('antes'); const idq = p.get('id'); const lim = p.get('limite');
    const erro = (detalhe) => responder(c.res, 422, { erro: 'parametros_invalidos', detalhe });
    if ((apos != null && !CURSOR.test(apos)) || (antes != null && !CURSOR.test(antes))) return erro('apos/antes devem ser inteiros.');
    if (apos != null && antes != null) return erro('use apos OU antes.');
    if (idq != null && (apos != null || antes != null)) return erro('id não combina com apos/antes.');
    if (idq != null && !ID_CHAT.test(idq)) return erro('id inválido.');
    let limite = 50;
    if (lim != null) {
      limite = /^\d{1,3}$/.test(lim) ? Number(lim) : 0;
      if (limite < 1 || limite > 100) return erro('limite deve ser 1 a 100.');
    }
    let msgs;
    if (idq != null) {
      const m = historico.chatObter(u, idq);
      if (!m) { responder(c.res, 404, { erro: 'nao_encontrado' }); return; }
      msgs = [{ seq: m.seq, id: m.id, papel: m.papel, texto: m.texto, estado: m.estado, criadoEm: m.criado_em }];
    } else if (apos != null) msgs = historico.chatListar(u, { apos: Number(apos), limite });
    else if (antes != null) msgs = historico.chatListarAntes(u, { antes: Number(antes), limite });
    else msgs = historico.chatUltimas(u, limite);
    msgs = msgs.map((m) => (m.papel === 'assistente' ? { ...m, texto: m.texto.slice(0, MAX_TEXTO_CHAT) } : m));
    const ultima = msgs.at(-1)?.seq ?? null;
    const primeira = msgs[0]?.seq ?? null;
    const corpo = {
      mensagens: msgs,
      proximoApos: ultima ?? (apos != null ? Number(apos) : null),
      maisAntigas: primeira != null ? historico.chatExisteAntes(u, primeira) : (antes != null ? historico.chatExisteAntes(u, Number(antes)) : false),
      maisNovas: ultima != null ? historico.chatExisteApos(u, ultima) : false,
      pendentes: historico.chatPendentes(u),
      agente: agente.conectado ? 'conectado' : agente.demo ? 'demonstracao' : 'indisponivel',
    };
    if (idq != null) corpo.pendente = msgs[0].estado === 'processando';
    responder(c.res, 200, corpo);
  };

  handlers.chat_post = async (c) => {
    const u = c.usuario;
    const corpo = await c.json();
    if (corpo === undefined) return;
    const texto = typeof corpo?.mensagem === 'string' ? corpo.mensagem.trim() : '';
    const idMsg = typeof corpo?.id === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(corpo.id) ? corpo.id : null;
    if (!texto || texto.length > 2000 || !idMsg) {
      responder(c.res, 422, { erro: 'mensagem_invalida', detalhe: 'Envie "mensagem" (até 2000 caracteres) e "id" (8 a 64 letras, números, _ ou -).' });
      return;
    }
    // A-01: o Hermes lê o MCP como um único usuário; outro usuário nunca recebe resposta com dados alheios.
    if (agente.conectado && agente.atende && !agente.atende(u)) {
      log('chat', { usuario: u, status: 403, codigo: 'agente_outro_usuario' });
      responder(c.res, 403, { erro: 'agente_indisponivel_para_usuario' });
      return;
    }
    const jaTem = historico.chatObter(u, idMsg);
    if (jaTem) { // mesmo envio repetido (rede ruim): não chama o agente de novo
      responder(c.res, 200, { id: `${idMsg}_r`, repetido: true });
      return;
    }
    if (historico.chatContarUltimaHora(u, agora()) >= config.agente.limiteChatPorHora) {
      responder(c.res, 429, { erro: 'muitas_mensagens' }, { 'Retry-After': '600' });
      return;
    }
    const bloqueio = verificarOrcamento(uso, config, u);
    if (bloqueio) { responder(c.res, 429, { erro: 'limite_de_tokens' }); return; }
    historico.chatAdicionar(u, { id: idMsg, papel: 'usuario', texto, estado: 'enviada' }, agora());
    const idResp = `${idMsg}_r`;
    historico.chatAdicionar(u, { id: idResp, papel: 'assistente', texto: '', estado: 'processando' }, agora());
    responder(c.res, 202, { id: idResp, estado: 'processando' });
    // Em segundo plano: o celular consulta GET /chat?id=<idResp> (ou apos=) até a resposta chegar.
    agente.responderChat({ usuario: u, mensagem: texto, consultas, idempotencia: idMsg })
      .then((r) => {
        if (r.uso) uso.registrar(u, r.uso.entrada, r.uso.saida);
        historico.chatAtualizar(u, idResp, { texto: r.texto.slice(0, MAX_TEXTO_CHAT), estado: r.demonstracao ? 'demonstracao' : 'pronta' });
        log('chat', { usuario: u, status: 200, tokensEntrada: r.uso?.entrada ?? 0, tokensSaida: r.uso?.saida ?? 0 });
      })
      .catch((e) => {
        const codigo = e instanceof ErroProvedor ? e.codigo : 'erro_interno';
        historico.chatAtualizar(u, idResp, { texto: 'Não consegui responder agora. Tente de novo em instantes.', estado: 'falhou' });
        log('chat', { usuario: u, status: 502, codigo });
      });
  };

  handlers.caixa = (c) => { responder(c.res, 200, { itens: automatico.listarCaixa(c.usuario) }); };

  handlers.caixa_lido = async (c) => {
    const corpo = await c.json();
    if (corpo === undefined) return;
    if (!Array.isArray(corpo?.ids) || corpo.ids.length > 200 || corpo.ids.some((x) => typeof x !== 'string')) {
      responder(c.res, 422, { erro: 'ids_invalidos' });
      return;
    }
    automatico.marcarLidos(c.usuario, corpo.ids);
    responder(c.res, 200, { ok: true });
  };

  handlers.rodar_agora = (c) => {
    const u = c.usuario;
    const ultimo = ultimoRodarAgora.get(u) ?? 0;
    if (agora() - ultimo < HORA) {
      responder(c.res, 429, { erro: 'aguarde_1_hora' }, { 'Retry-After': '3600' });
      return;
    }
    ultimoRodarAgora.set(u, agora());
    // Teste pelo app: usa a data de hoje como "semana", então no máximo um
    // relatório de teste por dia (repetir não chama o modelo de novo).
    const hoje = new Date(agora() + config.fusoHoras * 3600_000).toISOString().slice(0, 10);
    automatico.agendar(u, { semana: hoje, manual: true }).catch(() => log('erro', { usuario: u, codigo: 'rodar_agora' }));
    responder(c.res, 202, { ok: true, aviso: 'analise_iniciada' });
  };

  handlers.interno_estado = (c) => {
    responder(c.res, 200, {
      semana: automatico.chaveAgenda(),
      proximaAnalise: automatico.proxima(),
      usuarios: Object.fromEntries(automatico.usuariosComSnapshot().map((x) => [x, automatico.estado(x)])),
    });
  };

  handlers.agendar = async (c) => {
    let corpo = {};
    try {
      const l = await lerCorpo(c.req, c.rota.corpoMax);
      if (l.bytes) corpo = JSON.parse(l.buffer.toString('utf8'));
    } catch {
      responder(c.res, 400, { erro: 'json_invalido' });
      return;
    }
    if (corpo === null || typeof corpo !== 'object' || Array.isArray(corpo)) { responder(c.res, 400, { erro: 'json_invalido' }); return; }
    if (corpo.semana != null && !/^\d{4}-\d{2}-\d{2}$/.test(String(corpo.semana))) {
      responder(c.res, 422, { erro: 'semana_invalida' });
      return;
    }
    const alvo = corpo.usuario ? [String(corpo.usuario)] : automatico.usuariosComSnapshot();
    const opcoes = { ...(corpo.semana ? { semana: corpo.semana } : {}), refazer: corpo.refazer === true };
    const rodar = async () => {
      const r = {};
      for (const x of alvo) r[x] = await automatico.agendar(x, opcoes);
      return r;
    };
    if (c.url.searchParams.get('esperar') === '1') {
      responder(c.res, 200, { resultado: await rodar() });
    } else {
      rodar().catch(() => log('erro', { codigo: 'interno_agendar' }));
      responder(c.res, 202, { ok: true });
    }
  };

  handlers.avaliar = async (c) => {
    const { req, res, usuario, inicio } = c;
    const fim = (status, campos = {}) =>
      log('avaliacao', { usuario, status, ms: agora() - inicio, modo: config.modo, ...campos });

    // Formato
    const chave = req.headers['idempotency-key'];
    if (typeof chave !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(chave)) {
      fim(400, { codigo: 'sem_idempotency_key' });
      responder(res, 400, { erro: 'idempotency_key_invalida' });
      return;
    }

    let corpo;
    try {
      corpo = await lerCorpo(req, c.rota.corpoMax);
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

    // Idempotência: mesma chave não gera outra chamada ao modelo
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

    // Pedido grande demais para o orçamento
    if (estimarTokens(corpo.buffer.toString('utf8')) > config.maxTokensPedido) {
      fim(413, { ...base, codigo: 'pedido_acima_do_limite_de_tokens' });
      responder(res, 413, { erro: 'pedido_grande_demais' });
      return;
    }

    // Orçamento de tokens (e gasto, se houver preços)
    const estourou = verificarOrcamento(uso, config, usuario);
    if (estourou) {
      fim(429, { ...base, codigo: estourou.codigo });
      responder(res, 429, { erro: estourou.codigo }, { 'Retry-After': String(estourou.espera) });
      return;
    }

    // Limites de frequência (repetição já respondida acima não gasta cota)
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

    // Chama o modelo
    idempotencia.set(idem, { estado: 'processando', hash: hashPedido, resposta: null, expira: agora() + VALIDADE_IDEMPOTENCIA });
    emAndamento++;
    try {
      const restanteMs = config.prazoTotalMs - (agora() - inicio);
      const { resposta, tentativas, uso: gasto } = await hermes(pedido, { restanteMs });
      if (gasto) uso.registrar(usuario, gasto.entrada, gasto.saida);
      idempotencia.set(idem, { estado: 'pronta', hash: hashPedido, resposta, expira: agora() + VALIDADE_IDEMPOTENCIA });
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
  };

  // ---------------------------------------------------------------------------
  // Despacho comum aos dois sockets
  // ---------------------------------------------------------------------------
  async function tratar(req, res, socket) {
    const inicio = agora();
    const url = new URL(req.url ?? '/', 'http://x');

    if (req.headers.origin) { // nenhum navegador é cliente legítimo
      responder(res, 403, { erro: 'origem_nao_permitida' });
      return;
    }
    const achada = resolverRota(socket, req.method, url.pathname);
    if (!achada) { responder(res, 404, { erro: 'nao_encontrado' }); return; }
    if (!achada.rota) { responder(res, 405, { erro: 'metodo_nao_permitido' }, { Allow: achada.metodos.join(', ') }); return; }
    const rota = achada.rota;

    let auth = null;
    if (rota.tipos.length) {
      auth = await autenticar(req, rota.tipos, { rota, socket });
      if (auth?.bloqueado) {
        log('recusado', { status: 429, codigo: auth.codigo ?? 'limite_de_taxa', rota: rota.id, socket });
        responder(res, 429, { erro: 'muitas_requisicoes' }, { 'Retry-After': String(auth.espera ?? 60) });
        return;
      }
      if (!auth || !rota.tipos.includes(auth.tipo)) {
        log('recusado', { status: 401, codigo: rota.id === 'mcp' ? 'mcp_nao_autorizado' : 'nao_autorizado', rota: rota.id, socket });
        responder(res, 401, { erro: 'nao_autorizado' }, { 'WWW-Authenticate': 'Bearer' });
        return;
      }
    }

    // Limites de corpo por rota (antes de ler qualquer byte)
    const cl = req.headers['content-length'];
    const temCorpo = (cl != null && Number(cl) > 0) || req.headers['transfer-encoding'] != null;
    if (rota.corpoMax === 0 ? temCorpo : (cl != null && Number(cl) > rota.corpoMax)) {
      // Drena o corpo (com teto) antes de responder: fechar com bytes pendentes gera RST e o
      // cliente veria "falha de rede" em vez de 413, e repetiria o envio indefinidamente.
      let lidos = 0;
      let respondido = false;
      const recusar = () => {
        if (respondido) return;
        respondido = true;
        if (!res.headersSent) responder(res, 413, { erro: 'corpo_grande_demais' }, { Connection: 'close' });
      };
      req.on('data', (b) => { lidos += b.length; if (lidos > 2 * 1024 * 1024) { recusar(); req.destroy(); } });
      req.on('end', recusar);
      req.on('error', () => {});
      req.resume();
      return;
    }
    const comJson = rota.corpoMax > 0 && (temCorpo || !rota.corpoOpcional) && ['POST', 'PUT'].includes(rota.metodo);
    if (comJson && !/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
      responder(res, 415, { erro: 'use_application_json' });
      return;
    }

    const c = {
      req, res, url, auth, usuario: auth?.usuario ?? null, rota, inicio,
      async json({ mcp: ehMcp = false } = {}) {
        try {
          const l = await lerCorpo(req, rota.corpoMax);
          return JSON.parse(l.buffer.toString('utf8'));
        } catch (e) {
          if (e.codigo === 'corpo_grande') {
            if (!res.headersSent) responder(res, 413, { erro: 'corpo_grande_demais' }, { Connection: 'close' });
          } else if (ehMcp) {
            responder(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON inválido.' } });
          } else {
            responder(res, 400, { erro: 'json_invalido' });
          }
          return undefined;
        }
      },
    };
    await handlers[rota.id](c);
  }

  const opcoesHttp = { maxHeaderSize: 8192 };
  function criarServidor(socket) {
    const s = http.createServer(opcoesHttp, (req, res) => {
      tratar(req, res, socket).catch(() => {
        log('erro', { codigo: 'excecao' });
        if (!res.headersSent) responder(res, 500, { erro: 'erro_interno' });
        else res.end();
      });
    });
    s.requestTimeout = 30_000;
    s.headersTimeout = 15_000;
    s.keepAliveTimeout = 5_000;
    s.maxRequestsPerSocket = 100;
    return s;
  }

  const servidor = criarServidor('publica');
  const interno = criarServidor('interna');
  servidor.interno = interno;
  /** Abre os dois sockets. Resolve com { publica, interna } (portas reais). */
  servidor.escutar = ({ host = '127.0.0.1', porta = 0, portaInterna = 0 } = {}) => new Promise((resolve, reject) => {
    servidor.once('error', reject);
    servidor.listen(porta, host, () => {
      interno.once('error', reject);
      interno.listen(portaInterna, host, () => resolve({ publica: servidor.address().port, interna: interno.address().port }));
    });
  });
  servidor.on('close', () => {
    clearInterval(limpeza); automatico.parar();
    interno.close(); interno.closeAllConnections?.();
    if (!histInjetado) { try { historico.fechar(); } catch { /* já fechado */ } }
  });
  servidor.automatico = automatico;
  servidor.historico = historico;
  servidor.agente = agente;
  servidor.rotas = ROTAS;
  servidor.novoId = () => randomUUID();
  return servidor;
}
