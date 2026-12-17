// Autenticação e limites (SEGURANCA.md §3.1 e §3.3).
//
// autenticar(req, tipos, { rota, socket }) ->
//   { tipo, usuario, tokenId }            credencial válida e do tipo aceito pela rota
//   { bloqueado: true, espera, codigo }   429 (limite por token/rota ou excesso de falhas)
//   null                                  401 idêntico para todo motivo (o motivo só vai ao log)
//
// Ordem: bloqueio por falhas -> credencial nova (fp<tipo>_<id>_<segredo>, busca por id + timingSafeEqual)
// -> legado (API_TOKENS/AGENTE_TOKENS/AGENDA_SEGREDO e linhas legado=1), só se `legado` -> limites por token.
import { createHash, timingSafeEqual } from 'node:crypto';
import { analisarToken, hashToken, hashIgual } from './tokens.js';

const MIN = 60_000;
const HORA = 60 * MIN;

/** Limites por token e rota (os de /avaliar, /automatico/rodar-agora e 30/h do chat ficam no app.js). */
export const LIMITES = {
  status: [[30, MIN]],
  uso: [[30, MIN]],
  historico_put: [[60, MIN]],
  historico_delete: [[3, HORA]],
  historico_estado: [[30, MIN]],
  config_put: [[10, MIN]],
  chat_get: [[90, MIN]],
  chat_post: [[6, MIN]],
  caixa: [[30, MIN]],
  caixa_lido: [[30, MIN]],
  mcp: [[120, MIN]],
  agendar: [[12, HORA]],
  interno_estado: [[60, HORA]],
};
export const TOTAL_APP_POR_MIN = 300;
export const FALHAS_POR_CHAVE = 20; // por minuto -> bloqueio de 10 min
export const BLOQUEIO_FALHAS_MS = 10 * MIN;
export const FALHAS_GLOBAIS = 200; // por minuto -> bloqueio global de 1 min

