// Histórico por treino de cada usuário, em SQLite (node:sqlite, Node >= 22.13).
//
// O celular continua sendo a fonte principal. Aqui fica uma cópia do que o
// usuário autorizou, para a API calcular os números da semana mesmo com o app
// fechado: sessões, séries, esforço, versões da ficha (a ficha como estava no
// dia de cada treino), planos, medidas (só se autorizadas), perfil sem dado
// pessoal e os relatórios gerados. O Hermes nunca acessa este banco.
//
// Esquema: migrações incrementais e não destrutivas, controladas por PRAGMA user_version
// (1 = tabelas originais, 2 = conflitos, recomendações, resumos e memória). Nunca apaga banco.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Invalido, procurarProibida } from './validar.js';
import { montarSemanal } from './resumo.js';
import { fusoValido } from './fuso.js';
import { criarMemoria, avaliarAderencia } from './memoria.js';

const ehObjeto = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const ID = /^[A-Za-z0-9_.:-]{1,120}$/;
const MAX_SESSOES = 200;
const MAX_VERSOES = 500;
const MAX_SUGESTOES = 300;
const MAX_IDS_DETALHE = 5000;
const ESTADOS_SUGESTAO = ['pendente', 'aceita', 'ignorada', 'obsoleta'];
export const CONSENTIMENTOS = ['historico', 'medidas', 'restricoes', 'avaliacaoSemanal'];

function exigeId(v, campo) {
  if (typeof v !== 'string' || !ID.test(v)) throw new Invalido(`${campo} inválido.`);
  return v;
}
function exigeMs(v, campo) {
  if (!Number.isInteger(v) || v < 0 || v > 4_102_444_800_000) throw new Invalido(`${campo} inválido.`);
  return v;
}
/** Roda um validador e devolve a mensagem do erro (ou null). */
function erroDe(fn) {
  try { fn(); return null; } catch (e) { if (e instanceof Invalido) return e.message; throw e; }
}
const idSeguro = (v) => (typeof v === 'string' ? v.slice(0, 60).replace(/[^\w.:-]/g, '?') : null);

/** JSON com chaves ordenadas: o mesmo conteúdo dá sempre o mesmo texto. */
export function canonico(v) {
  const ord = (x) => {
    if (Array.isArray(x)) return x.map(ord);
    if (ehObjeto(x)) return Object.fromEntries(Object.keys(x).sort().map((k) => [k, ord(x[k])]));
    return x;
  };
  return JSON.stringify(ord(v));
}
export const sha = (texto) => createHash('sha256').update(texto).digest('hex');
const hashDe = (v) => sha(canonico(v));

const MIGRACOES = [
  // 1: tabelas originais
  `CREATE TABLE IF NOT EXISTS sessoes (
      usuario TEXT NOT NULL, id TEXT NOT NULL, ficha_id TEXT NOT NULL,
      inicio INTEGER NOT NULL, fim INTEGER, duracao_ms INTEGER,
      conteudo TEXT NOT NULL,
      PRIMARY KEY (usuario, id)
    );
    CREATE INDEX IF NOT EXISTS ix_sessoes_inicio ON sessoes (usuario, inicio);
    CREATE TABLE IF NOT EXISTS esforco (
      usuario TEXT NOT NULL, sessao_id TEXT NOT NULL, exercicio_id TEXT NOT NULL,
      serie INTEGER NOT NULL, resposta TEXT, desconforto TEXT,
      PRIMARY KEY (usuario, sessao_id, exercicio_id, serie)
    );
    CREATE TABLE IF NOT EXISTS fichas_versoes (
      usuario TEXT NOT NULL, ficha_id TEXT NOT NULL, desde INTEGER NOT NULL,
      conteudo TEXT NOT NULL,
      PRIMARY KEY (usuario, ficha_id, desde)
    );
    CREATE TABLE IF NOT EXISTS planos (
      usuario TEXT NOT NULL, ficha_id TEXT NOT NULL, exercicio_id TEXT NOT NULL,
      conteudo TEXT NOT NULL,
      PRIMARY KEY (usuario, ficha_id, exercicio_id)
    );
    CREATE TABLE IF NOT EXISTS medidas (
      usuario TEXT NOT NULL, id TEXT NOT NULL, data INTEGER NOT NULL,
      peso_kg REAL, gordura_pct REAL, cintura_cm REAL,
      PRIMARY KEY (usuario, id)
    );
    CREATE TABLE IF NOT EXISTS estado (
      usuario TEXT NOT NULL, chave TEXT NOT NULL, valor TEXT NOT NULL,
      PRIMARY KEY (usuario, chave)
    );
    CREATE TABLE IF NOT EXISTS sugestoes (
      usuario TEXT NOT NULL, id TEXT NOT NULL, avaliacao_id TEXT NOT NULL, avaliacao_tipo TEXT,
      ficha_id TEXT, exercicio_id TEXT, acao TEXT NOT NULL, estado TEXT NOT NULL,
      criado_em INTEGER, decidido_em INTEGER, conteudo TEXT NOT NULL,
      PRIMARY KEY (usuario, id)
    );
    CREATE TABLE IF NOT EXISTS sugestao_treinos (
      usuario TEXT NOT NULL, sugestao_id TEXT NOT NULL, sessao_id TEXT NOT NULL,
      aderencia TEXT NOT NULL, detalhe TEXT NOT NULL,
      PRIMARY KEY (usuario, sugestao_id, sessao_id)
    );
    CREATE TABLE IF NOT EXISTS chat (
      usuario TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL, papel TEXT NOT NULL,
      texto TEXT NOT NULL, estado TEXT NOT NULL, criado_em INTEGER NOT NULL,
      PRIMARY KEY (usuario, seq), UNIQUE (usuario, id)
    );
    CREATE TABLE IF NOT EXISTS meta (chave TEXT PRIMARY KEY, valor TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS relatorios (
      usuario TEXT NOT NULL, semana TEXT NOT NULL, id TEXT NOT NULL,
      criado_em INTEGER NOT NULL, dados_ate TEXT, pedido TEXT NOT NULL, resposta TEXT NOT NULL,
      PRIMARY KEY (usuario, semana)
    );`,
  // 2: conflitos de ficha, recomendações com ciclo, resumos determinísticos e memória do agente
  `CREATE TABLE IF NOT EXISTS conflitos (
      usuario TEXT NOT NULL, id TEXT NOT NULL, tipo TEXT NOT NULL, chave TEXT NOT NULL,
      hash_servidor TEXT NOT NULL, hash_enviado TEXT NOT NULL, detectado_em INTEGER NOT NULL,
      resolvido_em INTEGER, decisao TEXT,
      PRIMARY KEY (usuario, id)
    );
    CREATE TABLE IF NOT EXISTS recomendacoes (
      usuario TEXT NOT NULL, id TEXT NOT NULL, relatorio_id TEXT, semana TEXT,
      acao TEXT NOT NULL, exercicio_id TEXT, ficha_id TEXT,
      estado TEXT NOT NULL, situacao TEXT,
      criada_em INTEGER, decidida_em INTEGER, aplicada_em INTEGER, sessao_teste_id TEXT,
      resultado TEXT, conteudo TEXT NOT NULL, atualizado_em INTEGER NOT NULL,
      PRIMARY KEY (usuario, id)
    );
    CREATE INDEX IF NOT EXISTS ix_recomendacoes_ex ON recomendacoes (usuario, exercicio_id);
    CREATE TABLE IF NOT EXISTS resumos (
      usuario TEXT NOT NULL, tipo TEXT NOT NULL, chave TEXT NOT NULL,
      gerado_em INTEGER NOT NULL, hash TEXT NOT NULL, dados TEXT NOT NULL,
      PRIMARY KEY (usuario, tipo, chave)
    );
    CREATE TABLE IF NOT EXISTS memoria (
      usuario TEXT NOT NULL, chave TEXT NOT NULL, tipo TEXT NOT NULL, valor TEXT NOT NULL,
      fonte TEXT NOT NULL, criado_em INTEGER NOT NULL, atualizado_em INTEGER NOT NULL,
      ativo INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (usuario, chave)
    );`,
];

