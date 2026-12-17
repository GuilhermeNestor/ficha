import 'dart:async';
import 'dart:math';

import 'package:ficha_treino/conectividade.dart';
import 'package:ficha_treino/sincronia.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

class _Rel {
  final List<({Duration d, void Function() f, bool ativo})> fila = [];
  final List<Duration> pedidas = [];
  final List<_T> timers = [];
  Timer agendar(Duration d, void Function() f) {
    final t = _T(d, f);
    timers.add(t);
    pedidas.add(d);
    return t;
  }

  /// Dispara o próximo timer ainda ativo.
  Future<void> avancar() async {
    final t = timers.firstWhere((x) => !x.cancelado && !x.disparado);
    t.disparado = true;
    t.f();
    await Future<void>.delayed(Duration.zero);
    await Future<void>.delayed(Duration.zero);
  }
}

class _T implements Timer {
  _T(this.d, this.f);
  final Duration d;
  final void Function() f;
  bool cancelado = false;
  bool disparado = false;
  @override
  void cancel() => cancelado = true;
  @override
  bool get isActive => !cancelado && !disparado;
  @override
  int get tick => 0;
}

StatusServidor _status() => StatusServidor(hermes: 'configurado');

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  group('Backoff', () {
    test('cresce exponencialmente, respeita o teto e o jitter fica em +-20%', () {
      final b = Backoff(base: const Duration(seconds: 5), teto: const Duration(minutes: 15), aleatorio: Random(1));
      for (var falhas = 1; falhas <= 12; falhas++) {
        final bruto = min(5000 * pow(2, falhas - 1).toDouble(), 900000.0);
        final e = b.espera(falhas).inMilliseconds;
        expect(e, greaterThanOrEqualTo((bruto * 0.8).floor()), reason: 'falhas=$falhas');
        expect(e, lessThanOrEqualTo(min((bruto * 1.2).ceil(), 900000)), reason: 'falhas=$falhas');
      }
      expect(b.espera(0), Duration.zero);
      expect(b.espera(100).inMilliseconds, lessThanOrEqualTo(900000));
    });

    test('jitter realmente varia', () {
      final b = Backoff(aleatorio: Random(7));
      expect({for (var i = 0; i < 10; i++) b.espera(3).inMilliseconds}.length, greaterThan(1));
    });
  });

  test('hostTailscale reconhece MagicDNS e 100.64.0.0/10', () {
    expect(hostTailscale('https://fp.tail1234.ts.net'), isTrue);
    expect(hostTailscale('https://100.101.2.3:8443'), isTrue);
    expect(hostTailscale('https://100.200.2.3'), isFalse);
    expect(hostTailscale('https://api.exemplo.com'), isFalse);
    expect(hostTailscale(null), isFalse);
  });

  group('Conectividade', () {
    late _Rel rel;
    late DateTime agora;
    var chamadasStatus = 0;
    var chamadasSync = 0;
    Future<bool> Function() acaoSync = () async => true;
    Future<StatusServidor> Function() acaoStatus = () async => _status();
    var configurado = true;
    var pend = 0;
    String? url = 'https://fp.tailnet.ts.net';

    Conectividade criar() => Conectividade(
          sincronizar: () {
            chamadasSync++;
            return acaoSync();
          },
          consultarStatus: () {
            chamadasStatus++;
            return acaoStatus();
          },
          pendencias: () async => pend,
          configurado: () async => configurado,
          urlServidor: () async => url,
          backoff: Backoff(aleatorio: Random(3)),
          agendar: rel.agendar,
          agora: () => agora,
        );

    setUp(() {
      rel = _Rel();
      agora = DateTime(2026, 12, 1, 10);
      chamadasStatus = 0;
      chamadasSync = 0;
      acaoSync = () async => true;
      acaoStatus = () async => _status();
      configurado = true;
      pend = 0;
      url = 'https://fp.tailnet.ts.net';
    });

    test('sem servidor configurado: não chama a rede e não atrapalha', () async {
      configurado = false;
      final c = criar();
      await c.executar('abertura');
      expect(c.estado, EstadoConexao.naoConfigurado);
      expect(chamadasStatus + chamadasSync, 0);
      expect(rel.timers, isEmpty);
    });

    test('sucesso: usa /status antes de enviar, fica ok e não reagenda', () async {
      final c = criar();
      await c.executar('abertura');
      expect(c.estado, EstadoConexao.ok);
      expect(chamadasStatus, 1);
      expect(chamadasSync, 1);
      expect(c.status!.hermes, 'configurado');
      expect(rel.timers.where((t) => t.isActive), isEmpty);
    });

    test('pedidos em sequência viram uma única execução (debounce)', () async {
      final c = criar();
      c.pedir('abertura');
      c.pedir('foreground');
      c.pedir('treino_do_relogio');
      expect(rel.timers.where((t) => t.isActive).length, 1);
      await rel.avancar();
      expect(chamadasSync, 1);
    });

    test('sem conexão: recuo exponencial, nunca polling fixo, e recupera sozinho', () async {
      acaoStatus = () async => throw ErroRede('sem rota', semConexao: true);
      url = 'https://api.exemplo.com';
      final c = criar();
      await c.executar('abertura');
      expect(c.estado, EstadoConexao.semConexao);
      final esperas = <int>[];
      for (var i = 0; i < 6; i++) {
        esperas.add(rel.pedidas.last.inMilliseconds);
        await rel.avancar();
      }
      expect(c.falhasSeguidas, 7);
      for (var i = 1; i < esperas.length; i++) {
        expect(esperas[i], greaterThan(esperas[i - 1] * 1.2), reason: 'cada espera cresce: $esperas');
      }
      expect(esperas.last, lessThanOrEqualTo(15 * 60 * 1000));
      acaoStatus = () async => _status();
      await rel.avancar();
      expect(c.estado, EstadoConexao.ok);
      expect(c.falhasSeguidas, 0);
    });

    test('Tailscale: sem rota para host .ts.net vira "VPN indisponível"', () async {
      acaoStatus = () async => throw ErroRede('sem rota', semConexao: true);
      final c = criar();
      await c.executar('abertura');
      expect(c.estado, EstadoConexao.vpnIndisponivel);
      expect(c.mensagem, contains('VPN'));
    });

    test('erro do servidor (5xx) e acesso negado têm estados próprios e também recuam', () async {
      acaoStatus = () async => throw ErroRede('O servidor recusou o pedido (500).');
      final c = criar();
      await c.executar('x');
      expect(c.estado, EstadoConexao.erroServidor);
      acaoStatus = () async => throw ErroAcesso();
      await rel.avancar();
      expect(c.estado, EstadoConexao.acessoNegado);
      expect(rel.timers.where((t) => t.isActive), isNotEmpty);
    });

    test('envio parcial: fica ok, mostra pendências e tenta de novo devagar', () async {
      acaoSync = () async => false;
      pend = 2;
      final c = criar();
      await c.executar('x');
      expect(c.pendentes, 2);
      expect(c.proximaTentativa, isNotNull);
      expect(c.estado, EstadoConexao.ok);
    });

    test('voltar ao app zera o recuo e tenta logo (com debounce)', () async {
      acaoStatus = () async => throw ErroRede('x', semConexao: true);
      final c = criar();
      await c.executar('x');
      await rel.avancar();
      expect(c.falhasSeguidas, greaterThan(1));
      c.conexaoRecuperada();
      expect(c.falhasSeguidas, 0);
    });

    test('execução simultânea não duplica: segundo pedido espera o primeiro', () async {
      final livre = Completer<bool>();
      acaoSync = () => livre.future;
      final c = criar();
      final a = c.executar('1');
      await Future<void>.delayed(Duration.zero);
      await c.executar('2');
      expect(chamadasSync, 1);
      livre.complete(true);
      await a;
      expect(c.estado, EstadoConexao.ok);
    });

    test('nunca lança mesmo com erro inesperado', () async {
      acaoSync = () async => throw StateError('bug');
      final c = criar();
      await c.executar('x');
      expect(c.estado, EstadoConexao.erroServidor);
    });
  });

  group('AbrirTailscale', () {
    test('sem canal nativo: devolve false (a tela mostra a instrução manual)', () async {
      expect(await AbrirTailscale.abrir(c: const MethodChannel('fp/inexistente')), isFalse);
    });

    test('canal presente: pede o pacote do Tailscale', () async {
      TestWidgetsFlutterBinding.ensureInitialized();
      const canal = MethodChannel('fp/tailscale_teste');
      Object? args;
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(canal, (call) async {
        args = call.arguments;
        return true;
      });
      expect(await AbrirTailscale.abrir(c: canal), isTrue);
      expect(args, {'pacote': 'com.tailscale.ipn'});
    });
  });
}