const sha256hex = (t) => createHash('sha256').update(t).digest('hex');
function igualHex(a, b) {
  const x = Buffer.from(a); const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Janela deslizante simples (listas pequenas: o maior limite é 300). */
function criarJanelas(agora) {
  const mapa = new Map();
  return {
    /** Registra um evento; devolve 0 se coube, ou segundos de espera. */
    consumir(chave, max, janela) {
      const t = agora();
      const l = (mapa.get(chave) ?? []).filter((x) => t - x < janela);
      if (l.length >= max) { mapa.set(chave, l); return Math.max(1, Math.ceil((l[0] + janela - t) / 1000)); }
      l.push(t); mapa.set(chave, l);
      return 0;
    },
    contar(chave, janela) {
      const t = agora();
      const l = (mapa.get(chave) ?? []).filter((x) => t - x < janela);
      mapa.set(chave, l);
      return l.length;
    },
    limpar() {
      const t = agora();
      for (const [k, l] of mapa) if (!l.length || t - l[l.length - 1] > 2 * HORA) mapa.delete(k);
    },
  };
}

/** Chave de origem para o limite de falhas. Só confia no X-Forwarded-For na socket pública (cliente = tailscaled). */
export function chaveOrigem(req, socket) {
  if (socket !== 'publica') return 'interna';
  const xff = req.headers['x-forwarded-for'];
  const primeiro = typeof xff === 'string' ? xff.split(',')[0].trim() : '';
  const ip = /^[0-9a-fA-F:.]{2,45}$/.test(primeiro) ? primeiro : (req.socket?.remoteAddress ?? '?');
  return `ip:${ip}`;
}

export function criarAutenticador({
  config, store = null, legado = true, limitar = true, agora = Date.now, log = () => {}, limites = LIMITES,
}) {
  const janelas = criarJanelas(agora);
  const bloqueadoAte = new Map(); // chave -> ms
  let globalAte = 0;
  const ultimoUsoGravado = new Map(); // id -> ms
  const limpeza = setInterval(() => {
    janelas.limpar();
    const t = agora();
    for (const [k, v] of bloqueadoAte) if (v < t) bloqueadoAte.delete(k);
  }, MIN);
  limpeza.unref?.();

  function marcarUso(id) {
    if (!store) return;
    const t = agora();
    if (t - (ultimoUsoGravado.get(id) ?? 0) < MIN) return;
    ultimoUsoGravado.set(id, t);
    try { store.marcarUso(id, t); } catch { /* uso é informativo */ }
  }

  function credencialNova(token) {
    const p = analisarToken(token);
    if (!p || !store) return null;
    const linha = store.porId(p.id);
    if (!linha || linha.legado) return { falha: 'token_inexistente' };
    if (!hashIgual(hashToken(token), linha.hash)) return { falha: 'token_invalido' };
    if (linha.tipo !== p.tipo) return { falha: 'token_invalido' };
    if (linha.revogado != null) return { falha: 'token_revogado' };
    return { tipo: linha.tipo, usuario: linha.usuario ?? null, tokenId: linha.id };
  }

  function credencialLegada(segredo, viaAgenda) {
    if (!legado || typeof segredo !== 'string' || !segredo) return null;
    // Linhas importadas (legado=1) — busca por hash de domínio separado.
    if (store) {
      const linha = store.porHash(hashToken(segredo));
      if (linha && linha.legado && hashIgual(hashToken(segredo), linha.hash)) {
        if (linha.revogado != null) return { falha: 'token_revogado' };
        if (viaAgenda && linha.tipo !== 'agd') return { falha: 'token_invalido' };
        return { tipo: linha.tipo, usuario: linha.usuario ?? null, tokenId: linha.id, legado: true };
      }
    }
    // Variáveis de ambiente (como antes da v4).
    const h = sha256hex(segredo);
    if (viaAgenda) {
      if (config.agendaSegredo && igualHex(h, sha256hex(config.agendaSegredo))) return { tipo: 'agd', usuario: null, tokenId: 'legado-agd', legado: true };
      return null;
    }
    for (const [hh, usuario] of config.tokens ?? []) if (igualHex(hh, h)) return { tipo: 'app', usuario, tokenId: `legado-${hh.slice(0, 8)}`, legado: true };
    for (const [hh, usuario] of config.tokensAgente ?? []) if (igualHex(hh, h)) return { tipo: 'mcp', usuario, tokenId: `legado-${hh.slice(0, 8)}`, legado: true };
    return null;
  }

  function falhou(chave, codigo, rota, socket) {
    log('auth', { status: 401, codigo, rota: rota?.id, socket });
    if (!limitar) return null;
    const t = agora();
    // A N-ésima falha na janela já bloqueia (a próxima tentativa recebe 429).
    janelas.consumir(`falha:${chave}`, Infinity, MIN);
    janelas.consumir('falha:*', Infinity, MIN);
    if (janelas.contar(`falha:${chave}`, MIN) >= FALHAS_POR_CHAVE) bloqueadoAte.set(chave, t + BLOQUEIO_FALHAS_MS);
    if (janelas.contar('falha:*', MIN) >= FALHAS_GLOBAIS) globalAte = t + MIN;
    return null;
  }

  return async function autenticar(req, tipos, { rota = null, socket = 'publica' } = {}) {
    const t = agora();
    const chave = chaveOrigem(req, socket);
    if (limitar) {
      const ate = Math.max(bloqueadoAte.get(chave) ?? 0, globalAte);
      if (ate > t) return { bloqueado: true, espera: Math.ceil((ate - t) / 1000), codigo: 'falhas_demais' };
    }

    const cab = req.headers.authorization;
    const m = typeof cab === 'string' ? /^Bearer ([^\s]{1,200})$/.exec(cab.trim()) : null;
    const token = m ? m[1] : null;
    const agenda = req.headers['x-agenda-segredo'];

    let cred = null;
    if (token) cred = credencialNova(token) ?? credencialLegada(token, false);
    if (!cred && tipos.includes('agd') && typeof agenda === 'string' && agenda.length <= 200) cred = credencialLegada(agenda, true);
    if (!cred) return falhou(chave, token || agenda ? 'credencial_invalida' : 'sem_credencial', rota, socket);
    if (cred.falha) return falhou(chave, cred.falha, rota, socket);
    if (!tipos.includes(cred.tipo)) return falhou(chave, 'tipo_errado', rota, socket);

    if (cred.legado) log('auth', { codigo: 'token_legado', tokenId: cred.tokenId, rota: rota?.id });
    else marcarUso(cred.tokenId);

    if (limitar && rota) {
      for (const [max, janela] of limites[rota.id] ?? []) {
        const espera = janelas.consumir(`rota:${cred.tokenId}:${rota.id}:${janela}`, max, janela);
        if (espera) return { bloqueado: true, espera, codigo: 'limite_de_taxa' };
      }
      if (cred.tipo === 'app') {
        const espera = janelas.consumir(`total:${cred.tokenId}`, TOTAL_APP_POR_MIN, MIN);
        if (espera) return { bloqueado: true, espera, codigo: 'limite_de_taxa' };
      }
    }
    return { tipo: cred.tipo, usuario: cred.usuario, tokenId: cred.tokenId };
  };
}
