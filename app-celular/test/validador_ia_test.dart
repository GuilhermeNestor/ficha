import 'dart:convert';
import 'dart:io';

import 'package:ficha_treino/ia_nucleo.dart';
import 'package:flutter_test/flutter_test.dart';

// Mesmas fixtures do servidor (servidor/test/fixtures): o validador do app e o validar.js precisam concordar.
Map<String, dynamic> _ler(String nome) =>
    (jsonDecode(File('test/fixtures/$nome').readAsStringSync()) as Map).cast<String, dynamic>();

void main() {
  late Map<String, dynamic> pedido;
  late Map<String, dynamic> resposta;
  setUp(() {
    pedido = _ler('semanal_pedido.json');
    resposta = _ler('semanal_resposta_demo.json');
  });

  Map<String, dynamic> copia(Map<String, dynamic> m) => (jsonDecode(jsonEncode(m)) as Map).cast<String, dynamic>();

  test('resposta válida (a mesma que o servidor aceita) passa', () {
    final v = ValidacaoIA.validarResposta(resposta, pedido);
    expect(v['avaliacaoId'], pedido['avaliacaoId']);
    expect((v['sugestoes'] as List).length, 2);
  });

  test('qualquer chave de "aplicado" no topo é recusada', () {
    for (final k in ['aplicar', 'aplicado', 'aplicada', 'autoAplicar', 'aplicarAgora', 'aplicadoAutomaticamente']) {
      final r = copia(resposta)..[k] = true;
      expect(() => ValidacaoIA.validarResposta(r, pedido), throwsA(isA<RespostaInvalida>()), reason: k);
    }
  });

  test('chave de "aplicado" dentro de uma sugestão é recusada', () {
    final r = copia(resposta);
    ((r['sugestoes'] as List).first as Map)['aplicado'] = true;
    expect(() => ValidacaoIA.validarResposta(r, pedido), throwsA(isA<RespostaInvalida>()));
  });

  test('revisão da divisão devida exige a ação revisar_divisao', () {
    final r = copia(resposta);
    (r['sugestoes'] as List).removeWhere((s) => (s as Map)['acao'] == 'revisar_divisao');
    expect(() => ValidacaoIA.validarResposta(r, pedido), throwsA(isA<RespostaInvalida>()));
  });

  test('sem revisão devida, revisar_divisao não vale', () {
    final p = _ler('semanal_pedido_sem_revisao.json');
    final r = copia(resposta)..['avaliacaoId'] = p['avaliacaoId'];
    expect(() => ValidacaoIA.validarResposta(r, p), throwsA(isA<RespostaInvalida>()));
  });

  test('no máximo 3 ações no semanal; avaliação e tipo errados são recusados', () {
    final r = copia(resposta);
    final s = (r['sugestoes'] as List);
    for (var i = 0; i < 3; i++) {
      s.add({...(s.first as Map).cast<String, dynamic>(), 'id': 'extra$i'});
    }
    expect(() => ValidacaoIA.validarResposta(r, pedido), throwsA(isA<RespostaInvalida>()));
    expect(() => ValidacaoIA.validarResposta(copia(resposta)..['avaliacaoId'] = 'outra', pedido), throwsA(isA<RespostaInvalida>()));
    expect(() => ValidacaoIA.validarResposta(copia(resposta)..['tipo'] = 'tecnica', pedido), throwsA(isA<RespostaInvalida>()));
    expect(() => ValidacaoIA.validarResposta('texto', pedido), throwsA(isA<RespostaInvalida>()));
  });

  test('sugestão sem evidência real (sessão inexistente) é recusada', () {
    final r = copia(resposta);
    final ev = (((r['sugestoes'] as List).first as Map)['evidencia'] as List).first as Map;
    ev['sessaoId'] = 'sessao_inventada';
    expect(() => ValidacaoIA.validarResposta(r, pedido), throwsA(isA<RespostaInvalida>()));
  });
}
