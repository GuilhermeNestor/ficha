// Tokens do servidor (SEGURANCA.md §3.1): armazenamento só por hash + CLI de gestão.
//
//   formato  fp<tipo>_<id 12 hex>_<segredo 43 base64url>   tipo = app | mcp | agd
//   hash     SHA-256("fp-token-v1\0" || token) em hex, comparado com timingSafeEqual
//
// O segredo tem 256 bits uniformes (crypto.randomBytes): KDF lento não acrescenta nada, porque não há
// dicionário a atacar; inverter o SHA-256 exigiria ~2^256 tentativas. O prefixo de domínio impede reuso
// do hash em outro contexto. Vazar o arquivo de hashes não permite autenticar.
//
// CLI (rodar como o usuário do serviço, em /opt/fp):
//   sudo -u fp node src/tokens.js criar --tipo app|mcp|agd [--usuario U] [--rotulo R] [--substituir]
//   sudo -u fp node src/tokens.js listar [--usuario U] [--todos]
//   sudo -u fp node src/tokens.js revogar <id>
//   sudo -u fp node src/tokens.js importar-env [--arquivo /etc/fp/api.conf]
// Arquivo: FP_ARQUIVO_TOKENS (padrão ./dados/tokens.sqlite).
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { DatabaseSync } from 'node:sqlite';

export const TIPOS = ['app', 'mcp', 'agd'];
export const RE_TOKEN = /^fp(app|mcp|agd)_([0-9a-f]{12})_([A-Za-z0-9_-]{43})$/;
export const RE_USUARIO = /^[a-z0-9_-]{1,32}$/;
const RE_ID = /^(?:[0-9a-f]{12}|leg[0-9a-f]{9})$/;

export const hashToken = (token) => createHash('sha256').update('fp-token-v1\0').update(token, 'utf8').digest('hex');

/** Compara dois hashes hex de 64 caracteres em tempo constante. */
export function hashIgual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== 64 || b.length !== 64) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

export function gerarToken(tipo) {
  if (!TIPOS.includes(tipo)) throw new Error(`tipo inválido: ${tipo}`);
  const id = randomBytes(6).toString('hex');
  const segredo = randomBytes(32).toString('base64url'); // 43 caracteres
  return { id, token: `fp${tipo}_${id}_${segredo}` };
}

/** Separa um token no formato novo. null se não casar o formato. */
export function analisarToken(token) {
  const m = typeof token === 'string' ? RE_TOKEN.exec(token) : null;
  return m ? { tipo: m[1], id: m[2] } : null;
}

