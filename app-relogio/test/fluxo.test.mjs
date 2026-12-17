import test from 'node:test';
import assert from 'node:assert/strict';
import { memoria } from './zos-storage.mjs';
import { estado as z, event, GESTURE_LEFT, GESTURE_RIGHT, KEY_HOME, KEY_EVENT_CLICK } from './zepp.mjs';
import { carregarSessao as sessao } from '../page/gt/sessao.js';
import { receberFichas } from '../page/gt/ficha.js';
import { confirmarResultado, ultimoResultado, podeIniciarTreino } from '../page/gt/resultados.js';

const paginas = {};
for (const nome of ['home','exercicio','descanso','lista','resumo','sincronizacao']) {
  globalThis.Page = p => { paginas[nome] = p; };
  await import('../page/gt/' + nome + '/index.page.js');
}
globalThis.AppService = def => { z.servico = def; };
await import('../app-service/fim-descanso.js');

let pagina, agora;
const destruir = () => {
  pagina?.onDestroy?.();
  pagina = null;
  z.widgets = [];
};
function abrir(nome) {
  destruir();
  z.destino = null;
  pagina = { ...paginas[nome] };
  pagina.onInit?.('{}');
  pagina.build();
}
function seguir(nome) {
  assert.equal(z.destino, nome);
  abrir(nome);
}
function tocar(texto, arrastar = false) {
  const w = z.widgets.find(x => x.visible && x.text === texto);
  assert.ok(w, 'Não encontrado: ' + texto + ' em ' + z.widgets.map(x => x.text).join(','));
  if (w.click_func) return w.click_func();
  w.eventos[event.CLICK_DOWN]({ x: 200, y: 180 });
  if (arrastar) w.eventos[event.MOVE]({ x: 100, y: 180 });
  w.eventos[event.CLICK_UP]({ x: arrastar ? 100 : 200, y: 180 });
}
function concluir(n = 1) {
  for (let i = 0; i < n; i++) tocar(String(i).padStart(2, '0'));
  agora += 5000;
  z.coroa(KEY_HOME, KEY_EVENT_CLICK);
}
function iniciar(t, nomes = ['VOADOR','SUPINO','CORDA']) {
  memoria.clear();
  agora = 1800000000000;
  t.mock.method(Date,'now', () => agora);
  z.semAlarme = false;
  z.alarmes.clear();
  t.after(destruir);
  receberFichas({ versao:1, revisao:1, fichas:[{ id:'a', nome:'PEITO',
    exercicios:nomes.map((nome, i) => ({ id:'e'+i, nome, carga:10+i, series:i===1?2:1, reps:10, descanso:60 })) }] });
  abrir('home');
  tocar('INICIAR');
  seguir('exercicio');
}
test('adiar supino com reps e carga, voltar após corda, pausar e acordar sem duplicar', t => {
  iniciar(t);
  const id = sessao().id;
  concluir(2);
  seguir('exercicio');
  tocar('ATUAL'); z.girar(KEY_HOME,-6); tocar('OK');
  tocar('00'); tocar('01'); tocar('02',true);
  z.gesto(GESTURE_LEFT);
  seguir('lista');
  assert.equal(z.amostra, null);
  tocar('VOADOR');
  assert.equal(z.destino,null);
  tocar('CORDA');
  seguir('exercicio');
  assert.equal(sessao().reps,0);
  concluir();
  seguir('exercicio');
  assert.deepEqual([sessao().ex,sessao().reps,sessao().carga], [1,2,13.5]);
  z.coroa(KEY_HOME, KEY_EVENT_CLICK);
  seguir('descanso');
  assert.equal(z.alarmes.size,1);
  agora += 15000;
  tocar('PAUSAR');
  seguir('lista');
  assert.equal(z.alarmes.size,0);
  agora += 125000;
  abrir('lista');
  tocar('RETOMAR');
  seguir('descanso');
  assert.equal(sessao().fimAbs-agora,45000);
  const aviso = z.alarmes.get(sessao().alarmeId);
  assert.equal(aviso.time * 1000, sessao().fimAbs);
  assert.equal(aviso.url,'app-service/fim-descanso');
  destruir();
  agora += 45000;
  const antes = z.vibracoes;
  z.servico.onInit();
  agora += 30000;
  abrir('descanso');
  seguir('exercicio');
  assert.equal(z.vibracoes,antes+1);
  assert.equal(sessao().serie,2);
  concluir(3);
  seguir('resumo');
  const r = ultimoResultado();
  assert.equal(r.id,id);
  assert.equal(r.pausaMs,125000);
  assert.equal(r.duracaoMs - r.pausaMs,105000);
  assert.deepEqual(r.seriesRealizadas.map(s=>[s.exercicioId,s.serie,s.repeticoes]),
    [['e0',1,2],['e2',1,1],['e1',1,2],['e1',2,3]]);
  assert.equal(r.cargas[1].ultimaCarga,13.5);
  assert.equal(r.exerciciosConcluidos,3);
  assert.equal(sessao(),null);
  assert.equal(z.reabrir,false);
  const ack = {versao:1, resultadoId:id, persistido:true, seriesPersistidas:4};
  assert.throws(()=>confirmarResultado({...ack,seriesPersistidas:3}));
  assert.equal(podeIniciarTreino(),false);
  confirmarResultado(ack);
  assert.equal(podeIniciarTreino(),true);
});

