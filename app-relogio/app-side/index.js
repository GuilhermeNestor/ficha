import { BaseSideService } from "@zeppos/zml/base-side";
import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";

// Ponte com o app Ficha de Treino do celular (127.0.0.1:8765), protocolo v2 (SEGURANCA.md §3.6).
// Não há mais segredo fixo no código: o segredo é desta instalação, recebido no PAREAMENTO
// (o usuário abre "Parear relógio" no celular e confere o código mostrado aqui no relógio) e guardado
// no settingsStorage do app Zepp. Depois disso ele não trafega: pedido e resposta levam HMAC-SHA256
// (@noble/hashes, biblioteca auditada). Resposta sem MAC válido NÃO vira ACK para o relógio.
const URL_PONTE = "http://127.0.0.1:8765";
const CHAVE = "fp_ponte_token";

// UTF-8 sem TextEncoder (pode não existir no runtime do app-side).
export function utf8(texto) {
  const s = unescape(encodeURIComponent(texto));
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
  return b;
}
export const sha256Hex = (texto) => bytesToHex(sha256(utf8(texto)));
export const hmacHex = (chave, msg) => bytesToHex(hmac(sha256, utf8(chave), utf8(msg)));
export const macPedido = (token, requestId, ts, metodo, paramsJson) =>
  hmacHex(token, `req\n${requestId}\n${ts}\n${metodo}\n${sha256Hex(paramsJson)}`);
export const macResposta = (token, requestId, dadosJson) =>
  hmacHex(token, `resp\n${requestId}\n${sha256Hex(dadosJson)}`);
export function igualConstante(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  let dif = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) dif |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return dif === 0;
}

function armazem() {
  // `settings` é global no app-side do Zepp OS; nos testes é substituído.
  return globalThis.settings && globalThis.settings.settingsStorage;
}
const lerToken = () => { const a = armazem(); return a ? a.getItem(CHAVE) || null : null; };
const gravarToken = (t) => { const a = armazem(); if (a) a.setItem(CHAVE, t); };
const apagarToken = () => { const a = armazem(); if (a) a.removeItem(CHAVE); };

const novoId = () => `${Date.now()}_${Math.random().toString(16).slice(2)}`;
const corpoDe = (resposta) => (typeof resposta.body === "string" ? JSON.parse(resposta.body) : resposta.body);

async function parear() {
  const requestId = novoId();
  const resposta = await fetch({
    url: `${URL_PONTE}/parear`, method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ versao: 2, requestId }),
  });
  const env = corpoDe(resposta);
  const d = env && env.dados;
  if (!env || env.app !== "ficha-treino" || env.requestId !== requestId || !d) throw new Error("Resposta inválida. Confira a versão do app celular.");
  if (d.erro) throw new Error(d.erro);
  if (typeof d.token !== "string" || !/^fpponte_[A-Za-z0-9_-]{43}$/.test(d.token) || !/^\d{6}$/.test(String(d.codigo))) {
    throw new Error("Resposta de pareamento inválida.");
  }
  gravarToken(d.token);
  return `Pareamento: código ${d.codigo}. Confirme no celular e toque em SINCRONIZAR de novo.`;
}

async function chamar(token, method, params) {
  const requestId = novoId();
  const ts = Date.now();
  const paramsJson = JSON.stringify(params === undefined ? null : params);
  const resposta = await fetch({
    url: `${URL_PONTE}/rpc`, method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ versao: 2, requestId, ts, method, paramsJson, mac: macPedido(token, requestId, ts, method, paramsJson) }),
  });
  const env = corpoDe(resposta);
  if (!env || env.app !== "ficha-treino" || env.requestId !== requestId) {
    throw new Error("Resposta inválida. Confira a versão do app celular.");
  }
  if (typeof env.dadosJson === "string") {
    if (!igualConstante(macResposta(token, requestId, env.dadosJson), env.mac)) {
      throw new Error("Resposta sem assinatura válida. Sincronize de novo.");
    }
    return { dados: JSON.parse(env.dadosJson) };
  }
  // Sem assinatura: só aceitamos como ERRO (nunca como ACK).
  const erro = env.dados && env.dados.erro;
  return { erroSemAssinatura: typeof erro === "string" ? erro : "Resposta inválida." };
}

AppSideService(BaseSideService({
  onRequest(req, res) {
    const permitidos = ["resultado.salvar", "fichas.obter", "gravacao.parte"];
    if (!permitidos.includes(req.method)) {
      res(null, { erro: "Operação desconhecida" });
      return;
    }
    let respondeu = false;
    let timer;
    const responder = (dados) => {
      if (respondeu) return;
      respondeu = true;
      clearTimeout(timer);
      res(null, dados);
    };
    timer = setTimeout(() => responder({
      erro: "Sem resposta. Abra Ficha de Treino no celular e tente novamente.",
    }), 12000);

    const encaminhar = async () => {
      try {
        const token = lerToken();
        if (!token) { responder({ erro: await parear() }); return; }
        const r = await chamar(token, req.method, req.params);
        if (r.erroSemAssinatura !== undefined) {
          if (r.erroSemAssinatura === "pareamento_necessario") {
            apagarToken();
            responder({ erro: await parear() });
            return;
          }
          if (r.erroSemAssinatura === "aguardando_confirmacao") {
            throw new Error("Confirme o código de pareamento no celular e sincronize de novo.");
          }
          throw new Error(r.erroSemAssinatura);
        }
        const dados = r.dados;
        if (!dados || typeof dados !== "object") throw new Error("Resposta inválida.");
        if (dados.erro) throw new Error(dados.erro);
        if (dados.versao !== 1) throw new Error("Protocolo incompatível.");
        if (req.method === "resultado.salvar" &&
            (dados.persistido !== true || !req.params ||
             !req.params.resultado ||
             dados.resultadoId !== req.params.resultado.id)) {
          throw new Error("Confirmação do resultado inválida.");
        }
        if (req.method === "gravacao.parte" &&
            (!req.params || dados.id !== req.params.id ||
             dados.hash !== req.params.hash ||
             dados.indice !== req.params.indice)) {
          throw new Error("Confirmação da gravação inválida.");
        }
        if (req.method === "fichas.obter" && !dados.pacote) {
          throw new Error("Pacote de fichas ausente.");
        }
        responder(dados);
      } catch (erro) {
        console.log("Sincronização: falhou");
        responder({ erro: (erro && erro.message) || "Falha na sincronização." });
      }
    };
    encaminhar();
  },
}));