export function abrirTokens(arquivo) {
  if (arquivo !== ':memory:') {
    const dir = dirname(resolve(arquivo));
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(arquivo);
  if (arquivo !== ':memory:') { try { chmodSync(arquivo, 0o600); } catch { /* Windows */ } }
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS tokens (
      id TEXT PRIMARY KEY,
      tipo TEXT NOT NULL CHECK (tipo IN ('app','mcp','agd')),
      usuario TEXT,
      hash TEXT NOT NULL UNIQUE,
      rotulo TEXT NOT NULL DEFAULT '',
      criado INTEGER NOT NULL,
      revogado INTEGER,
      ultimo_uso INTEGER,
      legado INTEGER NOT NULL DEFAULT 0
    );`);
  const st = {
    porId: db.prepare('SELECT * FROM tokens WHERE id = ?'),
    porHash: db.prepare('SELECT * FROM tokens WHERE hash = ?'),
    inserir: db.prepare('INSERT INTO tokens (id, tipo, usuario, hash, rotulo, criado, legado) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    revogar: db.prepare('UPDATE tokens SET revogado = ? WHERE id = ? AND revogado IS NULL'),
    revogarMcp: db.prepare("UPDATE tokens SET revogado = ? WHERE tipo = 'mcp' AND usuario = ? AND revogado IS NULL"),
    ativosMcp: db.prepare("SELECT COUNT(*) AS n FROM tokens WHERE tipo = 'mcp' AND usuario = ? AND revogado IS NULL"),
    uso: db.prepare('UPDATE tokens SET ultimo_uso = ? WHERE id = ?'),
    ativosTipo: db.prepare('SELECT COUNT(*) AS n FROM tokens WHERE tipo = ? AND revogado IS NULL'),
  };

  function validarDados({ tipo, usuario, rotulo }) {
    if (!TIPOS.includes(tipo)) throw new Error('--tipo deve ser app, mcp ou agd.');
    if (tipo === 'agd') { if (usuario) throw new Error('Token agd não tem usuário.'); } else if (!RE_USUARIO.test(usuario ?? '')) {
      throw new Error('--usuario obrigatório (a-z, 0-9, _ ou -, até 32).');
    }
    if (rotulo != null && (typeof rotulo !== 'string' || rotulo.length > 40 || /[\u0000-\u001f]/.test(rotulo))) {
      throw new Error('--rotulo até 40 caracteres, sem controle.');
    }
  }

  return {
    /** Cria e devolve { id, token }. O token só existe aqui: o banco guarda o hash. */
    criar({ tipo, usuario = null, rotulo = '', substituir = false, agora = Date.now() }) {
      validarDados({ tipo, usuario, rotulo });
      if (tipo === 'mcp' && st.ativosMcp.get(usuario).n > 0) {
        if (!substituir) throw new Error(`Já existe token mcp ativo para "${usuario}". Use --substituir.`);
        st.revogarMcp.run(agora, usuario);
      }
      const { id, token } = gerarToken(tipo);
      st.inserir.run(id, tipo, tipo === 'agd' ? null : usuario, hashToken(token), rotulo ?? '', agora, 0);
      return { id, token };
    },
    /** Importa um segredo antigo (env). Idempotente: o mesmo segredo não entra duas vezes. */
    importarLegado({ tipo, usuario = null, segredo, agora = Date.now() }) {
      validarDados({ tipo, usuario, rotulo: 'legado' });
      if (typeof segredo !== 'string' || segredo.length < 24) throw new Error(`segredo legado de ${tipo} com menos de 24 caracteres.`);
      const hash = hashToken(segredo);
      const ja = st.porHash.get(hash);
      if (ja) return { id: ja.id, novo: false };
      const id = `leg${hash.slice(0, 9)}`;
      st.inserir.run(id, tipo, tipo === 'agd' ? null : usuario, hash, 'legado', agora, 1);
      return { id, novo: true };
    },
    revogar(id, agora = Date.now()) {
      if (!RE_ID.test(String(id))) throw new Error('id inválido.');
      const linha = st.porId.get(id);
      if (!linha) return { existe: false, revogado: false };
      st.revogar.run(agora, id);
      return { existe: true, revogado: true };
    },
    /** Lista sem hash e sem token. */
    listar({ usuario = null, todos = false } = {}) {
      let sql = 'SELECT id, tipo, usuario, rotulo, criado, revogado, ultimo_uso, legado FROM tokens';
      const cond = []; const args = [];
      if (usuario) { cond.push('usuario = ?'); args.push(usuario); }
      if (!todos) cond.push('revogado IS NULL');
      if (cond.length) sql += ` WHERE ${cond.join(' AND ')}`;
      return db.prepare(`${sql} ORDER BY criado`).all(...args).map((l) => ({ ...l }));
    },
    porId: (id) => { const l = st.porId.get(id); return l ? { ...l } : null; },
    porHash: (hash) => { const l = st.porHash.get(hash); return l ? { ...l } : null; },
    marcarUso: (id, t) => { st.uso.run(t, id); },
    ativos: (tipo) => st.ativosTipo.get(tipo).n,
    fechar: () => db.close(),
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
function lerArgs(argv) {
  const pos = []; const op = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      if (['substituir', 'todos'].includes(k)) op[k] = true;
      else { op[k] = argv[i + 1]; i++; }
    } else pos.push(a);
  }
  return { pos, op };
}

const data = (ms) => (ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 16) : '-');

/** Executa o CLI. Devolve o código de saída. `saida` recebe o stdout (o token só sai por aqui). */
export function cli(argv, { env = process.env, saida = (t) => process.stdout.write(t), erro = (t) => process.stderr.write(t) } = {}) {
  const { pos, op } = lerArgs(argv);
  const comando = pos[0];
  const arquivo = env.FP_ARQUIVO_TOKENS || './dados/tokens.sqlite';
  if (typeof process.getuid === 'function' && process.getuid() === 0 && env.FP_TOKENS_PERMITIR_ROOT !== '1') {
    erro('Não rode como root: use sudo -u fp (o arquivo precisa ser do usuário do serviço).\n');
    return 1;
  }
  if (!['criar', 'listar', 'revogar', 'importar-env'].includes(comando)) {
    erro('Uso: tokens.js criar --tipo app|mcp|agd [--usuario U] [--rotulo R] [--substituir] | listar [--usuario U] [--todos] | revogar <id> | importar-env [--arquivo F]\n');
    return 64;
  }
  const antigo = process.umask(0o077);
  let st;
  try {
    st = abrirTokens(arquivo);
    if (comando === 'criar') {
      const { id, token } = st.criar({ tipo: op.tipo, usuario: op.usuario ?? null, rotulo: op.rotulo ?? '', substituir: !!op.substituir });
      erro(`Token criado (id ${id}). Ele aparece UMA vez abaixo; guarde agora.\n`);
      saida(`${token}\n`);
      return 0;
    }
    if (comando === 'listar') {
      const linhas = st.listar({ usuario: op.usuario ?? null, todos: !!op.todos });
      saida('id            tipo usuario          rotulo                    criado            revogado          ultimo_uso\n');
      for (const l of linhas) {
        saida(`${l.id.padEnd(13)} ${l.tipo.padEnd(4)} ${String(l.usuario ?? '-').padEnd(16)} ${String(l.rotulo).padEnd(25)} ${data(l.criado).padEnd(17)} ${data(l.revogado).padEnd(17)} ${data(l.ultimo_uso)}\n`);
      }
      return 0;
    }
    if (comando === 'revogar') {
      const r = st.revogar(pos[1]);
      if (!r.existe) { erro('id não encontrado.\n'); return 2; }
      saida(`revogado ${pos[1]}\n`);
      return 0;
    }
    // importar-env
    const caminho = op.arquivo;
    const fonte = caminho ? parseEnv(readFileSync(caminho, 'utf8')) : env;
    let n = 0;
    for (const par of (fonte.API_TOKENS ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
      const i = par.indexOf(':');
      if (i <= 0) throw new Error('API_TOKENS sem usuario: (formato usuario:token).');
      if (st.importarLegado({ tipo: 'app', usuario: par.slice(0, i), segredo: par.slice(i + 1) }).novo) n++;
    }
    for (const par of (fonte.AGENTE_TOKENS ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
      const i = par.indexOf(':');
      if (i <= 0) throw new Error('AGENTE_TOKENS usa usuario:token.');
      if (st.importarLegado({ tipo: 'mcp', usuario: par.slice(0, i), segredo: par.slice(i + 1) }).novo) n++;
    }
    if (fonte.AGENDA_SEGREDO) { if (st.importarLegado({ tipo: 'agd', segredo: fonte.AGENDA_SEGREDO }).novo) n++; }
    saida(`importados ${n} token(s) legado(s). Gere tokens novos (criar), troque nos clientes e revogue os legados.\n`);
    return 0;
  } catch (e) {
    erro(`${e.message}\n`);
    return 1;
  } finally {
    st?.fechar();
    process.umask(antigo);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = cli(process.argv.slice(2));
}
