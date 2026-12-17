import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:crypto/crypto.dart';
import 'package:flutter/foundation.dart';

import 'banco.dart';
import 'credenciais.dart';
import 'gravacoes.dart';

// Ponte local 127.0.0.1:8765 entre o app-side do Zepp e este app (SEGURANCA.md §3.6, protocolo v2).
//
// Qualquer app do Android pode abrir conexão em 127.0.0.1, então o código fixo antigo não protegia nada.
// Agora cada instalação tem um segredo próprio (32 bytes de Random.secure), criado no PAREAMENTO:
//   1. o usuário toca "Parear relógio" neste app: janela de 120 s;
//   2. o app-side, sem segredo, chama POST /parear; recebemos UM pedido e devolvemos {token, codigo};
//      um segundo /parear na mesma janela ANULA tudo (alguém mais tentou);
//   3. o relógio mostra o código; o usuário confere com o deste app e toca "Confirmar";
//      só então o segredo passa a valer (fica no Keystore, `fp.ponte.v1`) e o anterior deixa de valer.
// Depois disso o segredo não trafega mais: cada pedido /rpc leva um HMAC-SHA256 e a resposta também,
// assim um app que ocupe a porta com este app fechado não obtém o segredo nem forja confirmação (ACK).
//   pedido:   {versao:2, requestId, ts, method, paramsJson, mac}
//             mac = HMAC(token, "req\n" + requestId + "\n" + ts + "\n" + method + "\n" + hex(SHA-256(paramsJson)))
//   resposta: {app, requestId, dadosJson, mac}
//             mac = HMAC(token, "resp\n" + requestId + "\n" + hex(SHA-256(dadosJson)))
// `paramsJson`/`dadosJson` são TEXTO JSON: o MAC cobre bytes exatos, sem depender de reserialização.

const portaPonte = 8765;
const janelaPareamento = Duration(seconds: 120);
const toleranciaRelogio = Duration(seconds: 60);
const _limiteFalhasPorMinuto = 20;

enum EstadoPareamento { fechado, aguardando, pendente, anulado }

String hmacHex(String chave, String mensagem) =>
    Hmac(sha256, utf8.encode(chave)).convert(utf8.encode(mensagem)).toString();
String sha256Hex(String texto) => sha256.convert(utf8.encode(texto)).toString();

/// Comparação em tempo constante (não para no primeiro byte diferente).
bool igualConstante(String a, String b) {
  final x = utf8.encode(a);
  final y = utf8.encode(b);
  var dif = x.length ^ y.length;
  for (var i = 0; i < max(x.length, y.length); i++) {
    dif |= (i < x.length ? x[i] : 0) ^ (i < y.length ? y[i] : 0);
  }
  return dif == 0;
}

String macPedido(String token, String requestId, int ts, String metodo, String paramsJson) =>
    hmacHex(token, 'req\n$requestId\n$ts\n$metodo\n${sha256Hex(paramsJson)}');
String macResposta(String token, String requestId, String dadosJson) =>
    hmacHex(token, 'resp\n$requestId\n${sha256Hex(dadosJson)}');

/// Erro com mensagem fixa, segura para mostrar no relógio.
class ErroPonte implements Exception {
  const ErroPonte(this.mensagem, [this.status = HttpStatus.badRequest]);
  final String mensagem;
  final int status;
}

typedef ExecutorPonte = Future<Json> Function(String metodo, Json params);

class Ponte extends ChangeNotifier {
  DivergenciaRelogio? divergencia;

  Future<void> resolverFichas(DivergenciaRelogio alvo, bool usarRelogio) async {
    if (alvo != divergencia) throw const ErroPonte('Sincronize novamente.');
    await Banco.instancia.mesclarFichasDoRelogio(alvo.pacote,
        usarRelogio: usarRelogio, revisaoEsperada: alvo.revisaoLocal);
    divergencia = null;
    _informar('Escolha salva. Sincronize novamente no relógio.');
  }

  Ponte._();
  static final instancia = Ponte._();

  /// Para testes: cria uma ponte isolada (porta 0 = qualquer livre) com executor e relógio próprios.
  @visibleForTesting
  Ponte.paraTeste({this.executor, DateTime Function()? agora, this.porta = 0}) : _agora = agora ?? DateTime.now;

  ExecutorPonte? executor;
  DateTime Function() _agora = DateTime.now;
  int porta = portaPonte;

  HttpServer? _servidor;
  Future<void>? _abertura;
  String status = 'Iniciando sincronização…';
  int resultadosRecebidos = 0;
  bool get ativa => _servidor != null;
  int? get portaReal => _servidor?.port;

