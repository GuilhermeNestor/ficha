// Contador de tokens por usuário e por dia. Só números: nenhum conteúdo.
// Fica salvo em arquivo para o reinício do serviço não zerar o gasto.
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function estimarTokens(texto) {
  // Estimativa grosseira (português ~ 3 caracteres por token). Só é usada
  // quando o provedor não informa o uso real.
  return Math.ceil(String(texto).length / 3);
}

export function criarUso({ arquivo = null, fusoHoras = -3, agora = Date.now } = {}) {
  let dados = { dias: {} }; // { "2026-11-29": { usuario: { entrada, saida, chamadas } } }

  if (arquivo) {
    try {
      const lido = JSON.parse(readFileSync(arquivo, 'utf8'));
      if (lido && typeof lido.dias === 'object') dados = lido;
    } catch { /* arquivo novo */ }
  }

  const chaveDia = (t = agora()) =>
    new Date(t + fusoHoras * 3600_000).toISOString().slice(0, 10);

  let sujo = false;
  let timer = null;

  function salvar() {
    if (!arquivo || !sujo) return;
    sujo = false;
    try {
      mkdirSync(dirname(arquivo), { recursive: true });
      const tmp = `${arquivo}.tmp`;
      writeFileSync(tmp, JSON.stringify(dados), { mode: 0o600 });
      renameSync(tmp, arquivo);
    } catch { /* sem disco: segue em memória */ }
  }

  function podar() {
    const corte = chaveDia(agora() - 45 * 86400_000);
    for (const d of Object.keys(dados.dias)) if (d < corte) delete dados.dias[d];
  }

  function registrar(usuario, entrada, saida) {
    const dia = chaveDia();
    const d = (dados.dias[dia] ??= {});
    const u = (d[usuario] ??= { entrada: 0, saida: 0, chamadas: 0 });
    u.entrada += Math.max(0, Math.round(entrada));
    u.saida += Math.max(0, Math.round(saida));
    u.chamadas += 1;
    podar();
    sujo = true;
    if (!timer) {
      timer = setTimeout(() => { timer = null; salvar(); }, 500);
      timer.unref();
    }
  }

  /** Soma de um período. usuario = null soma todos. */
  function somar({ usuario = null, dias = 1 } = {}) {
    let entrada = 0;
    let saida = 0;
    let chamadas = 0;
    for (let i = 0; i < dias; i++) {
      const d = dados.dias[chaveDia(agora() - i * 86400_000)] ?? {};
      for (const [nome, u] of Object.entries(d)) {
        if (usuario && nome !== usuario) continue;
        entrada += u.entrada;
        saida += u.saida;
        chamadas += u.chamadas;
      }
    }
    return { entrada, saida, tokens: entrada + saida, chamadas };
  }

  /** Mês corrente (do dia 1 até hoje). */
  function somarMes({ usuario = null } = {}) {
    const hoje = chaveDia();
    const prefixo = hoje.slice(0, 7);
    let entrada = 0;
    let saida = 0;
    let chamadas = 0;
    for (const [dia, d] of Object.entries(dados.dias)) {
      if (!dia.startsWith(prefixo)) continue;
      for (const [nome, u] of Object.entries(d)) {
        if (usuario && nome !== usuario) continue;
        entrada += u.entrada;
        saida += u.saida;
        chamadas += u.chamadas;
      }
    }
    return { entrada, saida, tokens: entrada + saida, chamadas };
  }

  return { registrar, somar, somarMes, salvar, chaveDia };
}

export function custo(uso, config) {
  const { precoEntradaPorMilhao: pe, precoSaidaPorMilhao: ps } = config;
  if (!pe && !ps) return null;
  return (uso.entrada / 1e6) * (pe || 0) + (uso.saida / 1e6) * (ps || 0);
}

/**
 * Confere se ainda há orçamento. Devolve null se estiver tudo certo ou
 * { codigo, espera } (segundos até liberar) se algum limite foi atingido.
 */
export function verificarOrcamento(usoStore, config, usuario) {
  const dia = usoStore.somar({ usuario, dias: 1 });
  const mes = usoStore.somarMes({ usuario });
  const globalDia = usoStore.somar({ dias: 1 });
  const globalMes = usoStore.somarMes();

  const ate = (n) => n;
  const segundosAteMeiaNoite = () => {
    const agora = Date.now() + config.fusoHoras * 3600_000;
    const d = new Date(agora);
    const prox = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
    return Math.max(60, Math.ceil((prox - agora) / 1000));
  };

  if (config.limiteTokensDia && ate(dia.tokens) >= config.limiteTokensDia) {
    return { codigo: 'limite_tokens_dia', espera: segundosAteMeiaNoite() };
  }
  if (config.limiteTokensMes && mes.tokens >= config.limiteTokensMes) {
    return { codigo: 'limite_tokens_mes', espera: 86400 };
  }
  if (config.limiteTokensGlobalDia && globalDia.tokens >= config.limiteTokensGlobalDia) {
    return { codigo: 'limite_global_dia', espera: segundosAteMeiaNoite() };
  }
  if (config.limiteGastoMes) {
    const gasto = custo(globalMes, config);
    if (gasto != null && gasto >= config.limiteGastoMes) {
      return { codigo: 'limite_gasto_mes', espera: 86400 };
    }
  }
  return null;
}