function migrar(db) {
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  let v = db.prepare('PRAGMA user_version').get().user_version;
  for (; v < MIGRACOES.length; v++) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(MIGRACOES[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
}
export const VERSAO_ESQUEMA = MIGRACOES.length;

export function abrirHistorico(arquivo = ':memory:') {
  if (arquivo !== ':memory:') mkdirSync(dirname(arquivo), { recursive: true });
  const db = new DatabaseSync(arquivo);
  migrar(db);

  const q = (sql) => db.prepare(sql);
  // Identidade deste banco: se o servidor for trocado, restaurado ou esvaziado,
  // o app percebe e reenvia tudo.
  let servidorId = q("SELECT valor FROM meta WHERE chave='servidorId'").get()?.valor;
  if (!servidorId) {
    servidorId = `srv_${randomUUID()}`;
    q("INSERT INTO meta VALUES ('servidorId', ?)").run(servidorId);
  }
  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
  };
  const setEstado = (u, k, v) => q('INSERT OR REPLACE INTO estado VALUES (?,?,?)').run(u, k, JSON.stringify(v));
  const getEstado = (u, k, padrao = null) => {
    const l = q('SELECT valor FROM estado WHERE usuario=? AND chave=?').get(u, k);
    return l ? JSON.parse(l.valor) : padrao;
  };
  const delEstado = (u, k) => q('DELETE FROM estado WHERE usuario=? AND chave=?').run(u, k);

  // ---- hashes de conteúdo (para reconciliação e conflito) ----
  const hashSessao = (id, fichaId, inicio, fim, duracaoMs, conteudo) => hashDe({
    id, fichaId, inicio, fim: fim ?? null, duracaoMs: duracaoMs ?? null,
    cargas: conteudo.cargas ?? null, seriesRealizadas: conteudo.seriesRealizadas ?? null,
  });
  const hashSessaoEnviada = (s) => hashSessao(s.id, s.fichaId, s.inicio, s.fim, s.duracaoMs, s);

  // ---------------------------------------------------------------------------
  // Consentimentos independentes e configuração versionada
  // ---------------------------------------------------------------------------
  const revisaoAtiva = (u) => getEstado(u, 'revisaoAtiva', true) !== false;
  function consentimentos(u) {
    const c = getEstado(u, 'consentimentos', {});
    return {
      historico: c.historico !== false,
      medidas: getEstado(u, 'medidasAutorizadas', true) !== false,
      restricoes: c.restricoes === true,
      avaliacaoSemanal: revisaoAtiva(u),
    };
  }

  const memoria = criarMemoria({ db, q, tx, getEstado, hashDe });
  memoria.ligar({ dados: (u, ate) => dados(u, ate) });

  /** Apaga o que o consentimento revogado cobria. */
  function purgar(u, tipo) {
    if (['historico', 'medidas', 'restricoes'].includes(tipo)) {
      q('DELETE FROM relatorios WHERE usuario=?').run(u);
      setEstado(u, 'geracaoPrivacidade', getEstado(u, 'geracaoPrivacidade', 0) + 1);
    }
    if (tipo === 'historico') {
      for (const t of ['sessoes', 'esforco', 'fichas_versoes', 'planos', 'sugestoes', 'sugestao_treinos',
        'recomendacoes', 'resumos', 'memoria', 'conflitos', 'relatorios']) {
        q(`DELETE FROM ${t} WHERE usuario=?`).run(u);
      }
      for (const k of ['fichasAtivas', 'musculosConfirmados', 'perfil', 'ultimaRevisaoDivisaoMs', 'declarado']) delEstado(u, k);
    } else if (tipo === 'medidas') {
      q('DELETE FROM medidas WHERE usuario=?').run(u);
    } else if (tipo === 'restricoes') {
      delEstado(u, 'restricoes');
    }
  }

  /** Aplica um conjunto (parcial) de consentimentos. Devolve quais tipos foram revogados agora. */
  function aplicarConsentimentos(u, novos, agora = Date.now()) {
    const antes = consentimentos(u);
    const revogados = [];
    for (const k of CONSENTIMENTOS) {
      if (typeof novos[k] !== 'boolean' || novos[k] === antes[k]) continue;
      if (k === 'medidas') setEstado(u, 'medidasAutorizadas', novos[k]);
      else if (k === 'avaliacaoSemanal') setEstado(u, 'revisaoAtiva', novos[k]);
      else setEstado(u, 'consentimentos', { ...getEstado(u, 'consentimentos', {}), [k]: novos[k] });
      if (novos[k] === false) { purgar(u, k); revogados.push(k); }
    }
    if (revogados.length || CONSENTIMENTOS.some((k) => typeof novos[k] === 'boolean')) {
      setEstado(u, 'consentimentosEm', agora);
    }
    return revogados;
  }
  const validarConsentimentos = (c) => {
    if (!ehObjeto(c)) throw new Invalido('consentimentos inválido.');
    for (const [k, v] of Object.entries(c)) {
      if (!CONSENTIMENTOS.includes(k) || typeof v !== 'boolean') throw new Invalido('consentimentos inválido.');
    }
  };

  /** Configuração efetiva do usuário (revisão + atualizadoEm). `padrao` = agenda do servidor. */
  function configEfetiva(u, padrao = {}) {
    const c = getEstado(u, 'configAuto', { revisao: 0, atualizadoEm: null });
    return {
      revisao: c.revisao,
      atualizadoEm: c.atualizadoEm,
      revisaoAtiva: revisaoAtiva(u),
      diaSemana: c.diaSemana ?? padrao.diaSemana ?? 0,
      hora: c.hora ?? padrao.hora ?? 18,
      fuso: c.fuso ?? padrao.fuso ?? null,
      consentimentos: consentimentos(u),
    };
  }
  const configBruta = (u) => getEstado(u, 'configAuto', { revisao: 0, atualizadoEm: null });
  const subirConfig = (u, parcial, agora) => {
    const c = configBruta(u);
    setEstado(u, 'configAuto', { ...c, ...parcial, revisao: c.revisao + 1, atualizadoEm: agora });
  };

  /**
   * PUT /automatico/config. `baseRevisao` = a revisão que o app tinha: se o servidor já passou dela,
   * nada é aplicado e o app recebe a configuração efetiva para adotar (conflito).
   */
  function atualizarConfig(u, corpo, padrao = {}, agora = Date.now()) {
    if (!ehObjeto(corpo)) throw new Invalido('envie um objeto JSON.');
    const permitidas = ['baseRevisao', 'revisaoAtiva', 'diaSemana', 'hora', 'fuso', 'consentimentos'];
    for (const k of Object.keys(corpo)) if (!permitidas.includes(k)) throw new Invalido(`campo desconhecido: ${idSeguro(k)}.`);
    if (corpo.revisaoAtiva != null && typeof corpo.revisaoAtiva !== 'boolean') throw new Invalido('revisaoAtiva deve ser booleano.');
    if (corpo.diaSemana != null && !(Number.isInteger(corpo.diaSemana) && corpo.diaSemana >= 0 && corpo.diaSemana <= 6)) throw new Invalido('diaSemana deve ser 0 a 6.');
    if (corpo.hora != null && !(Number.isInteger(corpo.hora) && corpo.hora >= 0 && corpo.hora <= 23)) throw new Invalido('hora deve ser 0 a 23.');
    if (corpo.fuso != null && !fusoValido(corpo.fuso)) throw new Invalido('fuso deve ser um nome IANA válido.');
    if (corpo.baseRevisao != null && !(Number.isInteger(corpo.baseRevisao) && corpo.baseRevisao >= 0)) throw new Invalido('baseRevisao inválida.');
    if (corpo.consentimentos != null) validarConsentimentos(corpo.consentimentos);
    const mudancas = permitidas.slice(1).filter((k) => corpo[k] != null);
    if (mudancas.length === 0) throw new Invalido('nada para alterar.');

    const atual = configBruta(u);
    if ((corpo.baseRevisao ?? 0) !== atual.revisao) {
      return { aplicado: false, conflito: true, config: configEfetiva(u, padrao) };
    }
    return tx(() => {
      const novos = { ...(corpo.consentimentos ?? {}) };
      if (typeof corpo.revisaoAtiva === 'boolean') novos.avaliacaoSemanal = corpo.revisaoAtiva;
      aplicarConsentimentos(u, novos, agora);
      const parcial = {};
      for (const k of ['diaSemana', 'hora', 'fuso']) if (corpo[k] != null) parcial[k] = corpo[k];
      subirConfig(u, parcial, agora);
      return { aplicado: true, conflito: false, config: configEfetiva(u, padrao) };
    });
  }
  function definirRevisaoAtiva(u, ativa, agora = Date.now()) {
    tx(() => { aplicarConsentimentos(u, { avaliacaoSemanal: !!ativa }, agora); subirConfig(u, {}, agora); });
  }

  // ---------------------------------------------------------------------------
  // Recebimento do app
  // ---------------------------------------------------------------------------
  const erroSessao = (s) => erroDe(() => {
    if (!ehObjeto(s)) throw new Invalido('sessão inválida.');
    exigeId(s.id, 'sessão.id'); exigeId(s.fichaId, 'sessão.fichaId'); exigeMs(s.inicio, 'sessão.inicio');
    if (s.fim != null) exigeMs(s.fim, 'sessão.fim');
    if (s.seriesRealizadas != null && !Array.isArray(s.seriesRealizadas)) throw new Invalido('seriesRealizadas inválido.');
    if (s.cargas != null && !Array.isArray(s.cargas)) throw new Invalido('cargas inválido.');
    if (!Array.isArray(s.esforco ?? [])) throw new Invalido('esforco inválido.');
    for (const e of s.esforco ?? []) {
      exigeId(e?.exercicioId, 'esforco.exercicioId');
      if (!Number.isInteger(e.serie)) throw new Invalido('esforco.serie inválido.');
    }
  });
  const erroVersao = (v) => erroDe(() => {
    exigeId(v?.fichaId, 'versão.fichaId'); exigeMs(v.desde, 'versão.desde');
    if (!ehObjeto(v.ficha) || !Array.isArray(v.ficha.exercicios ?? [])) throw new Invalido('versão.ficha inválida.');
  });
  const erroSugestao = (g) => erroDe(() => {
    if (!ehObjeto(g)) throw new Invalido('sugestão inválida.');
    exigeId(g.id, 'sugestão.id'); exigeId(g.avaliacaoId, 'sugestão.avaliacaoId');
    if (!ESTADOS_SUGESTAO.includes(g.estado)) throw new Invalido('sugestão.estado inválido.');
    if (typeof g.acao !== 'string' || g.acao.length > 40) throw new Invalido('sugestão.acao inválida.');
    if (g.exercicioId != null) exigeId(g.exercicioId, 'sugestão.exercicioId');
    if (g.fichaId != null) exigeId(g.fichaId, 'sugestão.fichaId');
    if (g.criadoEm != null) exigeMs(g.criadoEm, 'sugestão.criadoEm');
    if (g.decididoEm != null) exigeMs(g.decididoEm, 'sugestão.decididoEm');
    for (const [k, max] of [['titulo', 300], ['motivo', 2000]]) {
      if (g[k] != null && (typeof g[k] !== 'string' || g[k].length > max)) throw new Invalido(`sugestão.${k} inválido.`);
    }
    if (g.evidencia != null && (!Array.isArray(g.evidencia) || g.evidencia.length > 12)) throw new Invalido('sugestão.evidencia inválida.');
    if (g.alteracao != null && !ehObjeto(g.alteracao)) throw new Invalido('sugestão.alteracao inválida.');
  });
  const erroPlano = (p) => erroDe(() => {
    exigeId(p?.fichaId, 'plano.fichaId'); exigeId(p?.exercicioId, 'plano.exercicioId');
    if (!ehObjeto(p.plano)) throw new Invalido('plano inválido.');
  });
  const erroMedida = (m) => erroDe(() => { exigeId(m?.id, 'medida.id'); exigeMs(m.data, 'medida.data'); });

  /**
   * Valida e grava um envio do app. Idempotente: o mesmo envio duas vezes dá o mesmo banco.
   * Erro de envelope (versão, campo proibido, listas enormes) = Invalido (422). Erro de UM registro
   * rejeita só aquele registro (vai em `rejeitados`, com o motivo) e o resto é gravado.
   */
  function receber(usuario, corpo, agora = Date.now()) {
    if (!ehObjeto(corpo)) throw new Invalido('envie um objeto JSON.');
    if (corpo.versao !== 1) throw new Invalido('versão do histórico não suportada.');
    const proibida = procurarProibida(corpo);
    if (proibida) throw new Invalido(`campo não permitido: ${proibida}`);

    const sessoesEnv = corpo.sessoes ?? [];
    const versoesEnv = corpo.fichasVersoes ?? [];
    const sugestoesEnv = corpo.sugestoes ?? [];
    if (!Array.isArray(sessoesEnv) || sessoesEnv.length > MAX_SESSOES) throw new Invalido('sessoes inválido.');
    if (!Array.isArray(versoesEnv) || versoesEnv.length > MAX_VERSOES) throw new Invalido('fichasVersoes inválido.');
    if (!Array.isArray(sugestoesEnv) || sugestoesEnv.length > MAX_SUGESTOES) throw new Invalido('sugestoes inválido.');
    const temResto = Array.isArray(corpo.fichasAtivas);
    if (temResto) {
      corpo.fichasAtivas.forEach((x) => exigeId(x, 'fichasAtivas'));
      if (!Array.isArray(corpo.planos ?? []) || !Array.isArray(corpo.medidas ?? [])) throw new Invalido('planos/medidas inválidos.');
      if (corpo.perfil != null && !ehObjeto(corpo.perfil)) throw new Invalido('perfil inválido.');
    }
    if (corpo.consentimentos != null) validarConsentimentos(corpo.consentimentos);
    if (corpo.resolverConflitos != null && !ehObjeto(corpo.resolverConflitos)) throw new Invalido('resolverConflitos inválido.');
    if (corpo.restricoes != null && (!Array.isArray(corpo.restricoes) || corpo.restricoes.length > 10
      || corpo.restricoes.some((x) => typeof x !== 'string' || x.length === 0 || x.length > 60))) throw new Invalido('restricoes inválido.');
    if (corpo.declarado != null) {
      const d = corpo.declarado;
      if (!ehObjeto(d) || !Number.isInteger(d.sessoes) || d.sessoes < 0 || d.sessoes > 1_000_000
        || (d.ultimoTreinoMs != null && !Number.isInteger(d.ultimoTreinoMs))) throw new Invalido('declarado inválido.');
    }

    const rejeitados = { sessoes: [], versoes: [], sugestoes: [], planos: [], medidas: [] };
    const rejeitar = (tipo, id, motivo) => rejeitados[tipo].push({ id: idSeguro(id), motivo });
    const resolver = corpo.resolverConflitos ?? {};

    const confirmados = { sessoes: new Set(), versoes: new Set(), sugestoes: new Set() };
    const situacao = { sessoes: { novos: 0, repetidos: 0, atualizados: 0 }, versoes: { novos: 0, repetidos: 0, atualizados: 0 } };
    const conflitos = [];
    let revogados = [];


    tx(() => {
      // Clientes legados só podem restringir permissões pelo histórico.
      const negativas = Object.fromEntries(Object.entries(corpo.consentimentos ?? {}).filter(([, v]) => v === false));
      if (corpo.revisaoAtiva === false) negativas.avaliacaoSemanal = false;
      if (corpo.medidasAutorizadas === false) negativas.medidas = false;
      revogados = aplicarConsentimentos(usuario, negativas, agora);
      if (revogados.length) subirConfig(usuario, {}, agora);
      const cons = consentimentos(usuario);
      const semHistorico = !cons.historico;

      for (const s of sessoesEnv) {
        const e = semHistorico ? 'sem_consentimento_historico' : erroSessao(s);
        if (e) { rejeitar('sessoes', s?.id, e); continue; }
        const h = hashSessaoEnviada(s);
        const ex = q('SELECT ficha_id, inicio, fim, duracao_ms, conteudo FROM sessoes WHERE usuario=? AND id=?').get(usuario, s.id);
        const hAntes = ex ? (() => { const c = JSON.parse(ex.conteudo); return hashSessao(s.id, ex.ficha_id, ex.inicio, ex.fim, ex.duracao_ms, c); })() : null;
        q('INSERT OR REPLACE INTO sessoes VALUES (?,?,?,?,?,?,?)').run(
          usuario, s.id, s.fichaId, s.inicio, s.fim ?? null, s.duracaoMs ?? null,
          JSON.stringify({ cargas: s.cargas ?? null, seriesRealizadas: s.seriesRealizadas ?? null }));
        q('DELETE FROM esforco WHERE usuario=? AND sessao_id=?').run(usuario, s.id);
        for (const x of s.esforco ?? []) {
          q('INSERT OR REPLACE INTO esforco VALUES (?,?,?,?,?,?)').run(
            usuario, s.id, x.exercicioId, x.serie, x.resposta ?? null, x.desconforto ?? null);
        }
        situacao.sessoes[hAntes == null ? 'novos' : hAntes === h ? 'repetidos' : 'atualizados']++;
        confirmados.sessoes.add(s.id);
      }

      for (const v of versoesEnv) {
        const e = semHistorico ? 'sem_consentimento_historico' : erroVersao(v);
        const chave = `${v?.fichaId}:${v?.desde}`;
        if (e) { rejeitar('versoes', chave, e); continue; }
        const hEnviado = hashDe(v.ficha);
        const ex = q('SELECT conteudo FROM fichas_versoes WHERE usuario=? AND ficha_id=? AND desde=?').get(usuario, v.fichaId, v.desde);
        if (!ex) {
          q('INSERT INTO fichas_versoes VALUES (?,?,?,?)').run(usuario, v.fichaId, v.desde, JSON.stringify(v.ficha));
          situacao.versoes.novos++; confirmados.versoes.add(chave);
          continue;
        }
        const hServidor = hashDe(JSON.parse(ex.conteudo));
        if (hServidor === hEnviado) {
          situacao.versoes.repetidos++; confirmados.versoes.add(chave);
          // o app adotou a versão do servidor: o conflito aberto dessa versão deixa de existir
          q("UPDATE conflitos SET resolvido_em=?, decisao='igual' WHERE usuario=? AND id=? AND resolvido_em IS NULL").run(agora, usuario, `versao:${chave}`);
          continue;
        }
        // Mesma revisão (ficha + data de início), conteúdo diferente: nunca sobrescreve em silêncio.
        const anterior = q('SELECT * FROM conflitos WHERE usuario=? AND id=?').get(usuario, `versao:${chave}`);
        const mesmoPar = anterior?.hash_servidor === hServidor && anterior.hash_enviado === hEnviado;
        if (!resolver[chave] && mesmoPar && anterior.decisao === 'manter_servidor' && anterior.resolvido_em != null) {
          confirmados.versoes.add(chave);
          continue;
        }
        const decisao = mesmoPar ? resolver[chave] : null;
        if (decisao === 'usar_enviado') {
          q('UPDATE fichas_versoes SET conteudo=? WHERE usuario=? AND ficha_id=? AND desde=?').run(JSON.stringify(v.ficha), usuario, v.fichaId, v.desde);
          q('INSERT OR REPLACE INTO conflitos VALUES (?,?,?,?,?,?,?,?,?)').run(usuario, `versao:${chave}`, 'versao', chave, hServidor, hEnviado, agora, agora, 'usar_enviado');
          situacao.versoes.atualizados++; confirmados.versoes.add(chave);
        } else if (decisao === 'manter_servidor') {
          q('INSERT OR REPLACE INTO conflitos VALUES (?,?,?,?,?,?,?,?,?)').run(usuario, `versao:${chave}`, 'versao', chave, hServidor, hEnviado, agora, agora, 'manter_servidor');
          confirmados.versoes.add(chave);
        } else {
          q('INSERT OR REPLACE INTO conflitos VALUES (?,?,?,?,?,?,?,?,?)').run(usuario, `versao:${chave}`, 'versao', chave, hServidor, hEnviado, agora, null, null);
          conflitos.push({ tipo: 'versao', id: chave, hashServidor: hServidor, hashEnviado: hEnviado, detectadoEm: agora, decisoes: ['usar_enviado', 'manter_servidor'] });
        }
      }

      // Substituições de coleção são atômicas; omissão não significa exclusão.
      if (temResto && !semHistorico) {
        for (const p of corpo.planos ?? []) {
          const e = erroPlano(p);
          if (e) rejeitar('planos', `${p?.fichaId}:${p?.exercicioId}`, e);
        }
        if (cons.medidas) for (const m of corpo.medidas ?? []) {
          const e = erroMedida(m);
          if (e) rejeitar('medidas', m?.id, e);
        }
      }
      if (temResto && !semHistorico && !rejeitados.planos.length && !rejeitados.medidas.length) {
        setEstado(usuario, 'fichasAtivas', corpo.fichasAtivas);
        setEstado(usuario, 'musculosConfirmados', ehObjeto(corpo.musculosConfirmados) ? corpo.musculosConfirmados : {});
        setEstado(usuario, 'perfil', corpo.perfil ?? null);
        setEstado(usuario, 'ultimaRevisaoDivisaoMs', Number.isInteger(corpo.ultimaRevisaoDivisaoMs) ? corpo.ultimaRevisaoDivisaoMs : null);
        if (corpo.planos != null) q('DELETE FROM planos WHERE usuario=?').run(usuario);
        for (const p of corpo.planos ?? []) {
          q('INSERT OR REPLACE INTO planos VALUES (?,?,?,?)').run(usuario, p.fichaId, p.exercicioId, JSON.stringify(p.plano));

        }
        if (corpo.medidas != null && cons.medidas) q('DELETE FROM medidas WHERE usuario=?').run(usuario);
        if (consentimentos(usuario).medidas) {
          for (const m of corpo.medidas ?? []) {
            q('INSERT OR REPLACE INTO medidas VALUES (?,?,?,?,?,?)').run(
              usuario, m.id, m.data, m.pesoKg ?? null, m.gorduraPct ?? null, m.cinturaCm ?? null);

          }
        }
      }
      if (corpo.restricoes != null) {
        if (consentimentos(usuario).restricoes) setEstado(usuario, 'restricoes', corpo.restricoes);
        else rejeitar('planos', 'restricoes', 'sem_consentimento_restricoes');
      }

      for (const g of sugestoesEnv) {
        const e = semHistorico ? 'sem_consentimento_historico' : erroSugestao(g);
        if (e) { rejeitar('sugestoes', g?.id, e); continue; }
        q('INSERT OR REPLACE INTO sugestoes VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
          usuario, g.id, g.avaliacaoId, g.avaliacaoTipo ?? null, g.fichaId ?? null, g.exercicioId ?? null,
          g.acao, g.estado, g.criadoEm ?? null, g.decididoEm ?? null,
          JSON.stringify({
            titulo: g.titulo ?? null, motivo: g.motivo ?? null, confianca: g.confianca ?? null,
            evidencia: g.evidencia ?? [], alteracao: g.alteracao ?? null,
          }));
        confirmados.sugestoes.add(g.id);
      }
      if (corpo.declarado != null) {
        setEstado(usuario, 'declarado', { sessoes: corpo.declarado.sessoes, ultimoTreinoMs: corpo.declarado.ultimoTreinoMs ?? null, em: agora });
      }
      setEstado(usuario, 'enviadoEm', agora);
      vincularTreinos(usuario);
      memoria.sincronizar(usuario, agora);
    });
    const cons = consentimentos(usuario);
    // Confirmação por registro: o app só dá como enviado o que está nestas listas.
    return {
      sessoes: confirmados.sessoes.size, versoes: confirmados.versoes.size, sugestoes: confirmados.sugestoes.size, resto: temResto,
      servidorId,
      confirmados: {
        sessoes: [...confirmados.sessoes],
        versoes: [...confirmados.versoes],
        sugestoes: [...confirmados.sugestoes],
        resto: temResto && cons.historico && !rejeitados.planos.length && !rejeitados.medidas.length,
      },
      rejeitados,
      conflitos,
      situacao,
      consentimentos: cons,
      consentimentosRevogados: revogados,
    };
  }

  // ---------------------------------------------------------------------------
  // Estado para reconciliação (restauração/reinstalação)
  // ---------------------------------------------------------------------------
  const linhasMarcadores = (u) => ({
    sessoes: q('SELECT id, ficha_id, inicio, fim, duracao_ms, conteudo FROM sessoes WHERE usuario=? ORDER BY id').all(u)
      .map((l) => ({ id: l.id, hash: hashSessao(l.id, l.ficha_id, l.inicio, l.fim, l.duracao_ms, JSON.parse(l.conteudo)), em: l.inicio })),
    versoes: q('SELECT ficha_id, desde, conteudo FROM fichas_versoes WHERE usuario=? ORDER BY ficha_id, desde').all(u)
      .map((l) => ({ id: `${l.ficha_id}:${l.desde}`, hash: hashDe(JSON.parse(l.conteudo)), em: l.desde })),
    medidas: q('SELECT id, data, peso_kg, gordura_pct, cintura_cm FROM medidas WHERE usuario=? ORDER BY id').all(u)
      .map((l) => ({ id: l.id, hash: hashDe([l.data, l.peso_kg, l.gordura_pct, l.cintura_cm]), em: l.data })),
    sugestoes: q('SELECT id, estado, decidido_em, criado_em, acao FROM sugestoes WHERE usuario=? ORDER BY id').all(u)
      .map((l) => ({ id: l.id, hash: hashDe([l.estado, l.decidido_em, l.acao]), em: l.criado_em ?? 0 })),
  });
  const marcadorDe = (lista) => ({
    n: lista.length,
    hash: sha(lista.map((x) => `${x.id}=${x.hash}`).join('\n')),
    maisRecente: lista.reduce((m, x) => (x.em != null && (m == null || x.em > m) ? x.em : m), null),
  });

  /** O app pergunta isto antes de enviar: o servidor é o mesmo de sempre, e o que ele tem? */
  function estadoPublico(u, { detalhe = false, inicio = 0 } = {}) {
    const l = linhasMarcadores(u);
    const saida = {
      servidorId, esquema: VERSAO_ESQUEMA, enviadoEm: enviadoEm(u), ...contar(u), revisaoAtiva: revisaoAtiva(u),
      consentimentos: consentimentos(u),
      configRevisao: configBruta(u).revisao,
      conflitosAbertos: q('SELECT COUNT(*) n FROM conflitos WHERE usuario=? AND resolvido_em IS NULL').get(u).n,
      declarado: getEstado(u, 'declarado'),
      marcadores: Object.fromEntries(Object.entries(l).map(([k, v]) => [k, marcadorDe(v)])),
      chat: q('SELECT COALESCE(MAX(seq),0) m FROM chat WHERE usuario=?').get(u).m,
    };
    if (detalhe) {
      if (Object.values(l).some(v => v.length > inicio + MAX_IDS_DETALHE)) saida.proximo = inicio + MAX_IDS_DETALHE;
      const mantidos = new Map(q("SELECT chave,hash_servidor,hash_enviado FROM conflitos WHERE usuario=? AND decisao='manter_servidor' AND resolvido_em IS NOT NULL").all(u).map(x => [x.chave,x]));
      saida.ids = Object.fromEntries(Object.entries(l).map(([k, v]) => [k, v.slice(inicio, inicio + MAX_IDS_DETALHE).map((x) => ({ id: x.id, hash: x.hash.slice(0, 16), ...(k === "versoes" && mantidos.get(x.id)?.hash_servidor === x.hash ? { mantido: mantidos.get(x.id).hash_enviado } : {}) }))]));
    }
    return saida;
  }

  function conflitosAbertos(u) {
    return q('SELECT id, tipo, chave, hash_servidor, hash_enviado, detectado_em FROM conflitos WHERE usuario=? AND resolvido_em IS NULL ORDER BY detectado_em').all(u)
      .map((l) => ({ id: l.chave, tipo: l.tipo, hashServidor: l.hash_servidor, hashEnviado: l.hash_enviado, detectadoEm: l.detectado_em }));
  }

  // ---- Ciclo da sugestão: sugerida -> aceita -> treinou com a mudança ----
  /** Liga cada sugestão aceita aos primeiros treinos DEPOIS da decisão que fizeram o exercício. */
  function vincularTreinos(usuario) {
    const aceitas = q("SELECT id, ficha_id, exercicio_id, acao, decidido_em, conteudo FROM sugestoes WHERE usuario=? AND estado='aceita' AND decidido_em IS NOT NULL AND exercicio_id IS NOT NULL AND acao IN ('ajustar_series','sugerir_carga','ajustar_plano')").all(usuario);
    for (const g of aceitas) {
      const alt = JSON.parse(g.conteudo).alteracao;
      let achados = 0;
      for (const l of q('SELECT id, ficha_id, inicio, conteudo FROM sessoes WHERE usuario=? AND inicio>=? ORDER BY inicio').all(usuario, g.decidido_em)) {
        if (g.ficha_id && l.ficha_id !== g.ficha_id) continue;
        const todas = JSON.parse(l.conteudo).seriesRealizadas;
        const series = Array.isArray(todas) ? todas.filter((x) => x && x.exercicioId === g.exercicio_id) : [];
        if (series.length === 0) continue;
        const [aderencia, detalhe] = avaliarAderencia(g.acao, alt, series);
        q('INSERT OR REPLACE INTO sugestao_treinos VALUES (?,?,?,?,?)').run(usuario, g.id, l.id, aderencia, JSON.stringify(detalhe));
        if (++achados >= 5) break;
      }
    }
  }

  // ---- Chat da aba Personal (as mensagens ficam aqui para o app mostrar o histórico) ----
  function chatAdicionar(u, { id, papel, texto, estado }, agora = Date.now()) {
    const existente = q('SELECT seq FROM chat WHERE usuario=? AND id=?').get(u, id);
    if (existente) return { seq: existente.seq, repetido: true };
    const seq = (q('SELECT COALESCE(MAX(seq),0) AS m FROM chat WHERE usuario=?').get(u).m) + 1;
    q('INSERT INTO chat VALUES (?,?,?,?,?,?,?)').run(u, seq, id, papel, texto, estado, agora);
    return { seq, repetido: false };
  }
  const chatAtualizar = (u, id, { texto, estado }) =>
    q('UPDATE chat SET texto=?, estado=? WHERE usuario=? AND id=?').run(texto, estado, u, id);
  const linhaChat = (l) => ({ seq: l.seq, id: l.id, papel: l.papel, texto: l.texto, estado: l.estado, criadoEm: l.criado_em });
  const COLS_CHAT = 'seq, id, papel, texto, estado, criado_em';
  const chatListar = (u, { apos = 0, limite = 100 } = {}) =>
    q(`SELECT ${COLS_CHAT} FROM chat WHERE usuario=? AND seq>? ORDER BY seq LIMIT ?`).all(u, apos, limite).map(linhaChat);
  /** As `limite` mensagens imediatamente anteriores a `antes` (em ordem crescente). */
  const chatListarAntes = (u, { antes, limite = 50 }) =>
    q(`SELECT ${COLS_CHAT} FROM chat WHERE usuario=? AND seq<? ORDER BY seq DESC LIMIT ?`).all(u, antes, limite).map(linhaChat).reverse();
  const chatUltimas = (u, limite = 50) =>
    q(`SELECT ${COLS_CHAT} FROM chat WHERE usuario=? ORDER BY seq DESC LIMIT ?`).all(u, limite).map(linhaChat).reverse();
  const chatExisteAntes = (u, seq) => q('SELECT 1 x FROM chat WHERE usuario=? AND seq<? LIMIT 1').get(u, seq) != null;
  const chatExisteApos = (u, seq) => q('SELECT 1 x FROM chat WHERE usuario=? AND seq>? LIMIT 1').get(u, seq) != null;
  const chatPendentes = (u) =>
    q("SELECT id FROM chat WHERE usuario=? AND papel='assistente' AND estado='processando' ORDER BY seq").all(u).map((l) => l.id);
  const chatObter = (u, id) => q(`SELECT ${COLS_CHAT} FROM chat WHERE usuario=? AND id=?`).get(u, id) ?? null;
  const chatContarUltimaHora = (u, agora) =>
    q("SELECT COUNT(*) n FROM chat WHERE usuario=? AND papel='usuario' AND criado_em>?").get(u, agora - 3600_000).n;
  /** Mensagens que ficaram "processando" quando o servidor caiu: viram falha (não ficam girando para sempre). */
  const chatFecharPendentes = () =>
    q("UPDATE chat SET estado='falhou', texto='O servidor reiniciou antes de eu terminar. Envie a mensagem de novo.' WHERE papel='assistente' AND estado='processando'").run();

  const usuarios = () => q('SELECT DISTINCT usuario FROM estado WHERE chave=\'enviadoEm\'').all().map((l) => l.usuario);
  const enviadoEm = (u) => getEstado(u, 'enviadoEm');
  const temHistorico = (u) => enviadoEm(u) != null;

  /** Data (ms) do treino mais recente guardado. */
  const ultimoTreinoMs = (u) => q('SELECT MAX(inicio) AS m FROM sessoes WHERE usuario=?').get(u).m ?? null;
  const contarSessoes = (u, ate = Infinity) => q('SELECT COUNT(*) n FROM sessoes WHERE usuario=? AND inicio<=?').get(u, Math.min(ate, 9e15)).n;

  /**
   * Compara o que o app DECLAROU ter (declarado) com o que o servidor tem. `ate` = instante do
   * relatório: só conta o que o app tem até esse instante.
   */
  function defasagem(u, ate = Infinity) {
    const d = getEstado(u, 'declarado');
    const servidorUltimo = ultimoTreinoMs(u);
    const servidorN = contarSessoes(u);
    if (!d) return { declarado: null, servidorUltimoTreinoMs: servidorUltimo, servidorSessoes: servidorN, atrasado: false, sessoesFaltando: 0, naJanela: false };
    const faltando = Math.max(0, d.sessoes - servidorN);
    const ultimoAtras = d.ultimoTreinoMs != null && (servidorUltimo == null || d.ultimoTreinoMs > servidorUltimo);
    return {
      declarado: d, servidorUltimoTreinoMs: servidorUltimo, servidorSessoes: servidorN,
      atrasado: faltando > 0 || ultimoAtras,
      sessoesFaltando: faltando,
      // o treino que falta cairia antes do horário do relatório: ele mudaria os números
      naJanela: ultimoAtras && d.ultimoTreinoMs <= ate,
    };
  }

  /**
   * Tudo do usuário, até o instante `ate` (ms): nada que seja de depois entra.
   * É o que garante o "período certo" quando o PC liga atrasado: o relatório da
   * semana de domingo 18h não enxerga os treinos de segunda ou terça.
   */
  function dados(usuario, ate = Infinity) {
    const versoes = {};
    for (const l of q('SELECT ficha_id, desde, conteudo FROM fichas_versoes WHERE usuario=? AND desde<=? ORDER BY ficha_id, desde').all(usuario, Math.min(ate, 9e15))) {
      (versoes[l.ficha_id] ??= []).push({ desde: l.desde, ficha: JSON.parse(l.conteudo) });
    }
    const fichas = getEstado(usuario, 'fichasAtivas', [])
      .filter((id) => versoes[id]?.length)
      .map((id) => versoes[id][versoes[id].length - 1].ficha);
    const resultados = q('SELECT id, ficha_id, inicio, fim, duracao_ms, conteudo FROM sessoes WHERE usuario=? AND inicio<=? ORDER BY inicio DESC').all(usuario, Math.min(ate, 9e15))
      .map((l) => ({
        id: l.id, fichaId: l.ficha_id, inicio: l.inicio, fim: l.fim, duracaoMs: l.duracao_ms,
        ...JSON.parse(l.conteudo),
      }));
    const esforco = q('SELECT sessao_id, exercicio_id, serie, resposta, desconforto FROM esforco WHERE usuario=?').all(usuario)
      .map((l) => ({ resultadoId: l.sessao_id, exercicioId: l.exercicio_id, serie: l.serie, resposta: l.resposta, desconforto: l.desconforto }));
    const planosPorFicha = {};
    for (const l of q('SELECT ficha_id, exercicio_id, conteudo FROM planos WHERE usuario=?').all(usuario)) {
      (planosPorFicha[l.ficha_id] ??= {})[l.exercicio_id] = JSON.parse(l.conteudo);
    }
    const medidas = q('SELECT id, data, peso_kg, gordura_pct, cintura_cm FROM medidas WHERE usuario=? AND data<=?').all(usuario, Math.min(ate, 9e15))
      .map((l) => ({ id: l.id, data: l.data, pesoKg: l.peso_kg, gorduraPct: l.gordura_pct, cinturaCm: l.cintura_cm }));
    return {
      fichas, resultados, esforco, planosPorFicha, versoes, medidas,
      confirmados: getEstado(usuario, 'musculosConfirmados', {}),
      perfil: getEstado(usuario, 'perfil'),
      ultimaRevisaoDivisaoMs: getEstado(usuario, 'ultimaRevisaoDivisaoMs'),
      medidasAutorizadas: getEstado(usuario, 'medidasAutorizadas', true) !== false,
      restricoes: consentimentos(usuario).restricoes ? getEstado(usuario, 'restricoes', []) : null,
    };
  }

  /** Sugestões e seus treinos vinculados (até `ate`, pela data em que foram criadas). */
  function sugestoesDe(usuario, ate = Infinity) {
    const vinculos = {};
    for (const l of q('SELECT sugestao_id, sessao_id, aderencia, detalhe FROM sugestao_treinos WHERE usuario=?').all(usuario)) {
      (vinculos[l.sugestao_id] ??= []).push({ sessaoId: l.sessao_id, aderencia: l.aderencia, detalhe: JSON.parse(l.detalhe) });
    }
    return q('SELECT * FROM sugestoes WHERE usuario=? AND (criado_em IS NULL OR criado_em<=?) ORDER BY criado_em DESC, id').all(usuario, Math.min(ate, 9e15))
      .map((l) => ({
        id: l.id, avaliacaoId: l.avaliacao_id, avaliacaoTipo: l.avaliacao_tipo, fichaId: l.ficha_id,
        exercicioId: l.exercicio_id, acao: l.acao, estado: l.estado, criadoEm: l.criado_em,
        decididoEm: l.decidido_em, ...JSON.parse(l.conteudo), treinos: vinculos[l.id] ?? [],
      }));
  }

  /** Monta o pedido semanal a partir do histórico, na data `agora` (e sem enxergar nada depois dela). */
  function montarPedido(usuario, { avaliacaoId, agora, fusoHoras, ate = agora }) {
    const d = dados(usuario, ate);
    return montarSemanal({ avaliacaoId, agora, fusoHoras, ...d });
  }

  function arquivarRelatorio(usuario, { semana, id, criadoEm, dadosAte, pedido, resposta }) {
    tx(() => {
      q('INSERT OR REPLACE INTO relatorios VALUES (?,?,?,?,?,?,?)').run(
        usuario, semana, id, criadoEm, dadosAte ?? null, JSON.stringify(pedido), JSON.stringify(resposta));
      memoria.registrarRecomendacoes(usuario, { relatorioId: id, semana, criadoEm, sugestoes: resposta.sugestoes ?? [] });
    });
  }
  const contar = (u) => ({
    sessoes: q('SELECT COUNT(*) n FROM sessoes WHERE usuario=?').get(u).n,
    esforco: q('SELECT COUNT(*) n FROM esforco WHERE usuario=?').get(u).n,
    versoes: q('SELECT COUNT(*) n FROM fichas_versoes WHERE usuario=?').get(u).n,
    medidas: q('SELECT COUNT(*) n FROM medidas WHERE usuario=?').get(u).n,
    relatorios: q('SELECT COUNT(*) n FROM relatorios WHERE usuario=?').get(u).n,
    sugestoes: q('SELECT COUNT(*) n FROM sugestoes WHERE usuario=?').get(u).n,
  });
  /** Apaga TUDO de um usuário (direito de remoção). */
  const apagarUsuario = (u) => tx(() => {
    for (const t of ['sessoes', 'esforco', 'fichas_versoes', 'planos', 'medidas', 'estado', 'relatorios', 'sugestoes',
      'sugestao_treinos', 'chat', 'conflitos', 'recomendacoes', 'resumos', 'memoria']) {
      q(`DELETE FROM ${t} WHERE usuario=?`).run(u);
    }
  });

  const relatorioDa = (u, semana) => {
    const l = q('SELECT id, criado_em, dados_ate FROM relatorios WHERE usuario=? AND semana=?').get(u, semana);
    return l ? { id: l.id, criadoEm: l.criado_em, dadosAte: l.dados_ate } : null;
  };

  return {
    geracaoPrivacidade: (u) => getEstado(u, 'geracaoPrivacidade', 0),
    receber, usuarios, enviadoEm, temHistorico, ultimoTreinoMs, contarSessoes, defasagem, montarPedido, dados, sugestoesDe,
    estadoPublico, conflitosAbertos, revisaoAtiva, definirRevisaoAtiva,
    consentimentos, aplicarConsentimentos, configEfetiva, atualizarConfig,
    chatAdicionar, chatAtualizar, chatListar, chatListarAntes, chatUltimas, chatExisteAntes, chatExisteApos,
    chatPendentes, chatObter, chatContarUltimaHora, chatFecharPendentes,
    arquivarRelatorio, relatorioDa, contar, apagarUsuario, memoria, servidorId: () => servidorId,
    fechar: () => db.close(),
  };
}
