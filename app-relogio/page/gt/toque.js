import { event } from '@zos/ui';
import { px } from '@zos/utils';

// Soltar o dedo depois de deslizar não deve somar uma rep nem escolher uma linha.
export function aoTocar(widget, acao) {
  let inicio = null;
  const longe = p => !inicio || Math.abs(p.x - inicio.x) > px(16) ||
    Math.abs(p.y - inicio.y) > px(16);
  widget.addEventListener(event.CLICK_DOWN, p => { inicio = { x: p.x, y: p.y }; });
  widget.addEventListener(event.MOVE, p => { if (longe(p)) inicio = null; });
  widget.addEventListener(event.MOVE_OUT, () => { inicio = null; });
  widget.addEventListener(event.CLICK_UP, p => {
    const toque = !longe(p);
    inicio = null;
    if (toque) acao();
  });
}
