// A ordem da ficha é fixa. A ordem executada é a do histórico de séries.
// Só há rascunho para exercícios adiados; nunca há duas séries em andamento no sensor.
export function progresso(p, ficha) {
  const porId = Object.create(null);
  for (const s of p.seriesRealizadas || []) {
    porId[s.exercicioId] = (porId[s.exercicioId] || 0) + 1;
  }
  return ficha.exercicios.map(e => porId[e.id] || 0);
}

export function pausar(p, agora) {
  if (p.pausadaEm != null) return p;
  return { ...p, pausadaEm: agora };
}

export function retomar(p, agora) {
  if (p.pausadaEm == null) return p;
  const ms = Math.max(0, agora - p.pausadaEm);
  const s = { ...p, pausaMs: (p.pausaMs || 0) + ms };
  delete s.pausadaEm;
  // Um descanso já vencido continua vencido. Os adiados também congelam.
  if (s.fimAbs) s.fimAbs += ms;
  if (s.adiados) s.adiados = s.adiados.map(a =>
    a.fimAbs ? { ...a, fimAbs: a.fimAbs + ms } : a);
  return s;
}

export function semDescanso(p) {
  const s = { ...p, fase: 'exercicio' };
  delete s.fimAbs;
  delete s.descanso;
  return s;
}

function selecionar(p, ficha, indice, feitas, agora, guardar) {
  const ex = ficha.exercicios[indice];
  if (!ex || feitas[indice] >= ex.series) throw new Error('Exercício já concluído');
  const lista = p.adiados || [];
  const salvo = lista.find(a => a.ex === indice);
  const adiados = lista.filter(a => a.ex !== indice && a.ex !== p.ex);
  if (guardar && indice !== p.ex) {
    adiados.push({ ex: p.ex, carga: p.carga, reps: p.reps || 0,
      fimAbs: p.fimAbs, descanso: p.descanso });
  }
  const s = semDescanso({ ...p, adiados, ex: indice, serie: feitas[indice] + 1,
    reps: salvo ? salvo.reps : 0 });
  delete s.carga;
  if (salvo && salvo.carga != null) s.carga = salvo.carga;
  if (salvo && salvo.fimAbs > agora) {
    s.fase = 'descanso';
    s.descanso = salvo.descanso;
    s.fimAbs = salvo.fimAbs;
  }
  return s;
}

export function escolher(p, ficha, indice, agora) {
  if (p.pausadaEm != null) throw new Error('Retome o treino primeiro');
  if (p.ex === indice) return p.fase === 'descanso' && p.fimAbs <= agora ? semDescanso(p) : p;
  return selecionar(p, ficha, indice, progresso(p, ficha), agora, true);
}

export function concluirSerie(p, ficha, motivo, agora) {
  const ex = ficha.exercicios[p.ex];
  if (p.fase !== 'exercicio' || p.pausadaEm != null || !Number.isInteger(p.reps) ||
      p.reps < 1 || !Number.isFinite(p.carga)) throw new Error('Série inválida');
  const feitas = progresso(p, ficha);
  const numero = ++feitas[p.ex];
  if (numero !== p.serie || numero > ex.series) throw new Error('Confira a série em andamento');
  const serie = { exercicioId: ex.id, exercicioNome: ex.nome, serie: numero,
    meta: ex.reps, repeticoes: p.reps, carga: p.carga, fim: agora, motivo };
  const historico = [...(p.seriesRealizadas || []), serie];
  const s = { ...p, reps: 0, seriesRealizadas: historico, feitas: historico.length,
    exs: ficha.exercicios.filter((e, i) => feitas[i] === e.series).length };
  if (numero < ex.series) {
    return { ...s, fase: 'descanso', serie: numero + 1, descanso: ex.descanso,
      fimAbs: agora + ex.descanso * 1000 };
  }
  // Volta ao primeiro pendente se a próxima posição passou do fim da ficha.
  for (let d = 1; d < feitas.length; d++) {
    const i = (p.ex + d) % feitas.length;
    if (feitas[i] < ficha.exercicios[i].series) {
      return selecionar(s, ficha, i, feitas, agora, false);
    }
  }
  return finalizar(s, agora);
}

export function finalizar(p, agora) {
  if (!p.seriesRealizadas || !p.seriesRealizadas.length) {
    throw new Error('Nenhuma série concluída');
  }
  return { ...retomar(p, agora), fase: 'finalizacao', fim: agora };
}
