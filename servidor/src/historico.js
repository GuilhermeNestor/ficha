// Histórico por treino de cada usuário, em SQLite (node:sqlite, Node >= 22.13).
//
// O celular continua sendo a fonte principal. Aqui fica uma cópia do que o
// usuário autorizou, para a API calcular os números da semana mesmo com o app
// fechado: sessões, séries, esforço, versões da ficha (a ficha como estava no
// dia de cada treino), planos, medidas (só se autorizadas), perfil sem dado
// pessoal e os relatórios gerados. O Hermes nunca acessa este banco.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Invalido, procurarProibida } from './validar.js';
import { montarSemanal } from './resumo.js';

const ehObjeto = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const ID = /^[A-Za-z0-9_.:-]{1,120}$/;
const MAX_SESSOES = 200;
const MAX_VERSOES = 500;
const MAX_SUGESTOES = 300;
const ESTADOS_SUGESTAO = ['pendente', 'aceita', 'ignorada', 'obsoleta'];

function exigeId(v, campo) {
  if (typeof v !== 'string' || !ID.test(v)) throw new Invalido(`${campo} inválido.`);
  return v;
}
function exigeMs(v, campo) {
  if (!Number.isInteger(v) || v < 0 || v > 4_102_444_800_000) throw new Invalido(`${campo} inválido.`);
  return v;
}

