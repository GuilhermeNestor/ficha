import { aoTocar } from '../toque.js';
import * as hmUI from '@zos/ui';
import { px } from '@zos/utils';
import { replace } from '@zos/router';
import { onDigitalCrown, offDigitalCrown, onKey, offKey,
  onGesture, offGesture, GESTURE_LEFT, GESTURE_RIGHT, KEY_HOME, KEY_EVENT_CLICK } from '@zos/interaction';
import * as sensor from '@zos/sensor';
import { DEVICE_WIDTH, DEVICE_HEIGHT } from '../layout.js';
import { abrir as abrirTreino, ir } from '../fluxo.js';
import { concluirSerie, pausar } from '../treino.js';
import { ultimaCarga, salvarCarga } from '../cargas.js';
import { salvarSessao } from '../sessao.js';
import { criarMultiplos } from '../multi-detectores.js';
import { vibrar } from '../vibracao.js';
import { aviso } from '../aviso.js';
import { criarColeta } from '../coleta-ui.js';

const LIMA = 0xb6ff00;
const fmt = v => Number.isInteger(v) ? String(v) : v.toFixed(1);

Page({
  build() {
    let p, ficha, ex;
    try {
      const atual = abrirTreino('exercicio');
      if (!atual) return;
      p = atual.p;
      ficha = atual.ficha;
      ex = ficha.exercicios[p.ex];
    } catch (e) { aviso(e.message); return; }

    let carga, anterior;
    try {
      anterior = ultimaCarga(ficha, ex);
      carga = p.carga === undefined ? anterior : p.carga;
    } catch (e) { aviso(e.message); return; }
    let reps = p.reps || 0;
    let bloqueado = false, editando = false, destruido = false;
    let acumulado = 0, teclaCoroa = KEY_HOME, timerRoda = null;
    const salvo = (p.modelosMovimento || []).find(m => m.exercicioId === ex.id);
    const multi = criarMultiplos(salvo);
    const det = multi.principal; // detector que conta na tela; os outros só são gravados para comparação
    let ultimoStatus = 0, ultimaLeitura = null, ultimoTextoStatus = null;
    let coleta = null;
    const guardarModelo = () => {
      const lista = (p.modelosMovimento || []).filter(m => m.exercicioId !== ex.id);
      const entrada = multi.modelos(ex.id, salvo);
      if (Object.keys(entrada).length > 1) lista.push(entrada);
      return lista;
    };
    const texto = (x,y,w,h,text,size,color=0xffffff) =>
      hmUI.createWidget(hmUI.widget.TEXT, {
        x:px(x), y:px(y), w:px(w), h:px(h), text,
        text_size:px(size), color, text_style:hmUI.text_style.ELLIPSIS,
        align_h:hmUI.align.CENTER_H, align_v:hmUI.align.CENTER_V,
      });
    const botao = (x,y,w,h,text,click_func,verde=false) =>
      hmUI.createWidget(hmUI.widget.BUTTON, {
        x:px(x),y:px(y),w:px(w),h:px(h),radius:px(24),text,
        text_size:px(22),normal_color:verde?LIMA:0x202020,
        press_color:verde?0x8fc700:0x353535,color:verde?0:0xffffff,click_func,
      });

    hmUI.createWidget(hmUI.widget.FILL_RECT, {
      x:0,y:0,w:DEVICE_WIDTH,h:DEVICE_HEIGHT,color:0,
    });
    const arco = {x:0,y:0,w:DEVICE_WIDTH,h:DEVICE_HEIGHT,
      line_width:px(14),start_angle:-90};
    hmUI.createWidget(hmUI.widget.ARC,{...arco,end_angle:270,color:0x1c1c1e});
    const anel = hmUI.createWidget(hmUI.widget.ARC,{...arco,end_angle:-90,color:LIMA});
    texto(105,52,270,38,ex.nome,26);
    if (ex.series <= 10) {
      const largura = ex.series * 14 + (ex.series-1)*10;
      for (let i=0;i<ex.series;i++) hmUI.createWidget(hmUI.widget.FILL_RECT,{
        x:px(240-largura/2+i*24),y:px(96),w:px(14),h:px(14),radius:px(7),
        color:i<p.serie-1?LIMA:i===p.serie-1?0xffffff:0x3a3a3c,
      });
    } else texto(130,90,220,26,`SÉRIE ${p.serie} DE ${ex.series}`,18,LIMA);
    const contador = texto(125,116,230,110,'00',96);
    aoTocar(contador,()=>{
      if(coleta && coleta.ativa()) return; // Coleta sem correções manuais no detector.
      contar(1);
    });
    const sub = texto(90,228,300,26,'',18,0xaaaaaa);
    const peso = (x,rotulo,valor,editar) => {
      const fundo = hmUI.createWidget(hmUI.widget.FILL_RECT,{
        x:px(x),y:px(262),w:px(140),h:px(100),radius:px(18),
        color:editar?0x12170a:0x101010,
      });
      const titulo=texto(x+4,264,132,24,rotulo,17,editar?LIMA:0x999999);
      const numero=texto(x+4,288,132,46,fmt(valor),fmt(valor).length>4?34:44);
      const unidade=texto(x+4,336,132,24,editar?'kg · EDITAR':'kg',16,editar?LIMA:0x999999);
      if(editar) [fundo,titulo,numero,unidade].forEach(w=>
        aoTocar(w,()=>abrir()));
      return numero;
    };
    peso(90,'ANTERIOR',anterior,false);
    const cargaTxt=peso(250,'ATUAL',carga,true);
    botao(110,374,125,54,'LISTA',()=>navegar('lista'));
    botao(245,374,125,54,'PAUSAR',()=>navegar('pausa'));
    // Corrige uma contagem a mais (movimento falso, toque duplo).
    botao(40,140,78,70,'-1',()=>{
      if(bloqueado||editando||destruido||reps<1||(coleta&&coleta.bloqueia())) return;
      reps-=1; atualizar(); salvar();
    });

    const overlay=[];
    const ov=w=>{overlay.push(w);return w;};
    ov(hmUI.createWidget(hmUI.widget.FILL_RECT,{
      x:0,y:0,w:DEVICE_WIDTH,h:DEVICE_HEIGHT,color:0,
    }));
    ov(texto(110,54,260,36,'PESO ATUAL',26,LIMA));
    ov(texto(110,94,260,26,'GIRE OU TOQUE − / +',17,0xaaaaaa));
    ov(hmUI.createWidget(hmUI.widget.FILL_RECT,{
      x:px(110),y:px(206),w:px(260),h:px(64),radius:px(28),color:0x12170a,
    }));
    const slots=[0,1,2,3,4].map(()=>ov(texto(125,208,230,60,'',48)));
    ov(botao(48,213,56,52,'−',()=>mudarPeso(alvo-1)));
    ov(botao(376,213,56,52,'+',()=>mudarPeso(alvo+1)));
    ov(texto(170,340,140,24,'kg',20,LIMA));
    ov(botao(120,378,240,54,'OK',()=>fechar(),true));
    const mostrar=vis=>overlay.forEach(w=>w.setProperty(hmUI.prop.VISIBLE,vis));
    mostrar(false);
    let base=0, alvo=0, pos=0;
    const valor=i=>Math.round((base+i*2.5)*100)/100;
    const render=()=>{
      const centro=Math.round(pos);
      slots.forEach((w,k)=>{
        const i=centro+k-2, d=i-pos, v=valor(i), y=208+d*72;
        const vis=editando && y>=126 && y+60<=338 && v>=0 && v<=500;
        w.setProperty(hmUI.prop.VISIBLE,vis);
        if(vis) w.setProperty(hmUI.prop.MORE,{
          y:px(y),text:fmt(v),text_size:px(Math.round(26+22*Math.max(0,1-Math.abs(d)))),
          color:Math.abs(d)<0.15?0xffffff:0x888888,
        });
      });
    };
    const mudarPeso=novo=>{
      if(!editando || valor(novo)<0 || valor(novo)>500) return;
      alvo=novo;
      if(timerRoda!==null) clearInterval(timerRoda);
      const origem=pos, inicio=Date.now();
      timerRoda=setInterval(()=>{
        const t=Math.min(1,(Date.now()-inicio)/220);
        pos=origem+(alvo-origem)*(1-Math.pow(1-t,3)); render();
        if(t===1){clearInterval(timerRoda);timerRoda=null;}
      },40);
    };
    const abrir=()=>{
      if(bloqueado || (coleta && coleta.ativa())) return;
      editando=true; acumulado=0; base=carga; alvo=pos=0;
      mostrar(true); render(); multi.suspender(Date.now());
    };
    const fechar=()=>{
      if(!editando || bloqueado) return;
      if(timerRoda!==null){clearInterval(timerRoda);timerRoda=null;}
      carga=valor(alvo);
      cargaTxt.setProperty(hmUI.prop.MORE,{
        text:fmt(carga),text_size:px(fmt(carga).length>4?34:44),
      });
      editando=false; mostrar(false); acumulado=0;
      multi.suspender(Date.now()); salvar();
    };
    const atualizarStatus = () => {
      const estado = det.estado(Date.now());
      let msg = `META ${ex.reps} · COROA ENCERRA`;
      if (estado.fase === 'aprendendo') msg = `APRENDENDO ${estado.amostrasModelo}/3 · META ${ex.reps}`;
      else if (estado.fase === 'preparando' && reps === 0) msg = `PREPARANDO · META ${ex.reps}`;
      else if (estado.restanteMs !== null && estado.restanteMs <= 2500)
        msg = `ENCERRANDO EM ${Math.ceil(estado.restanteMs / 1000)} s`;
      if (msg !== ultimoTextoStatus) {
        ultimoTextoStatus = msg;
        sub.setProperty(hmUI.prop.TEXT, msg);
      }
    };
    const atualizar=()=>{
      contador.setProperty(hmUI.prop.MORE,{
        text:String(reps).padStart(2,'0'),text_size:px(reps>=100?72:96),
      });
      atualizarStatus();
      anel.setProperty(hmUI.prop.MORE,{end_angle:-90+360*Math.min(1,reps/ex.reps)});
    };
    const salvar=()=>{
      try { p=salvarSessao({...p,fase:'exercicio',carga,reps,modelosMovimento:guardarModelo()}); return true; }
      catch(e){bloqueado=true; aviso(e.message,()=>{
        if(salvar()) {bloqueado=false; replace({url:'page/gt/exercicio/index.page'});}
      }); return false;}
    };
    const navegar = (acao, motivo) => {
      if (bloqueado || editando || destruido) return;
      if (coleta && coleta.finalizar(() => navegar(acao, motivo))) return;
      if (acao === 'serie' && !reps) {
        ultimoTextoStatus = 'REGISTRE REPS OU USE LISTA';
        sub.setProperty(hmUI.prop.TEXT, ultimoTextoStatus);
        return;
      }
      bloqueado = true;
      const agora = Date.now();
      const atual = { ...p, carga, reps, modelosMovimento: guardarModelo() };
      const executar = () => {
        try {
          if (acao === 'serie') {
            const dados = concluirSerie(atual, ficha, motivo, agora);
            salvarCarga(ficha, ex, carga);
            ir(dados, ficha);
            vibrar('serie');
          } else {
            ir(acao === 'pausa' ? pausar(atual, agora) : atual, ficha, acao === 'home' ? 'home' : 'lista');
          }
        } catch (e) { aviso(e.message, executar); }
      };
      executar();
    };
    const contar = (quantidade) => {
      if (bloqueado || editando || destruido || quantidade < 1 || (coleta && coleta.bloqueia())) return;
      const antes = reps;
      reps += quantidade;
      atualizar();
      // Grava a sessão só a cada 5 reps (e na meta): salvar toda hora trava o sensor por ~0,3 s.
      if ((Math.floor(antes / 5) !== Math.floor(reps / 5) || (antes < ex.reps && reps >= ex.reps)) && !salvar()) return;
      if (antes < ex.reps && reps >= ex.reps) {
        if(coleta)coleta.evento('vibracao_meta');
        multi.pausaVibracao(Date.now());
        vibrar('rep');
      }
    };
    atualizar();
    if (p.carga === undefined && !salvar()) return;
    // Salva as últimas 1–4 reps mesmo que a tela apague antes do checkpoint.
    const checkpoint = () => {
      if (!bloqueado && !destruido && (p.reps !== reps || p.carga !== carga)) {
        salvar();
      }
    };
    const mudouTela = () => {
      if (bloqueado || destruido) return;
      checkpoint();
      // Não interpretar a lacuna do sensor como uma repetição ou fim de série.
      if (ultimaLeitura != null && Date.now() - ultimaLeitura > 1000) {
        multi.suspender(Date.now());
        ultimaLeitura = null;
      }
    };
    try {
      this.tela = new sensor.Screen();
      this.tela.onChange(mudouTela);
    } catch (_) {}
    onGesture({callback: gesto => {
      if (gesto !== GESTURE_LEFT && gesto !== GESTURE_RIGHT) return false;
      if (editando) fechar();
      else navegar(gesto === GESTURE_LEFT ? 'lista' : 'home');
      return true;
    }});
    try {
      const acc=new sensor.Accelerometer(); this.acc=acc;
      try {acc.setFreqMode(sensor.FREQ_MODE_NORMAL);} catch(_){}
      acc.onChange(()=>{
        if(bloqueado || editando || destruido) return;
        const agora=Date.now();
        // No máximo 25 leituras processadas por segundo; o tempo real é preservado.
        if(ultimaLeitura !== null && agora - ultimaLeitura < 40) return;
        if (ultimaLeitura != null && agora - ultimaLeitura > 1000) multi.suspender(agora);
        ultimaLeitura = agora;
        const a=acc.getCurrent();
        if(!a || ![a.x,a.y,a.z].every(Number.isFinite)) return;
        const { quantidade, parciais } = multi.alimentar(a.x, a.y, a.z, agora);
        const estado = det.estado(agora);
        if(coleta)coleta.amostra(a,agora,quantidade,estado,parciais);
        if (quantidade > 0) contar(quantidade);
        if (agora - ultimoStatus >= 250) {
          ultimoStatus = agora;
          atualizarStatus();
        }
        if (!bloqueado && reps > 0 && !(coleta && coleta.ativa()) && estado.fimSerie)
          navegar('serie', 'pausa');
      });
      acc.start();
    } catch(e){ sub.setProperty(hmUI.prop.TEXT,'TOQUE PARA CONTAR · COROA ENCERRA'); }
    onDigitalCrown({callback:(key,degree)=>{
      teclaCoroa=key;
      if(coleta && coleta.coroa(degree)) return;
      if(!editando || bloqueado || !Number.isFinite(degree)) return;
      acumulado-=degree;
      if(Math.abs(acumulado)>=5){mudarPeso(alvo+(acumulado>0?1:-1));acumulado=0;}
    }});
    onKey({callback:(key,event)=>{
      if(key!==teclaCoroa || event!==KEY_EVENT_CLICK) return false;
      if(coleta && coleta.clique()) return true;
      if(!bloqueado){if(editando) fechar(); else navegar('serie','coroa');}
      return true;
    }});
    coleta=criarColeta({ficha,ex,serie:p.serie,sessaoId:p.id,
      carga:()=>carga,reps:()=>reps,modelo:()=>det.exportarModelo(),
      extras:()=>({nomes:multi.nomes,cpu:multi.cpu()}),
      podeIniciar:()=>!editando&&!bloqueado,
      aoTerminar:()=>navegar('serie','coroa'),
      iniciar:()=>{ultimaLeitura=null;multi.suspender(Date.now());},
      aoGabarito:()=>{try { if(this.acc) this.acc.stop(); } catch(_){}},
    });
    this.limpar=()=>{
      checkpoint();
      destruido=true;
      try { if (this.tela) this.tela.offChange(mudouTela); } catch (_) {}
      offGesture();
      if(coleta)coleta.destruir();
      if(timerRoda!==null) clearInterval(timerRoda);
      offKey(); offDigitalCrown();
    };
  },
  onDestroy(){
    if(this.limpar) this.limpar();
    try {if(this.acc){this.acc.offChange();this.acc.stop();}} catch(_){}
  },
});