  String? _token; // segredo ativo (cópia do Keystore)
  EstadoPareamento estadoPareamento = EstadoPareamento.fechado;
  String? codigoPareamento;
  String? _tokenPendente;
  DateTime? _fimJanela;
  Timer? _timerJanela;
  final Map<String, DateTime> _vistos = {}; // requestId -> quando (anti-reenvio)
  final List<DateTime> _falhas = [];
  DateTime? _ignorarAte;

  bool get pareado => _token != null;

  Future<void> iniciar() async {
    if (ativa) return;
    if (_abertura != null) return _abertura!;
    final abertura = _abrir();
    _abertura = abertura;
    try {
      await abertura;
    } finally {
      _abertura = null;
    }
  }

  Future<void> parar() async {
    _timerJanela?.cancel();
    final s = _servidor;
    _servidor = null;
    await s?.close(force: true);
  }

  void _informar(String texto) {
    status = texto;
    notifyListeners();
  }

  Future<void> _abrir() async {
    try {
      if (executor == null) await Banco.instancia.database;
      _token = await Credenciais.tokenPonte();
      final servidor = await HttpServer.bind(InternetAddress.loopbackIPv4, porta);
      _servidor = servidor;
      servidor.listen(
        (pedido) {
          unawaited(_atender(pedido));
        },
        onError: (Object _) {
          _informar('Falha na conexão local.');
        },
        onDone: () {
          if (identical(_servidor, servidor)) {
            _servidor = null;
            _informar('Conexão encerrada. Toque em Sincronizar.');
          }
        },
      );
      _informar(pareado
          ? 'Pronto. Toque em SINCRONIZAR no relógio.'
          : 'Relógio não pareado. Toque em "Parear relógio".');
    } catch (erro) {
      _informar('Não foi possível iniciar a sincronização local.');
      rethrow;
    }
  }

  // ---------------------------------------------------------------- pareamento

  /// Abre a janela de 120 s. Um pareamento anterior não confirmado é descartado.
  void abrirPareamento() {
    _timerJanela?.cancel();
    _tokenPendente = null;
    codigoPareamento = null;
    estadoPareamento = EstadoPareamento.aguardando;
    _fimJanela = _agora().add(janelaPareamento);
    _timerJanela = Timer(janelaPareamento, () {
      if (estadoPareamento == EstadoPareamento.aguardando || estadoPareamento == EstadoPareamento.pendente) {
        cancelarPareamento(motivo: 'Tempo de pareamento esgotado. Tente de novo.');
      }
    });
    _informar('Pareamento aberto: toque em SINCRONIZAR no relógio.');
  }

  /// O usuário conferiu o código do relógio. O segredo novo passa a valer; o antigo, não.
  Future<void> confirmarPareamento() async {
    final t = _tokenPendente;
    if (estadoPareamento != EstadoPareamento.pendente || t == null) {
      throw const ErroPonte('Nenhum pareamento aguardando confirmação.');
    }
    await Credenciais.definirTokenPonte(t);
    _token = t;
    _vistos.clear();
    _fecharJanela();
    _informar('Relógio pareado. Toque em SINCRONIZAR no relógio.');
  }

  void cancelarPareamento({String motivo = 'Pareamento cancelado.'}) {
    _fecharJanela();
    _informar(motivo);
  }

  /// Esquece o relógio (o app-side terá de parear de novo).
  Future<void> desparear() async {
    await Credenciais.definirTokenPonte(null);
    _token = null;
    divergencia = null;
    _informar('Relógio desconectado deste celular.');
  }

  void _fecharJanela() {
    _timerJanela?.cancel();
    _tokenPendente = null;
    codigoPareamento = null;
    _fimJanela = null;
    estadoPareamento = EstadoPareamento.fechado;
  }

  bool get _janelaAberta => _fimJanela != null && _agora().isBefore(_fimJanela!);

  Json _parear(Json envelope) {
    if (estadoPareamento == EstadoPareamento.pendente) {
      // Segundo pedido na mesma janela: alguém além do relógio tentou. Anula.
      _fecharJanela();
      estadoPareamento = EstadoPareamento.anulado;
      _informar('Duas tentativas de pareamento ao mesmo tempo. Por segurança nada foi pareado: tente de novo.');
      throw const ErroPonte('Pareamento anulado. Tente de novo pelo celular.', HttpStatus.conflict);
    }
    if (estadoPareamento != EstadoPareamento.aguardando || !_janelaAberta) {
      throw const ErroPonte('Abra Ficha de Treino no celular e toque em "Parear relógio".', HttpStatus.forbidden);
    }
    final r = Random.secure();
    final token = 'fpponte_${base64Url.encode(List<int>.generate(32, (_) => r.nextInt(256))).replaceAll('=', '')}';
    final codigo = List.generate(6, (_) => r.nextInt(10)).join();
    _tokenPendente = token;
    codigoPareamento = codigo;
    estadoPareamento = EstadoPareamento.pendente;
    _informar('Confira o código no relógio: $codigo');
    return {'versao': 2, 'token': token, 'codigo': codigo};
  }

