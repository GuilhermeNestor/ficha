import 'dart:async';
import 'dart:math';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'banco.dart';
import 'ia_auto.dart';
import 'sincronia.dart';

// Conectividade com o SERVIDOR do usuário (VPN/Tailscale + Hermes). É separada do status do relógio.
//
// Regras: sincroniza ao abrir, ao voltar ao app, ao recuperar a conexão, quando chega treino do relógio e
// depois de mudanças relevantes. Se falhar, tenta de novo com espera exponencial (teto + jitter). Nunca chama
// a IA (usa só GET /status e o envio de dados) e nunca bloqueia o treino offline.

enum EstadoConexao { ocioso, sincronizando, ok, semConexao, vpnIndisponivel, erroServidor, acessoNegado, naoConfigurado }

/// Espera exponencial com teto e jitter (+-20%). [falhas] = número de falhas seguidas (1 = primeira).
class Backoff {
  Backoff({this.base = const Duration(seconds: 5), this.teto = const Duration(minutes: 15), Random? aleatorio})
      : _r = aleatorio ?? Random();
  final Duration base;
  final Duration teto;
  final Random _r;

  Duration espera(int falhas) {
    if (falhas <= 0) return Duration.zero;
    final bruto = base.inMilliseconds * pow(2, min(falhas - 1, 20)).toDouble();
    final limitado = min(bruto, teto.inMilliseconds.toDouble());
    final jitter = 0.8 + _r.nextDouble() * 0.4;
    return Duration(milliseconds: min((limitado * jitter).round(), teto.inMilliseconds));
  }
}

/// Endereço do servidor aponta para a malha Tailscale (MagicDNS ".ts.net" ou 100.64.0.0/10).
bool hostTailscale(String? url) {
  final h = Uri.tryParse(url ?? '')?.host.toLowerCase() ?? '';
  if (h.endsWith('.ts.net')) return true;
  final m = RegExp(r'^100\.(\d+)\.\d+\.\d+$').firstMatch(h);
  if (m == null) return false;
  final b = int.parse(m.group(1)!);
  return b >= 64 && b <= 127;
}

typedef Agendar = Timer Function(Duration d, void Function() f);

class Conectividade extends ChangeNotifier {
  Conectividade({
    required this.sincronizar,
    required this.consultarStatus,
    required this.pendencias,
    required this.configurado,
    this.urlServidor,
    Backoff? backoff,
    Agendar? agendar,
    DateTime Function()? agora,
    this.debounce = const Duration(seconds: 2),
  })  : backoff = backoff ?? Backoff(),
        _agendar = agendar ?? ((d, f) => Timer(d, f)),
        _agora = agora ?? DateTime.now;

  /// Envia o que está pendente. Devolve true se tudo foi confirmado. Lança [ErroRede] se não houver rota.
  final Future<bool> Function() sincronizar;
  final Future<StatusServidor> Function() consultarStatus;
  final Future<int> Function() pendencias;
  final Future<bool> Function() configurado;
  final Future<String?> Function()? urlServidor;
  final Backoff backoff;
  final Agendar _agendar;
  final DateTime Function() _agora;
  final Duration debounce;

  EstadoConexao estado = EstadoConexao.ocioso;
  StatusServidor? status;
  int pendentes = 0;
  int falhasSeguidas = 0;
  DateTime? ultimaTentativa;
  DateTime? proximaTentativa;
  String? mensagem;

  Timer? _timerRetry;
  Timer? _timerDebounce;
  bool _rodando = false;
  bool _deNovo = false;
  bool _descartado = false;

  /// Pede uma sincronização (vários pedidos juntos viram um só).
  void pedir(String motivo) {
    if (_descartado) return;
    _timerDebounce?.cancel();
    _timerDebounce = _agendar(debounce, () => executar(motivo));
  }

  /// Chamado quando o sistema volta a ter rede (ou o usuário toca em "tentar agora").
  void conexaoRecuperada() {
    falhasSeguidas = 0;
    pedir('conexao');
  }

