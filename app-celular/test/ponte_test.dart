// Ponte Zepp v2 (SEGURANCA.md §3.6): pareamento com janela e código, HMAC em pedido e resposta,
// anti-reenvio, relógio fora de sincronia, segundo /parear anula, janela fechada recusa.
import 'dart:convert';
import 'dart:io';

import 'package:ficha_treino/credenciais.dart';
import 'package:ficha_treino/ponte.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  late Ponte ponte;
  late DateTime agora;
  late List<String> executados;

  setUp(() async {
    Credenciais.armazem = ArmazemMemoria();
    agora = DateTime(2026, 12, 17, 10);
    executados = [];
    ponte = Ponte.paraTeste(
      agora: () => agora,
      executor: (m, p) async {
        executados.add(m);
        if (m == 'resultado.salvar') return {'versao': 1, 'persistido': true, 'resultadoId': (p['resultado'] as Map)['id']};
        return {'versao': 1, 'pacote': {'revisao': 1, 'fichas': []}};
      },
    );
    await ponte.iniciar();
  });
  tearDown(() => ponte.parar());

  Future<(int, Map)> post(String caminho, Object corpo) async {
    final c = HttpClient();
    try {
      final r = await c.postUrl(Uri.parse('http://127.0.0.1:${ponte.portaReal}$caminho'));
      r.headers.contentType = ContentType.json;
      r.write(jsonEncode(corpo));
      final resp = await r.close();
      final texto = await utf8.decodeStream(resp);
      return (resp.statusCode, jsonDecode(texto) as Map);
    } finally {
      c.close(force: true);
    }
  }

  var seq = 0;
  Map rpc(String token, String metodo, Map params, {int? ts, String? id}) {
    final requestId = id ?? 'req_${seq++}';
    final t = ts ?? agora.millisecondsSinceEpoch;
    final pj = jsonEncode(params);
    return {'versao': 2, 'requestId': requestId, 'ts': t, 'method': metodo, 'paramsJson': pj, 'mac': macPedido(token, requestId, t, metodo, pj)};
  }

  Future<String> parear() async {
    ponte.abrirPareamento();
    final (st, r) = await post('/parear', {'versao': 2, 'requestId': 'p1'});
    expect(st, 200);
    final dados = r['dados'] as Map;
    expect(dados['codigo'], ponte.codigoPareamento);
    expect(dados['codigo'], matches(RegExp(r'^\d{6}$')));
    expect(dados['token'], matches(RegExp(r'^fpponte_[A-Za-z0-9_-]{43}$')));
    return dados['token'] as String;
  }

  test('sem pareamento: /rpc pede pareamento e não executa nada; janela fechada recusa /parear', () async {
    final (st, r) = await post('/rpc', rpc('qualquer', 'fichas.obter', {'versao': 1, 'revisao': 0}));
    expect(st, 401);
    expect((r['dados'] as Map)['erro'], 'pareamento_necessario');
    final (st2, _) = await post('/parear', {'versao': 2, 'requestId': 'x'});
    expect(st2, 403);
    expect(executados, isEmpty);
  });

  test('pareia, confirma, e o pedido assinado funciona com resposta assinada verificável', () async {
    final token = await parear();
    // antes de confirmar, o segredo ainda não vale
    final (st0, r0) = await post('/rpc', rpc(token, 'fichas.obter', {'versao': 1, 'revisao': 0}));
    expect(st0, 401);
    expect((r0['dados'] as Map)['erro'], 'aguardando_confirmacao');
    await ponte.confirmarPareamento();
    expect(await Credenciais.tokenPonte(), token);
    final (st, r) = await post('/rpc', rpc(token, 'resultado.salvar', {'versao': 1, 'resultado': {'id': 'r1'}}, id: 'abc'));
    expect(st, 200);
    expect(r['mac'], macResposta(token, 'abc', r['dadosJson'] as String));
    expect(jsonDecode(r['dadosJson'] as String)['resultadoId'], 'r1');
    expect(executados, ['resultado.salvar']);
  });

  test('MAC errado, parâmetros trocados, relógio fora de sincronia e reenvio são recusados', () async {
    final token = await parear();
    await ponte.confirmarPareamento();
    final bom = rpc(token, 'fichas.obter', {'versao': 1, 'revisao': 0}, id: 'um');
    final adulterado = Map.of(bom)..['paramsJson'] = jsonEncode({'versao': 1, 'revisao': 99});
    expect((await post('/rpc', adulterado)).$1, 401);
    final outroMetodo = Map.of(bom)..['method'] = 'resultado.salvar';
    expect((await post('/rpc', outroMetodo)).$1, 401);
    expect((await post('/rpc', rpc('fpponte_outro', 'fichas.obter', {'versao': 1, 'revisao': 0}))).$1, 401);
    final velho = rpc(token, 'fichas.obter', {'versao': 1, 'revisao': 0}, ts: agora.millisecondsSinceEpoch - 120000);
    expect((await post('/rpc', velho)).$1, 401);
    expect((await post('/rpc', bom)).$1, 200);
    expect((await post('/rpc', bom)).$1, 409, reason: 'mesmo requestId de novo');
    expect(executados, ['fichas.obter']);
  });

  test('segundo /parear na mesma janela anula: nenhum token vale', () async {
    final token = await parear();
    final (st, _) = await post('/parear', {'versao': 2, 'requestId': 'intruso'});
    expect(st, 409);
    expect(ponte.estadoPareamento, EstadoPareamento.anulado);
    await expectLater(ponte.confirmarPareamento(), throwsA(isA<ErroPonte>()));
    expect((await post('/rpc', rpc(token, 'fichas.obter', {'versao': 1, 'revisao': 0}))).$1, 401);
  });

  test('janela expira em 120 s; versão 1 antiga e token fixo antigo recusados', () async {
    ponte.abrirPareamento();
    agora = agora.add(const Duration(seconds: 121));
    expect((await post('/parear', {'versao': 2, 'requestId': 'tarde'})).$1, 403);
    final (st, r) = await post('/rpc', {'versao': 1, 'requestId': 'v1', 'method': 'fichas.obter', 'params': {'versao': 1, 'revisao': 0}});
    expect(st, 400);
    expect((r['dados'] as Map)['erro'], contains('Atualize'));
  });

  test('20 falhas por minuto pausam a ponte', () async {
    for (var i = 0; i < 20; i++) {
      await post('/rpc', rpc('errado', 'fichas.obter', {'versao': 1, 'revisao': 0}));
    }
    expect((await post('/parear', {'versao': 2, 'requestId': 'p'})).$1, 429);
    agora = agora.add(const Duration(seconds: 61));
    expect((await post('/parear', {'versao': 2, 'requestId': 'p'})).$1, 403);
  });

  test('igualConstante e HMAC compatíveis com o vetor do app-side', () {
    expect(igualConstante('abc', 'abc'), isTrue);
    expect(igualConstante('abc', 'abd'), isFalse);
    expect(igualConstante('abc', 'abcd'), isFalse);
    // Mesmo vetor usado em app-relogio/test/ponte_hmac.test.mjs
    expect(macPedido('fpponte_k', 'r1', 1000, 'fichas.obter', '{"versao":1,"revisao":0}'),
        hmacHex('fpponte_k', 'req\nr1\n1000\nfichas.obter\n${sha256Hex('{"versao":1,"revisao":0}')}'));
    expect(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(macPedido('fpponte_k', 'r1', 1000, 'fichas.obter', '{"versao":1,"revisao":0}'), _vetorJs);
    expect(macResposta('fpponte_k', 'r1', '{"ok":"ção"}'), _vetorRespJs);
  });
}

// Vetores calculados com node:crypto (HMAC-SHA256) e repetidos no teste do app-side.
const _vetorJs = 'd62ba46bad1b7de212052268a858961d7b348b015e49716d3c2062e78d42a069';
const _vetorRespJs = '74dae797d069494d75bf12826dc1b3a51cdce87f608e83899a946935f19c08a2';
