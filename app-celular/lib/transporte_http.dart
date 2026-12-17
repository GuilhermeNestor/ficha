import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'banco.dart';
import 'credenciais.dart';
import 'ia_api.dart' show validarUrlIA;
import 'sincronia.dart';

/// "https://api.exemplo.com/avaliar" -> "https://api.exemplo.com". Null se a URL não for aceita.
String? baseDaUrl(String url) {
  final u = url.trim();
  if (validarUrlIA(u) != null) return null;
  final uri = Uri.parse(u);
  var caminho = uri.path.replaceAll(RegExp(r'/+$'), '');
  if (caminho.endsWith('/avaliar')) caminho = caminho.substring(0, caminho.length - '/avaliar'.length);
  final porta = uri.hasPort ? ':${uri.port}' : '';
  return '${uri.scheme}://${uri.host}$porta$caminho';
}

/// HTTP real para o servidor do usuário. O token vem das [Credenciais] e só é enviado à origem a que pertence;
/// redirecionamentos não são seguidos (o token nunca vai para outro destino).
class TransporteHttp implements Transporte {
  TransporteHttp({Banco? banco}) : _b = banco ?? Banco.instancia;
  final Banco _b;

  static const maxResposta = 4 * 1024 * 1024;

  @override
  Future<RespostaApi> chamar(String metodo, String caminho, Object? corpo) async {
    final url = await _b.ajuste('ia_url') ?? '';
    final base = baseDaUrl(url);
    if (base == null) throw ErroRede('Configure a URL da API.');
    final destino = Uri.parse('$base$caminho');
    final cred = await Credenciais.servidor();
    final cab = Credenciais.cabecalhos(destino, cred);
    if (cab.isEmpty) {
      throw ErroRede(Credenciais.keystoreIndisponivel
          ? 'Armazenamento seguro indisponível. Token não configurado.'
          : 'Informe o token deste servidor nos ajustes.');
    }
    final cliente = HttpClient()..connectionTimeout = const Duration(seconds: 15);
    try {
      final req = await cliente.openUrl(metodo, destino);
      req.followRedirects = false;
      if (corpo != null) req.headers.contentType = ContentType.json;
      cab.forEach(req.headers.set);
      if (corpo != null) req.write(jsonEncode(corpo));
      final resp = await req.close().timeout(const Duration(seconds: 30));
      final bytes = <int>[];
      await for (final parte in resp) {
        bytes.addAll(parte);
        if (bytes.length > maxResposta) throw ErroRede('Resposta grande demais do servidor.');
      }
      dynamic json;
      if (bytes.isNotEmpty) {
        try {
          json = jsonDecode(utf8.decode(bytes));
        } on FormatException {
          if (resp.statusCode < 300) throw ErroRede('O servidor respondeu algo que não é JSON.');
        }
      }
      return RespostaApi(resp.statusCode, json);
    } on ErroRede {
      rethrow;
    } on SocketException {
      throw ErroRede('Sem conexão com o servidor.', semConexao: true);
    } on TimeoutException {
      throw ErroRede('O servidor demorou demais para responder.', semConexao: true);
    } on HandshakeException {
      throw ErroRede('Falha de segurança na conexão (certificado).');
    } finally {
      cliente.close(force: true);
    }
  }
}
