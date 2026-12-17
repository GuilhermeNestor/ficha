import * as hmUI from "@zos/ui";
import { px } from "@zos/utils";
import {
  onDigitalCrown,
  offDigitalCrown,
  onGesture, offGesture, GESTURE_LEFT, GESTURE_RIGHT,
} from "@zos/interaction";
import { DEVICE_WIDTH, DEVICE_HEIGHT } from "../layout.js";
import { aviso } from "../aviso.js";
import { abrir, ir, persistir } from "../fluxo.js";
import { pausar, semDescanso } from "../treino.js";

Page({
  build() {
    let p, ficha;
    try {
      const atual = abrir("descanso");
      if (!atual) return;
      p = atual.p;
      ficha = atual.ficha;
      if (!Number.isFinite(p.fimAbs) || !(p.descanso > 0)) throw new Error("Descanso inválido");
      if (p.fimAbs <= Date.now()) {
        ir(semDescanso(p), ficha);
        return;
      }
      if (!p.alarmeId) p = persistir(p, ficha);
    } catch (e) { aviso(e.message); return; }
    let total = p.descanso;
    let fim = p.fimAbs;
    let acumulado = 0;
    let timer = null;
    let saiu = false;
    let ultimoNumero = -1;

    const texto = (
      x, y, w, h, text, size, color = 0xffffff
    ) => hmUI.createWidget(hmUI.widget.TEXT, {
      x: px(x),
      y: px(y),
      w: px(w),
      h: px(h),
      text,
      text_size: px(size),
      color,
      align_h: hmUI.align.CENTER_H,
      align_v: hmUI.align.CENTER_V,
      text_style: hmUI.text_style.ELLIPSIS,
    });

    hmUI.createWidget(hmUI.widget.FILL_RECT, {
      x: 0,
      y: 0,
      w: DEVICE_WIDTH,
      h: DEVICE_HEIGHT,
      color: 0x000000,
    });

    const anel = hmUI.createWidget(hmUI.widget.ARC, {
      x: 0,
      y: 0,
      w: DEVICE_WIDTH,
      h: DEVICE_HEIGHT,
      line_width: px(14),
      start_angle: -90,
      end_angle: 270,
      color: 0x168cff,
    });

    texto(
      110, 48, 260, 40,
      "DESCANSO",
      26,
      0x168cff
    );

    const numero = texto(
      90, 84, 300, 160, "", 150
    );

    texto(
      100, 244, 280, 28,
      "GIRE A COROA: ±5 s",
      18,
      0xaaaaaa
    );

    texto(
      90, 274, 300, 38,
      `PRÓXIMA  ${p.carga ?? 0} kg`,
      28
    );

    const parar = () => {
      if (saiu) return;
      saiu = true;
      if (timer !== null) clearTimeout(timer);
      offDigitalCrown();
      offGesture();
    };
    this.limpar = parar;
    const navegar = acao => {
      if (saiu) return;
      parar();
      const dados = acao === "pausa" ? pausar(p, Date.now())
        : acao === "pular" ? semDescanso(p) : p;
      const executar = () => {
        try { ir(dados, ficha, acao === "lista" || acao === "home" ? acao : undefined); }
        catch (e) { aviso(e.message, executar); }
      };
      executar();
    };
    const botao = (x,y,w,text,acao) => hmUI.createWidget(hmUI.widget.BUTTON, {
      x: px(x), y: px(y), w: px(w), h: px(52), radius: px(26),
      normal_color: 0x202020, press_color: 0x353535,
      text, text_size: px(21), color: 0xffffff, click_func: () => navegar(acao),
    });
    botao(86, 318, 149, "LISTA", "lista");
    botao(245, 318, 149, "PAUSAR", "pausa");
    botao(136, 378, 208, "PULAR", "pular");
    onGesture({callback: g => {
      if (g !== GESTURE_LEFT && g !== GESTURE_RIGHT) return false;
      navegar(g === GESTURE_LEFT ? "lista" : "home");
      return true;
    }});

    const atualizar = () => {
      if (saiu) return;

      const restante = Math.max(0, fim - Date.now());
      const segundos = Math.ceil(restante / 1000);

      if (segundos !== ultimoNumero) {
        ultimoNumero = segundos;

        numero.setProperty(hmUI.prop.MORE, {
          text: String(segundos),
          text_size: px(
            segundos >= 1000
              ? 88
              : segundos >= 100
                ? 118
                : 150
          ),
        });
      }

      anel.setProperty(hmUI.prop.MORE, {
        end_angle:
          -90 + 360 * Math.min(1, restante / (total * 1000)),
      });

      if (restante <= 0) {
        navegar("pular");
      }
    };

    onDigitalCrown({
      callback: (key, degree) => {
        if (saiu || !Number.isFinite(degree)) return;

        acumulado -= degree;

        if (Math.abs(acumulado) < 5) return;

        const passo = acumulado > 0 ? 5 : -5;
        acumulado = 0;

        const restante = Math.max(0, fim - Date.now());

        const novo = Math.max(
          0,
          Math.min(3600000, restante + passo * 1000)
        );

        fim = Date.now() + novo;
        total = Math.max(5, Math.ceil(novo / 1000));

        try {
          if (novo === 0) return navegar("pular");
          p = persistir({ ...p, descanso: total, fimAbs: fim }, ficha);
          atualizar();
        } catch (e) {
          parar();
          aviso(e.message, () => ir(p, ficha));
        }
      },
    });

    const quadro = () => {
      atualizar();

      if (!saiu) {
        timer = setTimeout(quadro, 200);
      }
    };

    quadro();
  },

  onDestroy() {
    if (this.limpar) this.limpar();
  },
});