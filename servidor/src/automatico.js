// Avaliação semanal automática de hipertrofia.
//
// O app envia um resumo (um único pedido "semanal", todas as fichas juntas)
// sempre que abre ou recebe treino do relógio. Uma vez por semana, com o app
// fechado, o servidor roda o Hermes sobre o ÚLTIMO resumo recebido, guarda o
// relatório numa caixa de entrada e avisa por Telegram. O app busca a caixa
// quando abre. A IA só sugere: a ficha só muda quando o usuário aceita.
//
// Garantia central: UM relatório por usuário e semana. A "vaga" da semana é
// reservada e gravada em disco ANTES de chamar o modelo; repetir o
// agendamento (timer, cron, EventBridge, reinício, dois processos de
// agendamento chamando juntos) nunca gera segunda chamada.
import { createHash } from 'node:crypto';
import { criarArmazem } from './armazem.js';
import { validarPedido, Invalido } from './validar.js';
import { ErroProvedor } from './hermes.js';
import { verificarOrcamento } from './uso.js';
import { chaveSemana, proximaOcorrencia, instanteDaSemana, deslocamentoMs } from './fuso.js';

const DIA_MS = 86_400_000;
const MIN_MS = 60_000;
const MAX_TENTATIVAS = 3;
const ESPERA_ENTRE_TENTATIVAS_MS = 30 * MIN_MS;
const PROCESSANDO_EXPIRA_MS = 10 * MIN_MS; // processo que caiu no meio
const ESPERA_DADOS_MS = 24 * 3600_000; // espera, no máximo, este tempo pelos treinos que o app declarou e ainda não chegaram
// Texto de aviso SEMPRE genérico (S-12): nada de resumo, exercício, carga ou número.
export const TEXTO_AVALIACAO_PRONTA = 'Sua avaliação semanal está pronta no app.';
export const TEXTO_SINCRONIZAR = 'Abra o app para sincronizar seus treinos. A avaliação semanal espera por eles.';
export const TEXTO_FALHA = 'Não consegui gerar a avaliação semanal desta vez. Abra o app para ver o estado.';