  // ---------------------------------------------------------------- HTTP

  Future<String> _lerTexto(HttpRequest pedido) async {
    final bytes = <int>[];
    await for (final parte in pedido) {
      if (bytes.length + parte.length > 512 * 1024) {
        throw const ErroPonte('Pedido muito grande.', HttpStatus.requestEntityTooLarge);
      }
      bytes.addAll(parte);
    }
    return utf8.decode(bytes);
  }

  void _registrarFalha() {
    final t = _agora();
    _falhas.removeWhere((x) => t.difference(x) > const Duration(minutes: 1));
    _falhas.add(t);
    if (_falhas.length >= _limiteFalhasPorMinuto) {
      _ignorarAte = t.add(const Duration(seconds: 60));
      _falhas.clear();
      _informar('Muitas tentativas inválidas na sincronização local. Pausada por 1 minuto.');
    }
  }

  Future<void> _atender(HttpRequest pedido) async {
    String? requestId;
    Object resposta;
    var codigo = HttpStatus.ok;
    String? tokenDaResposta;
    try {
      if (_ignorarAte != null && _agora().isBefore(_ignorarAte!)) {
        throw const ErroPonte('Sincronização pausada. Tente em 1 minuto.', HttpStatus.tooManyRequests);
      }
      if (pedido.method != 'POST' || (pedido.uri.path != '/rpc' && pedido.uri.path != '/parear')) {
        throw const ErroPonte('Rota inválida.', HttpStatus.notFound);
      }
      if (pedido.headers.value('origin') != null) {
        throw const ErroPonte('Origem não permitida.', HttpStatus.forbidden);
      }
      final texto = await _lerTexto(pedido).timeout(const Duration(seconds: 6));
      final Object? bruto;
      try {
        bruto = jsonDecode(texto);
      } on FormatException {
        throw const ErroPonte('Formato da mensagem inválido.');
      }
      if (bruto is! Map) throw const ErroPonte('Formato da mensagem inválido.');
      final envelope = Json.from(bruto);
      final id = envelope['requestId'];
      if (envelope['versao'] != 2 || id is! String || id.isEmpty || id.length > 100) {
        throw const ErroPonte('Versão incompatível. Atualize o app do relógio e o do celular.');
      }
      requestId = id;

      if (pedido.uri.path == '/parear') {
        resposta = {'app': 'ficha-treino', 'requestId': id, 'dados': _parear(envelope)};
      } else {
        final token = _token;
        if (token == null) {
          throw ErroPonte(
            estadoPareamento == EstadoPareamento.pendente ? 'aguardando_confirmacao' : 'pareamento_necessario',
            HttpStatus.unauthorized,
          );
        }
        final ts = envelope['ts'];
        final metodo = envelope['method'];
        final paramsJson = envelope['paramsJson'];
        final mac = envelope['mac'];
        if (ts is! int || metodo is! String || paramsJson is! String || mac is! String) {
          throw const ErroPonte('Formato da mensagem inválido.');
        }
        if (!igualConstante(macPedido(token, id, ts, metodo, paramsJson), mac)) {
          // Segredo trocado (pareamento novo pendente de confirmação?) ou pedido forjado.
          throw ErroPonte(
            estadoPareamento == EstadoPareamento.pendente ? 'aguardando_confirmacao' : 'pareamento_necessario',
            HttpStatus.unauthorized,
          );
        }
        final agora = _agora();
        if ((agora.millisecondsSinceEpoch - ts).abs() > toleranciaRelogio.inMilliseconds) {
          throw const ErroPonte('Relógio do celular e pedido fora de sincronia. Confira a hora.', HttpStatus.unauthorized);
        }
        _vistos.removeWhere((_, quando) => agora.difference(quando) > const Duration(minutes: 10));
        if (_vistos.containsKey(id) || _vistos.length >= 1000) {
          throw const ErroPonte('Pedido repetido.', HttpStatus.conflict);
        }
        _vistos[id] = agora;
        final Object? params;
        try {
          params = jsonDecode(paramsJson);
        } on FormatException {
          throw const ErroPonte('Formato da mensagem inválido.');
        }
        if (params is! Map) throw const ErroPonte('Formato da mensagem inválido.');
        final p = Json.from(params);
        if (p['versao'] != 1) throw const ErroPonte('Protocolo incompatível.');
        final dados = await _executar(metodo, p);
        final dadosJson = jsonEncode(dados);
        tokenDaResposta = token;
        resposta = {'app': 'ficha-treino', 'requestId': id, 'dadosJson': dadosJson, 'mac': macResposta(token, id, dadosJson)};
      }
    } catch (erro) {
      final ErroPonte e;
      if (erro is ErroPonte) {
        e = erro;
      } else if (erro is TimeoutException) {
        e = const ErroPonte('Tempo esgotado ao receber os dados.');
      } else if (erro is Exception && erro.toString().startsWith('Exception: ')) {
        // Exception('mensagem') lançada pelo próprio app (Banco, Gravações): texto escrito por nós.
        e = ErroPonte(erro.toString().replaceFirst('Exception: ', ''));
      } else {
        e = const ErroPonte('Falha ao processar no celular.');
      }
      codigo = e.status;
      if (codigo == HttpStatus.unauthorized || codigo == HttpStatus.notFound || codigo == HttpStatus.forbidden) {
        _registrarFalha();
      }
      final dadosErro = {'erro': e.mensagem};
      final token = tokenDaResposta ?? (codigo == HttpStatus.unauthorized ? null : _token);
      if (token != null && requestId != null && pedido.uri.path == '/rpc') {
        final dj = jsonEncode(dadosErro);
        resposta = {'app': 'ficha-treino', 'requestId': requestId, 'dadosJson': dj, 'mac': macResposta(token, requestId, dj)};
      } else {
        resposta = {'app': 'ficha-treino', 'requestId': requestId, 'dados': dadosErro};
      }
      if (e.mensagem != 'pareamento_necessario' && e.mensagem != 'aguardando_confirmacao') {
        _informar('Sincronização: ${e.mensagem}');
      }
    }
    try {
      pedido.response.statusCode = codigo;
      pedido.response.headers.contentType = ContentType.json;
      pedido.response.headers.set('Cache-Control', 'no-store');
      pedido.response.write(jsonEncode(resposta));
      await pedido.response.close();
    } catch (_) {
      // Se o commit já ocorreu, o reenvio recupera a confirmação.
      _informar('Resposta interrompida. Sincronize novamente no relógio.');
    }
  }

