import { replace } from '@zos/router';
import { setWakeUpRelaunch } from '@zos/display';
import { set, cancel, REPEAT_ONCE } from '@zos/alarm';
import { carregarSessao, salvarSessao, limparSessao, prepararFinalizacao } from './sessao.js';
import { criarResultado } from './resultados.js';
import { carregarFichas } from './ficha.js';
import { vibrar } from './vibracao.js';

export function reabrirAoAcordar(ativo) {
  try { setWakeUpRelaunch({ relaunch: ativo }); } catch (_) {}
}

export function pagina(p) {
  if (!p) return 'home';
  if (p.fase === 'finalizacao') return 'resumo';
  return p.pausadaEm != null ? 'lista' : p.fase;
}

// A tela reaberta pelo SO pode receber os parâmetros antigos ou nenhum.
// A única fonte de verdade é a sessão gravada, inclusive na finalização.
export function abrir(nome) {
  const p = carregarSessao();
  if (!p || p.fase === 'finalizacao' || (nome !== 'lista' && pagina(p) !== nome)) {
    replace({ url: 'page/gt/' + pagina(p) + '/index.page' });
    return null;
  }
  const ficha = carregarFichas()[p.t];
  if (!ficha || (p.fichaId && p.fichaId !== ficha.id) || !ficha.exercicios[p.ex]) {
    throw new Error('Ficha da sessão indisponível');
  }
  reabrirAoAcordar(true);
  return { p, ficha };
}

function cancelar(id) {
  if (id) {
    try { cancel(id); } catch (_) {}
  }
}

export function descartar(p) {
  limparSessao();
  cancelar(p.alarmeId);
  reabrirAoAcordar(false);
}

// Persiste o ID para poder cancelar mesmo se a página for recriada.
// Só substitui o aviso anterior depois de confirmar a gravação.
export function persistir(p, ficha) {
  const anterior = carregarSessao();
  if (!anterior || p.id !== anterior.id) throw new Error('A sessão mudou. Volte à tela inicial.');
  const s = { ...p };
  const tinha = anterior.alarmeId;
  const espera = s.fase === 'descanso' && s.pausadaEm == null;
  const mesmo = espera && anterior.fimAbs === s.fimAbs && tinha;
  delete s.alarmeId;
  if (mesmo) s.alarmeId = tinha;
  else if (espera && s.fimAbs > Date.now()) {
    try {
      const id = set({ url: 'app-service/fim-descanso', time: Math.ceil(s.fimAbs / 1000),
        repeat_type: REPEAT_ONCE, store: false });
      if (id > 0) s.alarmeId = id;
    } catch (_) {} // Sem alarme, a tela ainda confere o horário e vibra ao voltar.
  }
  let gravada;
  try {
    gravada = s.fase === 'finalizacao'
      ? prepararFinalizacao(s, criarResultado(s, ficha)) : salvarSessao(s);
  } catch (e) {
    if (!mesmo) cancelar(s.alarmeId);
    throw e;
  }
  if (tinha && !mesmo && anterior.fimAbs > Date.now()) cancelar(tinha);
  if (anterior.fase === 'descanso' && anterior.pausadaEm == null &&
      anterior.fimAbs <= Date.now() && !tinha && s.fase === 'exercicio') vibrar('fim');
  return gravada;
}

export function ir(p, ficha, destino) {
  const s = persistir(p, ficha);
  replace({ url: 'page/gt/' + (destino || pagina(s)) + '/index.page' });
}
