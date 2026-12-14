import { aoTocar } from '../toque.js';
import * as ui from '@zos/ui';
import { px } from '@zos/utils';
import { onGesture, offGesture, GESTURE_RIGHT, GESTURE_UP, GESTURE_DOWN,
  onDigitalCrown, offDigitalCrown, createModal, MODAL_CONFIRM } from '@zos/interaction';
import { abrir, ir, descartar } from '../fluxo.js';
import { escolher, finalizar, pausar, progresso, retomar } from '../treino.js';
import { aviso } from '../aviso.js';
import { replace } from '@zos/router';

const LIMA = 0xb6ff00;
const AZUL = 0x46acff;
const texto = (y, h, text, tamanho, color = 0xffffff) =>
  ui.createWidget(ui.widget.TEXT, {
    x: px(66), y: px(y), w: px(348), h: px(h), text,
    text_size: px(tamanho), color, text_style: ui.text_style.ELLIPSIS,
    align_h: ui.align.CENTER_H, align_v: ui.align.CENTER_V,
  });
const botao = (y, w, text, click_func, verde = false) =>
  ui.createWidget(ui.widget.BUTTON, {
    x: px((480 - w) / 2), y: px(y), w: px(w), h: px(54), radius: px(27),
    text, text_size: px(21), normal_color: verde ? LIMA : 0x202020,
    press_color: verde ? 0x8fc700 : 0x373737, color: verde ? 0 : 0xffffff, click_func,
  });
const tempo = ms => {
  const s = Math.floor(Math.max(0, ms) / 1000);
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
};

Page({
  build() {
    let atual;
    try { atual = abrir('lista'); } catch (e) { aviso(e.message); return; }
    if (!atual) return;
    const { p, ficha } = atual;
    const itens = ficha.exercicios;
    const feitas = progresso(p, ficha);
    const pausado = p.pausadaEm != null;
    let saiu = false, modal = false;
    const executar = acao => {
      if (saiu || modal) return;
      saiu = true;
      const tentar = () => {
        try { acao(); } catch (e) { aviso(e.message, tentar); }
      };
      tentar();
    };
    const escolherItem = i => executar(() => ir(escolher(p, ficha, i, Date.now()), ficha));
    const encerrar = () => {
      if (saiu || modal) return;
      const salvar = p.seriesRealizadas.length > 0;
      const dialog = createModal({
        content: salvar
          ? 'Encerrar e salvar só as ' + p.seriesRealizadas.length + ' séries concluídas?'
          : 'Nenhuma série concluída. Descartar este treino?',
        autoHide: true,
        onClick: ev => {
          modal = false;
          if (ev.type !== MODAL_CONFIRM) return;
          executar(() => {
            if (salvar) ir(finalizar(p, Date.now()), ficha);
            else {
              descartar(p);
              replace({ url: 'page/gt/home/index.page' });
            }
          });
        },
      });
      modal = true;
      dialog.show(true);
    };
    ui.createWidget(ui.widget.FILL_RECT, { x: 0, y: 0, w: px(480), h: px(480), color: 0 });
    if (pausado) {
      texto(65, 40, 'TREINO PAUSADO', 25, LIMA);
      texto(111, 80, tempo(p.pausadaEm - p.inicio - (p.pausaMs || 0)), 62);
      texto(196, 42, itens[p.ex].nome, 27);
      texto(242, 36, p.fase === 'descanso'
        ? 'Descanso · ' + Math.max(0, Math.ceil((p.fimAbs - p.pausadaEm) / 1000)) + ' s'
        : 'Série ' + p.serie + ' · ' + (p.reps || 0) + ' reps', 22, 0xcccccc);
      botao(302, 286, 'RETOMAR', () => executar(() => ir(retomar(p, Date.now()), ficha)), true);
      botao(368, 206, 'ENCERRAR', encerrar);
      return;
    }

    // Três linhas reutilizadas, mesmo em fichas com 40 exercícios.
    let inicio = Math.max(0, Math.min(p.ex - 1, itens.length - 3));
    const titulo = texto(40, 38, '', 24, LIMA);
    const status = texto(79, 30, '', 18, AZUL);
    const linhas = [];
    for (let k = 0; k < Math.min(3, itens.length); k++) {
      const y = 116 + k * 64;
      const caixa = ui.createWidget(ui.widget.FILL_RECT, {
        x: px(68), y: px(y), w: px(344), h: px(58), radius: px(18), color: 0x191919,
      });
      const campo = (x, w, tamanho) => ui.createWidget(ui.widget.TEXT, {
        x: px(x), y: px(y), w: px(w), h: px(58), text: '', color: 0xffffff,
        text_size: px(tamanho), text_style: ui.text_style.ELLIPSIS,
        align_h: ui.align.CENTER_H, align_v: ui.align.CENTER_V,
      });
      const nome = campo(78, 234, 21), qtd = campo(312, 94, 20);
      for (const w of [caixa, nome, qtd]) aoTocar(w, () => {
        const i = inicio + k;
        if (feitas[i] < itens[i].series) escolherItem(i);
      });
      linhas.push({ caixa, nome, qtd });
    }
    const atualizar = () => {
      titulo.setProperty(ui.prop.TEXT, 'EXERCÍCIOS  ' + (inicio + 1) + '–' +
        (inicio + linhas.length) + '/' + itens.length);
      linhas.forEach(({ caixa, nome, qtd }, k) => {
        const i = inicio + k, e = itens[i];
        const completo = feitas[i] === e.series;
        const cor = completo ? 0x888888 : i === p.ex ? LIMA : 0xffffff;
        caixa.setProperty(ui.prop.MORE, { color: i === p.ex ? 0x202e10 : 0x191919 });
        nome.setProperty(ui.prop.MORE, { text: e.nome, color: cor });
        qtd.setProperty(ui.prop.MORE, { text: feitas[i] + '/' + e.series,
          color: completo ? LIMA : cor });
      });
    };
    const atualizarTempo = () => {
      if (saiu) return;
      const resto = Math.ceil((p.fimAbs - Date.now()) / 1000);
      status.setProperty(ui.prop.TEXT, resto > 0 ? 'DESCANSO · ' + resto + ' s'
        : 'GIRE A COROA · TOQUE PARA IR');
    };
    const mover = passo => {
      if (saiu || modal) return;
      const novo = Math.max(0, Math.min(inicio + passo, itens.length - linhas.length));
      if (novo !== inicio) { inicio = novo; atualizar(); }
    };
    atualizar();
    atualizarTempo();
    botao(316, 264, 'PAUSAR TREINO', () => executar(() => ir(pausar(p, Date.now()), ficha)), true);
    botao(379, 206, 'ENCERRAR', encerrar);
    let acumulado = 0;
    onDigitalCrown({ callback: (_, degree) => {
      if (!Number.isFinite(degree)) return;
      acumulado -= degree;
      if (Math.abs(acumulado) < 5) return;
      mover(acumulado > 0 ? 1 : -1);
      acumulado = 0;
    }});
    onGesture({ callback: g => {
      if (g === GESTURE_RIGHT) escolherItem(p.ex);
      else if (g === GESTURE_UP) mover(1);
      else if (g === GESTURE_DOWN) mover(-1);
      else return false;
      return true;
    }});
    const timer = p.fase === 'descanso' ? setInterval(atualizarTempo, 1000) : null;
    this.limpar = () => {
      saiu = true;
      if (timer != null) clearInterval(timer);
      offGesture();
      offDigitalCrown();
    };
  },
  onDestroy() { if (this.limpar) this.limpar(); },
});