  Future<Json> _executar(String metodo, Json params) async {
    final ex = executor;
    if (ex != null) return ex(metodo, params);
    switch (metodo) {
      case 'gravacao.parte':
        final dados = await Gravacoes.instancia.receberParte(params);
        if (dados['completa'] == true) _informar('Gravação salva no celular.');
        return dados;
      case 'resultado.salvar':
        if (params['resultado'] is! Map) {
          throw const ErroPonte('Resultado ausente.');
        }
        // O ACK só é criado após o commit, inclusive em reenvios.
        final dados = await Banco.instancia.salvarResultado(
          Json.from(params['resultado'] as Map),
        );
        resultadosRecebidos++;
        _informar('Resultado salvo no celular. Enviando confirmação.');
        return dados;
      case 'fichas.obter':
        final revisao = params['revisao'];
        if (revisao is! int || revisao < 0) {
          throw const ErroPonte('Revisão do relógio inválida.');
        }
        // Relógio novo manda as próprias fichas: recupera aqui se o
        // celular perdeu as dele (reinstalação, banco restaurado antigo).
        final doRelogio = params['pacote'];
        if (doRelogio is Map) {
          if (doRelogio['revisao'] != revisao) throw const ErroPonte('Revisões incompatíveis.');
          final int n;
          try {
            n = await Banco.instancia.mesclarFichasDoRelogio(Json.from(doRelogio));
            divergencia = null;
          } on DivergenciaRelogio catch (e) {
            divergencia = e;
            throw const ErroPonte('Fichas diferentes. Escolha no celular e sincronize novamente.');
          }
          if (n > 0) _informar('$n ficha(s) recuperada(s) do relógio.');
        }
        final pacote = await Banco.instancia.exportarFichas();
        if (revisao > (pacote['revisao'] as int)) {
          throw const ErroPonte(
            'O relógio tem uma revisão mais recente. '
            'Não substituímos as fichas.',
          );
        }
        // Enviar inclusive na mesma revisão permite ao relógio
        // detectar conteúdo diferente com a mesma revisão.
        _informar('Fichas disponibilizadas. Confira a conclusão no relógio.');
        return {'versao': 1, 'pacote': pacote};
      default:
        throw const ErroPonte('Operação desconhecida.');
    }
  }
}