  Future<void> executar(String motivo) async {
    if (_descartado) return;
    if (_rodando) {
      _deNovo = true;
      return;
    }
    _rodando = true;
    _timerRetry?.cancel();
    proximaTentativa = null;
    try {
      if (!await configurado()) {
        estado = EstadoConexao.naoConfigurado;
        mensagem = 'Servidor não configurado. O treino funciona normalmente sem ele.';
        falhasSeguidas = 0;
        pendentes = await _pend();
        return;
      }
      estado = EstadoConexao.sincronizando;
      mensagem = null;
      notifyListeners();
      ultimaTentativa = _agora();
      final s = await consultarStatus(); // nunca chama a IA
      status = s;
      final completo = await sincronizar();
      pendentes = await _pend();
      if (completo) {
        estado = EstadoConexao.ok;
        falhasSeguidas = 0;
      } else {
        // O servidor respondeu mas ainda há o que enviar (rejeitado/conflito/parcial): tenta de novo, devagar.
        estado = EstadoConexao.ok;
        _reagendar();
      }
    } on ErroAcesso catch (e) {
      estado = EstadoConexao.acessoNegado;
      mensagem = e.mensagem;
      pendentes = await _pend();
      _reagendar();
    } on ErroRede catch (e) {
      final vpn = e.semConexao && hostTailscale(await urlServidor?.call());
      estado = vpn ? EstadoConexao.vpnIndisponivel : (e.semConexao ? EstadoConexao.semConexao : EstadoConexao.erroServidor);
      mensagem = vpn ? 'Sem rota até o servidor. A VPN (Tailscale) parece desligada.' : e.mensagem;
      pendentes = await _pend();
      _reagendar();
    } catch (e) {
      estado = EstadoConexao.erroServidor;
      mensagem = 'Falha inesperada ao falar com o servidor.';
      pendentes = await _pend();
      _reagendar();
    } finally {
      _rodando = false;
      if (!_descartado) notifyListeners();
      if (_deNovo && !_descartado) {
        _deNovo = false;
        pedir('pendente');
      }
    }
  }

  Future<int> _pend() async {
    try {
      return await pendencias();
    } catch (_) {
      return pendentes;
    }
  }

  void _reagendar() {
    falhasSeguidas++;
    final e = backoff.espera(falhasSeguidas);
    proximaTentativa = _agora().add(e);
    _timerRetry?.cancel();
    _timerRetry = _agendar(e, () => executar('retry'));
  }

  @override
  void dispose() {
    _descartado = true;
    _timerRetry?.cancel();
    _timerDebounce?.cancel();
    super.dispose();
  }

  /// Instância do app, ligada ao serviço real.
  static Conectividade criar() => Conectividade(
        sincronizar: () async {
          final r = await ServicoAutomatico.sincronizarOuLancar();
          await ServicoAutomatico.sincronizarConfig();
          return r;
        },
        consultarStatus: ServicoAutomatico.consultarStatus,
        pendencias: ServicoAutomatico.pendencias,
        configurado: ServicoAutomatico.conectado,
        urlServidor: () => Banco.instancia.ajuste('ia_url'),
      );
}

// ---------------------------------------------------------------------------
// Tailscale: abre o app (sem dependência nova). Exige o canal nativo "fp/tailscale" (Fase 4).
// ---------------------------------------------------------------------------

class AbrirTailscale {
  static const canal = MethodChannel('fp/tailscale');
  static const pacote = 'com.tailscale.ipn';

  /// true se abriu. false: o canal nativo não existe ou o app não está instalado.
  static Future<bool> abrir({MethodChannel? c}) async {
    try {
      return (await (c ?? canal).invokeMethod<bool>('abrir', {'pacote': pacote})) ?? false;
    } on MissingPluginException {
      return false;
    } on PlatformException {
      return false;
    }
  }
}

// ---------------------------------------------------------------------------
// Indicador discreto (separado do status do relógio)
// ---------------------------------------------------------------------------

String textoEstado(EstadoConexao e) => switch (e) {
      EstadoConexao.ocioso => 'Servidor',
      EstadoConexao.sincronizando => 'Sincronizando',
      EstadoConexao.ok => 'Servidor ok',
      EstadoConexao.semConexao => 'Sem conexão',
      EstadoConexao.vpnIndisponivel => 'VPN desligada',
      EstadoConexao.erroServidor => 'Servidor com erro',
      EstadoConexao.acessoNegado => 'Acesso negado',
      EstadoConexao.naoConfigurado => 'Sem servidor',
    };

String textoHermes(String? h) => switch (h) {
      'verificado' => 'Hermes verificado',
      'configurado' => 'Hermes configurado (não testado)',
      'demo' => 'Hermes em demonstração',
      'indisponivel' => 'Hermes indisponível',
      _ => 'Hermes desconhecido',
    };

