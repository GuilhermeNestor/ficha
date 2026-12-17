// Fuso horário por nome IANA (America/Sao_Paulo) com compatibilidade com FUSO_HORAS fixo.
//
// "Local" aqui = instante real + deslocamento do fuso naquele instante, lido com getUTC*.
// Sem fuso IANA, o deslocamento é fixo (config.fusoHoras), como era antes.

const DIA_MS = 86_400_000;
const HORA_MS = 3_600_000;

const cacheFmt = new Map();
function formatador(fuso) {
  let f = cacheFmt.get(fuso);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: fuso, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
    cacheFmt.set(fuso, f);
  }
  return f;
}

/** true se `fuso` é um nome IANA que este Node conhece. */
export function fusoValido(fuso) {
  if (typeof fuso !== 'string' || fuso.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(fuso)) return false;
  try { formatador(fuso); return true; } catch { return false; }
}

/** Deslocamento (ms) do fuso no instante `t`: local = t + deslocamento. */
export function deslocamentoMs(t, { fusoIana = null, fusoHoras = -3 } = {}) {
  if (!fusoIana) return fusoHoras * HORA_MS;
  const p = {};
  for (const x of formatador(fusoIana).formatToParts(new Date(t))) p[x.type] = Number(x.value);
  const comoUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return comoUtc - Math.floor(t / 1000) * 1000;
}

/** Date cujo getUTC* devolve o relógio local no instante `t`. */
export const local = (t, fuso) => new Date(t + deslocamentoMs(t, fuso));

/** Instante real em que o relógio do fuso marca ano-mês(1..12)-dia hora:00. */
export function instanteLocal(ano, mes, dia, hora, fuso) {
  const alvo = Date.UTC(ano, mes - 1, dia, hora);
  let t = alvo - deslocamentoMs(alvo, fuso);
  t = alvo - deslocamentoMs(t, fuso);
  return t;
}

const dataStr = (d) => d.toISOString().slice(0, 10);

/** "AAAA-MM-DD" -> {ano, mes, dia}. */
export function partesData(s) {
  const [ano, mes, dia] = s.split('-').map(Number);
  return { ano, mes, dia };
}

/** Data local (AAAA-MM-DD) da última ocorrência de (diaSemana, hora) em ou antes de `t`. */
export function chaveSemana(t, { diaSemana, hora }, fuso) {
  const d = local(t, fuso);
  let atras = (d.getUTCDay() - diaSemana + 7) % 7;
  if (atras === 0 && d.getUTCHours() < hora) atras = 7;
  return dataStr(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - atras * DIA_MS));
}

/** Instante real da próxima ocorrência (estritamente depois de `t`) de (diaSemana, hora). */
export function proximaOcorrencia(t, { diaSemana, hora }, fuso) {
  const d = local(t, fuso);
  const base = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  for (let i = 0; i <= 8; i++) {
    const dia = new Date(base + i * DIA_MS);
    if (dia.getUTCDay() !== diaSemana) continue;
    const inst = instanteLocal(dia.getUTCFullYear(), dia.getUTCMonth() + 1, dia.getUTCDate(), hora, fuso);
    if (inst > t) return inst;
  }
  return t + 7 * DIA_MS;
}

/** Instante real do horário agendado da semana cuja chave é a data local `semana`. */
export function instanteDaSemana(semana, hora, fuso) {
  const { ano, mes, dia } = partesData(semana);
  return instanteLocal(ano, mes, dia, hora, fuso);
}
