// Interfaces nativas substituídas só no processo de teste.
export const px = x => x;
export const estado = { widgets: [], alarmes: new Map(), seq: 0, vibracoes: 0 };
export const widget = { BUTTON: 1, TEXT: 2, ARC: 3, FILL_RECT: 4, STROKE_RECT: 5 };
export const align = {}, text_style = {};
export const event = { CLICK_UP: 1, CLICK_DOWN: 2, MOVE: 3, MOVE_OUT: 4 };
export const prop = { TEXT: 'text', MORE: 'more', VISIBLE: 'visible' };
export function createWidget(tipo, opts) {
  const w = { ...opts, tipo, visible: true, eventos: {},
    addEventListener(k, fn) { this.eventos[k] = fn; },
    setProperty(k, v) { if (k === prop.MORE) Object.assign(this, v); else this[k] = v; },
  };
  estado.widgets.push(w);
  return w;
}
export const replace = ({url}) => { estado.destino = url.split('/')[2]; };
export const setWakeUpRelaunch = ({relaunch}) => { estado.reabrir = relaunch; };
export const KEY_HOME = 1, KEY_EVENT_CLICK = 2, MODAL_CONFIRM = 1;
export const GESTURE_LEFT = 1, GESTURE_RIGHT = 2, GESTURE_UP = 3, GESTURE_DOWN = 4;
export const onGesture = ({callback}) => { estado.gesto = callback; };
export const offGesture = () => { estado.gesto = null; };
export const onDigitalCrown = ({callback}) => { estado.girar = callback; };
export const offDigitalCrown = () => { estado.girar = null; };
export const onKey = ({callback}) => { estado.coroa = callback; };
export const offKey = () => { estado.coroa = null; };
export const createModal = ({onClick}) => ({show() { estado.dialogo = onClick; }});
export const REPEAT_ONCE = 0;
export function set(opts) {
  if (estado.semAlarme) return 0;
  estado.alarmes.set(++estado.seq, opts);
  return estado.seq;
}
export const cancel = id => estado.alarmes.delete(id);
export class Screen {
  onChange(cb) { estado.tela = cb; }
  offChange() { estado.tela = null; }
}
export class Accelerometer {
  onChange(cb) { estado.amostra = cb; }
  offChange() { estado.amostra = null; }
  start() {}
  stop() {}
}
export class Vibrator {
  start() { estado.vibracoes++; }
  stop() {}
  setMode() {}
}
export const BasePage = pagina => pagina;
export const BaseSideService = servico => servico;
export const BaseApp = app => app;