export function criarAutomatico({ config, hermes, uso, log, notificar, historico, agora = Date.now }) {
  // relatorios[u]  = { "AAAA-MM-DD": { id, estado, tentativas, ... } }
  const base = criarArmazem(config.arquivoSnapshots || null, { relatorios: {} });
  const caixa = criarArmazem(config.arquivoCaixa || null, { itens: {} });
  const relatorios = () => base.dados.relatorios;

  // Agenda: domingo 18h no fuso IANA configurado (padrão do servidor, ajustável por usuário em /automatico/config).
  const padrao = () => ({ diaSemana: config.agendaDia, hora: config.agendaHora, fuso: config.fusoIana ?? null });
  const agendaDe = (usuario) => (usuario ? historico.configEfetiva(usuario, padrao()) : padrao());
  const fusoDe = (usuario) => ({ fusoIana: agendaDe(usuario).fuso ?? null, fusoHoras: config.fusoHoras });

  /** Data (no fuso) da última ocorrência do horário agendado = chave da semana. */
  function chaveAgenda(t = agora(), usuario = null) {
    const c = agendaDe(usuario);
    return chaveSemana(t, c, fusoDe(usuario));
  }

  function proxima(usuario = null) {
    return new Date(proximaOcorrencia(agora(), agendaDe(usuario), fusoDe(usuario))).toISOString();
  }

  const idRelatorio = (usuario, semana) =>
    `rel_${semana.replaceAll('-', '')}_${createHash('sha256').update(usuario).digest('hex').slice(0, 8)}`;

  /** Recebe o histórico incremental do app (upsert por ID: reenviar não duplica). */
  function receberHistorico(usuario, corpo) {
    const primeiro = !historico.temHistorico(usuario);
    const r = historico.receber(usuario, corpo, agora());
    if (r.consentimentosRevogados?.some(k => k !== 'avaliacaoSemanal')) limparCaixa(usuario);
    if (primeiro) {
      // Primeiro envio: nada de análise surpresa agora; vale a partir da próxima agenda.
      const semana = chaveAgenda(agora(), usuario);
      (relatorios()[usuario] ??= {})[semana] ??= {
        id: idRelatorio(usuario, semana), estado: 'pulado', tentativas: 0, motivo: 'primeiro_envio',
      };
      base.salvar();
    }
    return { recebido: true, ...r, proximaAnalise: proxima(usuario), enviadoEm: historico.enviadoEm(usuario) };
  }

  /**
   * Gera (no máximo uma vez) o relatório da semana. Seguro para chamar
   * quantas vezes quiser: devolve { estado, chamouModelo }.
   */
  /** Instante (ms) do horário agendado da semana `semana` (data local do domingo, no fuso configurado). */
  const instanteAgendado = (semana, usuario = null) => instanteDaSemana(semana, agendaDe(usuario).hora, fusoDe(usuario));

  async function agendar(usuario, { semana = chaveAgenda(agora(), usuario), refazer = false, manual = false } = {}) {
    const mapa = (relatorios()[usuario] ??= {});
    const slot = mapa[semana];
    const t = agora();

    if (slot && !(refazer && config.permitirRefazer)) {
      if (['pronto', 'sem_dados', 'pulado'].includes(slot.estado)) {
        return { estado: slot.estado, chamouModelo: false, repetido: true };
      }
      if (slot.estado === 'processando' && t - slot.iniciadoEm < PROCESSANDO_EXPIRA_MS) {
        return { estado: 'processando', chamouModelo: false, repetido: true };
      }
      if (slot.tentativas >= MAX_TENTATIVAS) {
        return { estado: 'falhou', chamouModelo: false, repetido: true };
      }
      if (slot.estado === 'falhou' && t < (slot.proximaTentativaEm ?? 0)) {
        return { estado: 'falhou', chamouModelo: false, repetido: true, aguardando: true };
      }
    }

    const enviadoEm = historico.enviadoEm(usuario);
    if (enviadoEm == null) return { estado: 'sem_snapshot', chamouModelo: false };

    // Revisão desligada no celular: a vaga desta semana fica "pulada" (não roda depois,
    // nem se o PC ligar atrasado). Só o botão manual de teste ignora isso.
    if (!manual && !historico.revisaoAtiva(usuario)) {
      mapa[semana] = { id: idRelatorio(usuario, semana), estado: 'pulado', tentativas: 0, motivo: 'revisao_desligada' };
      base.salvar();
      return { estado: 'pulado', chamouModelo: false, motivo: 'revisao_desligada' };
    }

    if (!historico.consentimentos(usuario).historico) {
      mapa[semana] = { id: idRelatorio(usuario, semana), estado: 'pulado', tentativas: 0, motivo: 'sem_consentimento_historico' };
      base.salvar();
      return { estado: 'pulado', chamouModelo: false, motivo: 'sem_consentimento_historico' };
    }

    // Dados do app atrás do que ele declarou ter: espera (até 24 h) pelos treinos que mudariam os números.
    const instAg = instanteAgendado(semana, usuario);
    const def = historico.defasagem(usuario, instAg);
    if (!manual && def.atrasado && def.naJanela && t < instAg + ESPERA_DADOS_MS) {
      const primeira = slot?.estado !== 'aguardando_dados';
      mapa[semana] = { id: idRelatorio(usuario, semana), estado: 'aguardando_dados', tentativas: slot?.tentativas ?? 0, motivo: 'dados_desatualizados', aguardandoDesde: slot?.aguardandoDesde ?? t };
      base.salvar();
      if (primeira) await notificar(usuario, TEXTO_SINCRONIZAR);
      return { estado: 'aguardando_dados', chamouModelo: false, motivo: 'dados_desatualizados', sessoesFaltando: def.sessoesFaltando };
    }

    if (t - enviadoEm > config.snapshotMaxIdadeDias * DIA_MS) {
      mapa[semana] = { id: idRelatorio(usuario, semana), estado: 'sem_dados', tentativas: 0, motivo: 'snapshot_velho' };
      base.salvar();
      await notificar(usuario, TEXTO_SINCRONIZAR);
      return { estado: 'sem_dados', chamouModelo: false };
    }

    // Os números saem do histórico no momento do agendamento: um treino
    // sincronizado com atraso entra pela data dele, não pela data do envio.
    const id = idRelatorio(usuario, semana);
    let pedido; let ate;
    try {
      // PERÍODO CERTO: o relatório da semana enxerga só o que existia no horário agendado.
      // Se o PC ligou atrasado, treinos feitos depois (segunda, terça...) ficam para a semana seguinte.
      ate = Math.min(t, instAg);
      pedido = historico.montarPedido(usuario, { avaliacaoId: id, agora: ate, fusoHoras: deslocamentoMs(ate, fusoDe(usuario)) / 3600_000 });
      try { historico.memoria.garantirResumos(usuario, { ate, fusoHoras: deslocamentoMs(ate, fusoDe(usuario)) / 3600_000 }); } catch { /* resumo é cache: não impede a avaliação */ }
      validarPedido(pedido); // mesma barreira de privacidade e tamanho do /avaliar
    } catch (e) {
      mapa[semana] = { id, estado: 'falhou', tentativas: MAX_TENTATIVAS, motivo: 'pedido_invalido' };
      base.salvar();
      log('automatico', { usuario, avaliacao: id, tipo: 'semanal', status: 500, codigo: 'pedido_invalido' });
      return { estado: 'falhou', chamouModelo: false, motivo: 'pedido_invalido' };
    }
    if (pedido.periodo.sessoesNaJanela === 0) {
      mapa[semana] = { id, estado: 'sem_dados', tentativas: 0, motivo: 'sem_treino_recente' };
      base.salvar();
      return { estado: 'sem_dados', chamouModelo: false, motivo: 'sem_treino_recente' };
    }

    if (verificarOrcamento(uso, config, usuario)) {
      mapa[semana] = { id: idRelatorio(usuario, semana), estado: 'falhou', tentativas: MAX_TENTATIVAS, motivo: 'limite_de_tokens' };
      base.salvar();
      await notificar(usuario, TEXTO_FALHA);
      return { estado: 'falhou', chamouModelo: false, motivo: 'limite_de_tokens' };
    }

    // ---- reserva da vaga: síncrona (sem await) e gravada antes do modelo ----
    mapa[semana] = {
      id, estado: 'processando', iniciadoEm: t,
      tentativas: (slot?.tentativas ?? 0) + 1,
    };
    base.salvar();

    const geracao = historico.geracaoPrivacidade(usuario);
    const t0 = agora();
    try {
      const { resposta, tentativas, uso: gasto, consultas } = await hermes(pedido, {
        restanteMs: config.modo === 'agente' ? config.agente.timeoutMs : config.prazoTotalMs,
        usuario, ate,
      });
      if (gasto) uso.registrar(usuario, gasto.entrada, gasto.saida);
      if (relatorios()[usuario] !== mapa || historico.geracaoPrivacidade(usuario) !== geracao ||
          (!manual && !historico.revisaoAtiva(usuario))) {
        if (relatorios()[usuario] === mapa) {
          mapa[semana] = { id, estado: 'pulado', motivo: 'privacidade', tentativas: mapa[semana].tentativas };
          base.salvar();
        }
        return { estado: 'pulado', chamouModelo: true };
      }
      // O que o agente consultou fica junto do pedido: é a evidência verificável (o app confere de novo).
      if (consultas?.length) pedido = { ...pedido, consultas };
      const item = {
        id, semana, criadoEm: agora(), tipo: 'semanal',
        dadosAte: pedido.ultimoTreino ?? 'desconhecido',
        ultimoTreinoSincronizado: pedido.ultimoTreino ?? 'desconhecido',
        defasagem: { atrasado: def.atrasado, sessoesFaltando: def.sessoesFaltando, declaradoSessoes: def.declarado?.sessoes ?? null },
        aviso: def.atrasado ? 'dados_desatualizados' : null,
        simulada: resposta.simulada === true,
        enviadoEm,
        pedido, resposta, lido: false,
      };
      caixa.dados.itens[usuario] = [...(caixa.dados.itens[usuario] ?? []).filter((x) => x.id !== id), item]
        .filter((x) => x.criadoEm >= agora() - 60 * DIA_MS);
      caixa.salvar();
      historico.arquivarRelatorio(usuario, { semana, id, criadoEm: item.criadoEm, dadosAte: item.dadosAte, pedido, resposta });
      mapa[semana] = { ...mapa[semana], estado: 'pronto', concluidoEm: agora() };
      base.salvar();
      log('automatico', {
        usuario, avaliacao: id, tipo: 'semanal', status: 200, ms: agora() - t0,
        tentativasModelo: tentativas, tokensEntrada: gasto?.entrada ?? 0, tokensSaida: gasto?.saida ?? 0,
      });
      await notificar(usuario, TEXTO_AVALIACAO_PRONTA);
      return { estado: 'pronto', chamouModelo: true, id };
    } catch (e) {
      if (e instanceof ErroProvedor && e.uso) uso.registrar(usuario, e.uso.entrada, e.uso.saida);
      const codigo = e instanceof ErroProvedor ? e.codigo : e instanceof Invalido ? 'resposta_invalida' : 'erro_interno';
      const final = mapa[semana].tentativas >= MAX_TENTATIVAS;
      mapa[semana] = {
        ...mapa[semana], estado: 'falhou', motivo: codigo,
        proximaTentativaEm: agora() + ESPERA_ENTRE_TENTATIVAS_MS,
      };
      base.salvar();
      log('automatico', { usuario, avaliacao: id, tipo: 'semanal', status: 502, ms: agora() - t0, codigo });
      if (final) await notificar(usuario, TEXTO_FALHA);
      return { estado: 'falhou', chamouModelo: true, codigo };
    }
  }

  let rodando = false;
  /** Chamado a cada minuto: tenta a semana atual de todos (idempotente). */
  async function verificar() {
    expirar();
    if (!config.agendaAtiva || rodando) return;
    rodando = true;
    try {
      for (const usuario of historico.usuarios()) {
        await agendar(usuario, { semana: chaveAgenda(agora(), usuario) });
      }
    } finally {
      rodando = false;
    }
  }

  function limparCaixa(usuario) {
    delete caixa.dados.itens[usuario];
    caixa.salvar();
  }

  function expirar() {
    let mudou = false;
    for (const [u, itens] of Object.entries(caixa.dados.itens)) {
      const atuais = itens.filter(x => x.criadoEm >= agora() - 60 * DIA_MS);
      if (atuais.length !== itens.length) { caixa.dados.itens[u] = atuais; mudou = true; }
    }
    if (mudou) caixa.salvar();
  }

  function listarCaixa(usuario) {
    expirar();
    return (caixa.dados.itens[usuario] ?? []).filter((x) => !x.lido).slice(-5);
  }

  function marcarLidos(usuario, ids) {
    const conjunto = new Set(ids);
    for (const it of caixa.dados.itens[usuario] ?? []) if (conjunto.has(it.id)) it.lido = true;
    caixa.salvar();
  }

  function apagarUsuario(usuario) {
    delete caixa.dados.itens[usuario];
    delete relatorios()[usuario];
    caixa.salvar(); base.salvar();
  }

  function estado(usuario) {
    const semana = chaveAgenda(agora(), usuario);
    return {
      semana,
      relatorio: relatorios()[usuario]?.[semana] ?? null,
      ultimoEnvio: historico.enviadoEm(usuario),
      proximaAnalise: proxima(usuario),
    };
  }

  const timer = setInterval(() => { verificar().catch(() => log('erro', { codigo: 'agendador' })); }, MIN_MS);
  timer.unref();

  return {
    limparCaixa, receberHistorico, agendar, verificar, listarCaixa, marcarLidos, estado, apagarUsuario, agendaDe,
    chaveAgenda, proxima, parar: () => clearInterval(timer),
    usuariosComSnapshot: () => historico.usuarios(),
  };
}
