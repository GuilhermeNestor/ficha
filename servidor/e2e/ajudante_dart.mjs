// Ajudante dos testes de integração do app Flutter (app-celular/test/integracao_servidor_test.dart).
// Sobe o servidor REAL (processo separado, HERMES_MODO=demo, banco temporário, token criado por tokens.js),
// e obedece comandos JSON, um por linha, no stdin. Responde um JSON por linha no stdout.
//   {"cmd":"revogar"}     revoga o token do app (como o CLI)
//   {"cmd":"reinstalar"}  para o servidor, APAGA o banco do histórico e sobe de novo na mesma porta (token continua)
//   {"cmd":"perfil"}      grava o perfil fictício de 6 meses em arquivo e devolve o caminho
//   {"cmd":"chat","n":130}  grava N pares de mensagens direto no banco (a API limita a 6 envios/min; isto só serve p/ testar paginação)
//   {"cmd":"sair"}
// Nenhuma chamada paga: modo demo (simulador local), sem rede externa.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { createServer as criarSrv } from 'node:net';
import { abrirTokens } from '../src/tokens.js';
import { abrirHistorico } from '../src/historico.js';
import { gerarPerfil } from '../test/fixtures/perfil-ficticio/gerar.js';

const raiz = fileURLToPath(new URL('..', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'fp-int-'));
const portaLivre = () => new Promise((ok, falha) => {
  const t = criarSrv(); t.once('error', falha);
  t.listen(0, '127.0.0.1', () => { const p = t.address().port; t.close(() => ok(p)); });
});
const porta = await portaLivre();
const portaInterna = await portaLivre();
const arquivoTokens = join(dir, 'tokens.sqlite');
const tk = abrirTokens(arquivoTokens);
const { id: tokenId, token } = tk.criar({ tipo: 'app', usuario: 'teste', rotulo: 'integracao-dart' });
tk.fechar();

const f = (n) => join(dir, n);
let proc = null;
const subir = async () => {
  proc = spawn(process.execPath, ['src/index.js'], {
    cwd: raiz,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      HOST: '127.0.0.1', PORT: String(porta), PORT_INTERNA: String(portaInterna), HERMES_MODO: 'demo', AGENDA_ATIVA: '0',
      FP_TOKENS_LEGADO: '0',
      ARQUIVO_USO: f('uso.json'), ARQUIVO_SNAPSHOTS: f('s.json'), ARQUIVO_HISTORICO: f('h.sqlite'), ARQUIVO_CAIXA: f('c.json'),
      FP_ARQUIVO_TOKENS: arquivoTokens,
    },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`http://127.0.0.1:${portaInterna}/saude`)).ok) return; } catch { /* aguardando */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('servidor não subiu');
};
const parar = async () => {
  if (!proc) return;
  const saiu = new Promise((r) => proc.once('exit', r));
  proc.kill();
  await Promise.race([saiu, new Promise((r) => setTimeout(r, 5000))]);
  proc = null;
};
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

try {
  await subir();
} catch (e) {
  out({ evento: 'erro', mensagem: String(e) });
  process.exit(1);
}
out({ evento: 'pronto', base: `http://127.0.0.1:${porta}`, token, tokenId });

const rl = createInterface({ input: process.stdin });
for await (const linha of rl) {
  let c;
  try { c = JSON.parse(linha); } catch { continue; }
  try {
    if (c.cmd === 'revogar') {
      const t2 = abrirTokens(arquivoTokens); t2.revogar(tokenId); t2.fechar();
      out({ evento: 'revogado' });
    } else if (c.cmd === 'reinstalar') {
      await parar();
      for (const n of ['h.sqlite', 'h.sqlite-wal', 'h.sqlite-shm', 's.json', 'c.json', 'uso.json']) {
        try { if (existsSync(f(n))) rmSync(f(n)); } catch { /* ignora */ }
      }
      await subir();
      out({ evento: 'reinstalado' });
    } else if (c.cmd === 'perfil') {
      const p = gerarPerfil();
      const caminho = f('perfil.json');
      writeFileSync(caminho, JSON.stringify({ sessoes: p.sessoes, fichasVersoes: p.fichasVersoes, medidas: p.medidas, sugestoes: p.sugestoes, agoraMs: p.agoraMs }));
      out({ evento: 'perfil', caminho });
    } else if (c.cmd === 'chat') {
      const h = abrirHistorico(f('h.sqlite'));
      for (let i = 1; i <= c.n; i++) {
        h.chatAdicionar('teste', { id: `sem_${i}`, papel: 'usuario', texto: `pergunta ${i}`, estado: 'pronta' }, 1_700_000_000_000 + i * 2);
        h.chatAdicionar('teste', { id: `sem_${i}_r`, papel: 'assistente', texto: `resposta ${i}`, estado: 'pronta' }, 1_700_000_000_000 + i * 2 + 1);
      }
      (h.fechar ?? h.close)?.call(h);
      out({ evento: 'chat', n: c.n });
    } else if (c.cmd === 'sair') {
      break;
    }
  } catch (e) {
    out({ evento: 'erro', mensagem: String(e) });
  }
}
await parar();
try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* temporário */ }
process.exit(0);