export function abrirHistorico(arquivo = ':memory:') {
  if (arquivo !== ':memory:') mkdirSync(dirname(arquivo), { recursive: true });
  const db = new DatabaseSync(arquivo);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS sessoes (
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
    );
  `);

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

  /** Valida e grava um envio do app. Idempotente: o mesmo envio duas vezes dá o mesmo banco. */
  function receber(usuario, corpo, agora = Date.now()) {
    if (!ehObjeto(corpo)) throw new Invalido('envie um objeto JSON.');
    if (corpo.versao !== 1) throw new Invalido('versão do histórico não suportada.');
    const proibida = procurarProibida(corpo);
    if (proibida) throw new Invalido(`campo não permitido: ${proibida}`);

    const sessoes = corpo.sessoes ?? [];
    const versoes = corpo.fichasVersoes ?? [];
    if (!Array.isArray(sessoes) || sessoes.length > MAX_SESSOES) throw new Invalido('sessoes inválido.');
    if (!Array.isArray(versoes) || versoes.length > MAX_VERSOES) throw new Invalido('fichasVersoes inválido.');

    for (const s of sessoes) {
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
    }
    for (const v of versoes) {
      exigeId(v?.fichaId, 'versão.fichaId'); exigeMs(v.desde, 'versão.desde');
      if (!ehObjeto(v.ficha) || !Array.isArray(v.ficha.exercicios ?? [])) throw new Invalido('versão.ficha inválida.');
    }
    const sugestoes = corpo.sugestoes ?? [];
    if (!Array.isArray(sugestoes) || sugestoes.length > MAX_SUGESTOES) throw new Invalido('sugestoes inválido.');
    for (const g of sugestoes) {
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
    }
    const temResto = Array.isArray(corpo.fichasAtivas);
    if (temResto) {
      corpo.fichasAtivas.forEach((x) => exigeId(x, 'fichasAtivas'));
      if (!Array.isArray(corpo.planos ?? []) || !Array.isArray(corpo.medidas ?? [])) throw new Invalido('planos/medidas inválidos.');
      for (const p of corpo.planos ?? []) { exigeId(p?.fichaId, 'plano.fichaId'); exigeId(p?.exercicioId, 'plano.exercicioId'); if (!ehObjeto(p.plano)) throw new Invalido('plano inválido.'); }
      for (const m of corpo.medidas ?? []) { exigeId(m?.id, 'medida.id'); exigeMs(m.data, 'medida.data'); }
      if (corpo.perfil != null && !ehObjeto(corpo.perfil)) throw new Invalido('perfil inválido.');
    }

    tx(() => {
      for (const s of sessoes) {
        q('INSERT OR REPLACE INTO sessoes VALUES (?,?,?,?,?,?,?)').run(
          usuario, s.id, s.fichaId, s.inicio, s.fim ?? null, s.duracaoMs ?? null,
          JSON.stringify({ cargas: s.cargas ?? null, seriesRealizadas: s.seriesRealizadas ?? null }));
        q('DELETE FROM esforco WHERE usuario=? AND sessao_id=?').run(usuario, s.id);
        for (const e of s.esforco ?? []) {
          q('INSERT OR REPLACE INTO esforco VALUES (?,?,?,?,?,?)').run(
            usuario, s.id, e.exercicioId, e.serie, e.resposta ?? null, e.desconforto ?? null);
        }
      }
      for (const v of versoes) {
        q('INSERT OR REPLACE INTO fichas_versoes VALUES (?,?,?,?)').run(usuario, v.fichaId, v.desde, JSON.stringify(v.ficha));
      }
      if (temResto) {
        setEstado(usuario, 'fichasAtivas', corpo.fichasAtivas);
        setEstado(usuario, 'musculosConfirmados', ehObjeto(corpo.musculosConfirmados) ? corpo.musculosConfirmados : {});
        setEstado(usuario, 'perfil', corpo.perfil ?? null);
        setEstado(usuario, 'ultimaRevisaoDivisaoMs', Number.isInteger(corpo.ultimaRevisaoDivisaoMs) ? corpo.ultimaRevisaoDivisaoMs : null);
        q('DELETE FROM planos WHERE usuario=?').run(usuario);
        for (const p of corpo.planos ?? []) {
          q('INSERT OR REPLACE INTO planos VALUES (?,?,?,?)').run(usuario, p.fichaId, p.exercicioId, JSON.stringify(p.plano));
        }
        // Medidas só existem aqui se o usuário autorizou. Desautorizar apaga.
        q('DELETE FROM medidas WHERE usuario=?').run(usuario);
        const autorizadas = corpo.medidasAutorizadas !== false;
        setEstado(usuario, 'medidasAutorizadas', autorizadas);
        if (autorizadas) {
          for (const m of corpo.medidas ?? []) {
            q('INSERT OR REPLACE INTO medidas VALUES (?,?,?,?,?,?)').run(
              usuario, m.id, m.data, m.pesoKg ?? null, m.gorduraPct ?? null, m.cinturaCm ?? null);
          }
        }
      }
      for (const g of sugestoes) {
        q('INSERT OR REPLACE INTO sugestoes VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
          usuario, g.id, g.avaliacaoId, g.avaliacaoTipo ?? null, g.fichaId ?? null, g.exercicioId ?? null,
          g.acao, g.estado, g.criadoEm ?? null, g.decididoEm ?? null,
          JSON.stringify({
            titulo: g.titulo ?? null, motivo: g.motivo ?? null, confianca: g.confianca ?? null,
            evidencia: g.evidencia ?? [], alteracao: g.alteracao ?? null,
          }));
      }
      if (typeof corpo.revisaoAtiva === 'boolean') setEstado(usuario, 'revisaoAtiva', corpo.revisaoAtiva);
      setEstado(usuario, 'enviadoEm', agora);
      vincularTreinos(usuario);
    });
    // Confirmação por registro: o app só dá como enviado o que está nestas listas.
    return {
      sessoes: sessoes.length, versoes: versoes.length, sugestoes: sugestoes.length, resto: temResto,
      servidorId,
      confirmados: {
        sessoes: sessoes.map((x) => x.id),
        versoes: versoes.map((x) => `${x.fichaId}:${x.desde}`),
        sugestoes: sugestoes.map((x) => x.id),
        resto: temResto,
      },
    };
  }

  /** O app pergunta isto antes de enviar: o servidor é o mesmo de sempre? */
  const estadoPublico = (u) => ({
    servidorId, enviadoEm: enviadoEm(u), ...contar(u), revisaoAtiva: getEstado(u, 'revisaoAtiva', true),
  });

  const revisaoAtiva = (u) => getEstado(u, 'revisaoAtiva', true) !== false;
  function definirRevisaoAtiva(u, ativa) { setEstado(u, 'revisaoAtiva', !!ativa); }

  // ---- Ciclo da sugestão: sugerida -> aceita -> treinou com a mudança ----
  function avaliarAderencia(acao, alt, series) {
    const maxCarga = series.reduce((m, x) => Math.max(m, Number.isFinite(x.carga) ? x.carga : 0), 0);
    if (!alt) return ['nao_avaliavel', { motivo: 'sem_alteracao' }];
    if (acao === 'ajustar_series' || (acao === 'ajustar_plano' && alt.campo === 'series')) {
      const feitas = series.length;
      return [feitas === alt.para ? 'seguiu' : 'nao_seguiu', { planejado: alt.para, feito: feitas }];
    }
    if (acao === 'sugerir_carga') {
      const alvo = alt.cargaSugeridaKg; const atual = alt.cargaAtualKg;
      const sobe = !(Number.isFinite(atual) && alvo < atual);
      const ok = sobe ? maxCarga >= alvo - 0.01 : maxCarga <= alvo + 0.01;
      return [ok ? 'seguiu' : 'nao_seguiu', { sugeridaKg: alvo, cargaMaxUsadaKg: maxCarga }];
    }
    return ['nao_avaliavel', { campo: alt.campo ?? null, para: alt.para ?? null, repsFeitas: series.map((x) => x.repeticoes ?? null) }];
  }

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
  const chatListar = (u, { apos = 0, limite = 100 } = {}) =>
    q('SELECT seq, id, papel, texto, estado, criado_em FROM chat WHERE usuario=? AND seq>? ORDER BY seq LIMIT ?').all(u, apos, limite)
      .map((l) => ({ seq: l.seq, id: l.id, papel: l.papel, texto: l.texto, estado: l.estado, criadoEm: l.criado_em }));
  const chatObter = (u, id) => q('SELECT seq, id, papel, texto, estado, criado_em FROM chat WHERE usuario=? AND id=?').get(u, id) ?? null;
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
    q('INSERT OR REPLACE INTO relatorios VALUES (?,?,?,?,?,?,?)').run(
      usuario, semana, id, criadoEm, dadosAte ?? null, JSON.stringify(pedido), JSON.stringify(resposta));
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
    for (const t of ['sessoes', 'esforco', 'fichas_versoes', 'planos', 'medidas', 'estado', 'relatorios', 'sugestoes', 'sugestao_treinos', 'chat']) {
      q(`DELETE FROM ${t} WHERE usuario=?`).run(u);
    }
  });

  return {
    receber, usuarios, enviadoEm, temHistorico, ultimoTreinoMs, montarPedido, dados, sugestoesDe,
    estadoPublico, revisaoAtiva, definirRevisaoAtiva,
    chatAdicionar, chatAtualizar, chatListar, chatObter, chatContarUltimaHora, chatFecharPendentes,
    arquivarRelatorio, contar, apagarUsuario, fechar: () => db.close(),
  };
}