test('tela apaga antes da quinta rep; coroa a zero não pula; descarte exige confirmação', t => {
  iniciar(t);
  concluir(0);
  assert.equal(z.destino,null);
  tocar('00'); tocar('01'); tocar('02');
  z.tela(2);
  assert.equal(sessao().reps,3);
  assert.equal(z.reabrir,true);
  destruir();
  agora += 60000;
  abrir('exercicio');
  tocar('03');
  tocar('PAUSAR');
  seguir('lista');
  assert.equal(sessao().reps,4);
  assert.equal(z.amostra,null);
  tocar('ENCERRAR');
  z.dialogo({type:0});
  assert.ok(sessao());
  tocar('ENCERRAR');
  z.dialogo({type:1});
  seguir('home');
  assert.equal(sessao(),null);
  assert.equal(ultimoResultado(),null);
});

test('pausa, troca durante descanso, aviso cancelado e encerramento parcial', t => {
  iniciar(t);
  tocar('LISTA'); seguir('lista'); tocar('SUPINO'); seguir('exercicio');
  concluir(2);
  seguir('descanso');
  z.girar(1,-5);
  assert.equal(z.alarmes.size,1);
  agora += 15000;
  z.gesto(GESTURE_LEFT); seguir('lista'); tocar('CORDA'); seguir('exercicio');
  assert.equal(z.alarmes.size,0);
  tocar('PAUSAR'); seguir('lista'); agora += 90000; tocar('RETOMAR'); seguir('exercicio');
  agora += 5000;
  tocar('LISTA'); seguir('lista'); tocar('SUPINO'); seguir('descanso');
  assert.equal(sessao().fimAbs-agora,45000);
  assert.equal(z.alarmes.size,1);
  tocar('LISTA'); seguir('lista');
  tocar('ENCERRAR'); z.dialogo({type:1}); seguir('resumo');
  assert.equal(z.alarmes.size,0);
  assert.equal(ultimoResultado().seriesConcluidas,1);
  assert.equal(ultimoResultado().exerciciosConcluidos,0);
  assert.deepEqual(ultimoResultado().cargas.map(x=>x.exercicioId),['e1']);
  assert.ok(z.widgets.some(x=>x.text==='0/3'));
});

test('descanso vencido sem alarme: recupera na hora de voltar e vibra uma vez', t => {
  iniciar(t);
  z.semAlarme = true;
  tocar('LISTA'); seguir('lista'); tocar('SUPINO'); seguir('exercicio');
  concluir();
  seguir('descanso');
  assert.equal(z.alarmes.size,0);
  const antes = z.vibracoes;
  agora += 61000;
  abrir('descanso'); seguir('exercicio');
  assert.equal(z.vibracoes,antes+1);
  assert.equal(sessao().serie,2);
  assert.equal(sessao().reps,0);
});

test('40 exercícios: coroa alcança o último, voltar e retomar não altera a ordem da ficha', t => {
  iniciar(t,Array.from({length:40},(_,i)=>'Ex '+i));
  tocar('LISTA'); seguir('lista');
  for(let i=0;i<45;i++) z.girar(1,-5);
  tocar('Ex 39'); seguir('exercicio');
  assert.equal(sessao().ex,39);
  z.gesto(GESTURE_RIGHT); seguir('home');
  tocar('CONTINUAR'); seguir('exercicio');
  concluir();
  seguir('exercicio');
  assert.equal(sessao().ex,0);
  assert.equal(sessao().exs,1);
});

test('sem confirmação, a sincronização reenvia exatamente o mesmo treino com pausa', async t => {
  iniciar(t, ['REMADA']);
  tocar('PAUSAR'); seguir('lista');
  agora += 30000;
  tocar('RETOMAR'); seguir('exercicio');
  concluir(4); seguir('resumo');
  abrir('sincronizacao');
  const envios = [];
  pagina.request = async req => {
    if (req.method === 'fichas.obter') return {versao:1, semAlteracoes:true};
    const r = req.params.resultado;
    envios.push(r);
    if (envios.length === 1) throw new Error('ACK perdido');
    return {versao:1, persistido:true, resultadoId:r.id, seriesPersistidas:1};
  };
  await pagina.sincronizar();
  assert.equal(podeIniciarTreino(),false);
  await pagina.sincronizar();
  assert.equal(envios.length,2);
  assert.deepEqual(envios[0],envios[1]);
  assert.equal(envios[0].pausaMs,30000);
  assert.equal(envios[0].duracaoMs,35000);
  assert.equal(podeIniciarTreino(),true);
});