class IndicadorServidor extends StatelessWidget {
  const IndicadorServidor({super.key, required this.conectividade});
  final Conectividade conectividade;

  Color _cor(EstadoConexao e) => switch (e) {
        EstadoConexao.ok => const Color(0xFFB6FF00),
        EstadoConexao.sincronizando => Colors.white70,
        EstadoConexao.naoConfigurado || EstadoConexao.ocioso => Colors.white38,
        _ => Colors.amber,
      };

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: conectividade,
      builder: (context, _) {
        final c = conectividade;
        final cor = _cor(c.estado);
        return Tooltip(
          message: 'Servidor (separado do relógio)',
          child: InkWell(
            borderRadius: BorderRadius.circular(20),
            onTap: () => mostrarDetalhesServidor(context, c),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
              child: Row(mainAxisSize: MainAxisSize.min, children: [
                Icon(Icons.cloud_outlined, size: 16, color: cor),
                if (c.pendentes > 0) ...[
                  const SizedBox(width: 3),
                  Text('${c.pendentes}', style: TextStyle(color: cor, fontSize: 11)),
                ],
              ]),
            ),
          ),
        );
      },
    );
  }
}

String _hora(DateTime? d) => d == null
    ? '—'
    : '${d.hour.toString().padLeft(2, '0')}:${d.minute.toString().padLeft(2, '0')}';

String _dataMs(int? ms) {
  if (ms == null) return 'nenhum ainda';
  final d = DateTime.fromMillisecondsSinceEpoch(ms);
  return '${d.day.toString().padLeft(2, '0')}/${d.month.toString().padLeft(2, '0')} ${_hora(d)}';
}

Future<void> mostrarDetalhesServidor(BuildContext context, Conectividade c) {
  return showModalBottomSheet<void>(
    context: context,
    showDragHandle: true,
    builder: (ctx) => ListenableBuilder(
      listenable: c,
      builder: (ctx, _) => SafeArea(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(20, 0, 20, 20),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(textoEstado(c.estado), style: Theme.of(ctx).textTheme.titleMedium),
              if (c.mensagem != null) Padding(padding: const EdgeInsets.only(top: 4), child: Text(c.mensagem!, style: const TextStyle(color: Colors.white70))),
              const SizedBox(height: 10),
              _linha('Último envio confirmado', _dataMs(c.status?.ultimoEnvioConfirmado)),
              _linha('Pendentes neste celular', '${c.pendentes}'),
              _linha('Hermes', textoHermes(c.status?.hermes)),
              _linha('Próxima avaliação', c.status?.proximaAvaliacaoEm ?? 'não agendada'),
              if (c.proximaTentativa != null) _linha('Nova tentativa', _hora(c.proximaTentativa)),
              const SizedBox(height: 4),
              const Text('O treino continua funcionando offline. Este indicador é só do servidor, não do relógio.',
                  style: TextStyle(color: Colors.white38, fontSize: 11)),
              const SizedBox(height: 12),
              Wrap(spacing: 8, children: [
                OutlinedButton.icon(
                  onPressed: c.estado == EstadoConexao.sincronizando ? null : c.conexaoRecuperada,
                  icon: const Icon(Icons.sync, size: 18),
                  label: const Text('Tentar agora'),
                ),
                if (c.estado == EstadoConexao.vpnIndisponivel)
                  FilledButton.icon(
                    onPressed: () async {
                      final ok = await AbrirTailscale.abrir();
                      if (!ok && ctx.mounted) {
                        ScaffoldMessenger.of(ctx).showSnackBar(const SnackBar(content: Text('Abra o app Tailscale manualmente e ligue a VPN.')));
                      }
                    },
                    icon: const Icon(Icons.vpn_key_outlined, size: 18),
                    label: const Text('Abrir Tailscale'),
                  ),
              ]),
            ],
          ),
        ),
      ),
    ),
  );
}

Widget _linha(String k, String v) => Padding(
      padding: const EdgeInsets.symmetric(vertical: 2),
      child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Expanded(flex: 5, child: Text(k, style: const TextStyle(color: Colors.white54, fontSize: 13))),
        Expanded(flex: 6, child: Text(v, style: const TextStyle(fontSize: 13))),
      ]),
    );
