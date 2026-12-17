import 'dart:convert';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import 'ajustes_sql.dart';

export 'ajustes_sql.dart';

// Credenciais do servidor do Personal IA (SEGURANCA.md §3.5).
//
// O token NUNCA fica no SQLite nem no backup: vai para o armazenamento seguro do sistema (Android Keystore),
// junto com a ORIGEM (esquema://host[:porta]) do servidor a que pertence. O token só é anexado a pedidos
// cuja origem seja idêntica; trocar a URL para outro servidor apaga o token.
//
// O armazenamento é injetável ([Credenciais.armazem]) para testar sem plugin.
// Criado na Fase 3b; revisado na Fase 4 (fp-security): expurgo após migrar, token da ponte, tempo constante.

abstract class ArmazemSeguro {
  Future<String?> ler(String chave);
  Future<void> gravar(String chave, String valor);
  Future<void> apagar(String chave);
}

class ArmazemKeystore implements ArmazemSeguro {
  const ArmazemKeystore([this._s = const FlutterSecureStorage()]);
  final FlutterSecureStorage _s;

  @override
  Future<String?> ler(String chave) => _s.read(key: chave);
  @override
  Future<void> gravar(String chave, String valor) => _s.write(key: chave, value: valor);
  @override
  Future<void> apagar(String chave) => _s.delete(key: chave);
}

class ArmazemMemoria implements ArmazemSeguro {
  final Map<String, String> dados = {};
  bool falhar = false; // simula Keystore indisponível

  void _checar() {
    if (falhar) throw StateError('keystore indisponível');
  }

  @override
  Future<String?> ler(String chave) async {
    _checar();
    return dados[chave];
  }

  @override
  Future<void> gravar(String chave, String valor) async {
    _checar();
    dados[chave] = valor;
  }

  @override
  Future<void> apagar(String chave) async {
    _checar();
    dados.remove(chave);
  }
}

class CredencialServidor {
  const CredencialServidor({required this.origem, required this.token, required this.tokenId});
  final String origem;
  final String token;
  final String tokenId; // 'legado' quando o token não tem o formato fpapp_

  @override
  String toString() => 'CredencialServidor($origem, $tokenId)'; // nunca imprime o token
}

/// Se o token é um fpapp_ válido, devolve o tokenId (12 hex); senão null.
final _formatoToken = RegExp(r'^fpapp_([0-9a-f]{12})_[A-Za-z0-9_-]{43}$');
String? tokenIdDe(String token) => _formatoToken.firstMatch(token)?.group(1);

/// "https://Host.ts.net:443/avaliar" -> "https://host.ts.net" (porta padrão omitida). Null se inválida.
String? origemDe(String url) {
  final u = Uri.tryParse(url.trim());
  if (u == null || !u.hasScheme || u.host.isEmpty) return null;
  final esquema = u.scheme.toLowerCase();
  if (esquema != 'https' && esquema != 'http') return null;
  final padrao = esquema == 'https' ? 443 : 80;
  final porta = u.hasPort && u.port != padrao ? ':${u.port}' : '';
  final host = u.host.toLowerCase();
  return '$esquema://${host.contains(':') ? '[$host]' : host}$porta';
}

abstract final class Credenciais {
  static const chaveServidor = 'fp.servidor.v1';
  static const chavePonte = 'fp.ponte.v1';

  static ArmazemSeguro armazem = const ArmazemKeystore();

  /// Erro do Keystore na última operação (a tela mostra "não configurado" em vez de falhar).
  static bool keystoreIndisponivel = false;

  static Future<CredencialServidor?> servidor() async {
    try {
      final bruto = await armazem.ler(chaveServidor);
      keystoreIndisponivel = false;
      if (bruto == null) return null;
      final j = jsonDecode(bruto);
      if (j is! Map || j['origem'] is! String || j['token'] is! String) return null;
      return CredencialServidor(
        origem: j['origem'] as String,
        token: j['token'] as String,
        tokenId: (j['tokenId'] as String?) ?? 'legado',
      );
    } catch (_) {
      keystoreIndisponivel = true;
      return null;
    }
  }

  /// Valida a URL (https; http só localhost/emulador em debug) e o token, e grava os dois juntos.
  /// URL de origem DIFERENTE da gravada apaga a credencial anterior antes de gravar a nova.
  static Future<void> salvarServidor(String url, String token, {bool permitirHttpLocal = false}) async {
    final origem = origemDe(url);
    if (origem == null) throw ArgumentError('URL inválida.');
    if (origem.startsWith('http://') && !(permitirHttpLocal && _ehLocal(Uri.parse(origem).host))) {
      throw ArgumentError('Use uma URL https://.');
    }
    final t = token.trim();
    if (t.isEmpty) throw ArgumentError('Informe o token.');
    final id = tokenIdDe(t);
    // Token legado (sem prefixo fpapp_) continua aceito até o servidor exigir o formato novo.
    if (id == null && (t.length < 24 || RegExp(r'\s').hasMatch(t))) throw ArgumentError('Token em formato inválido.');
    final atual = await servidor();
    if (atual != null && atual.origem != origem) await apagarServidor();
    await armazem.gravar(
      chaveServidor,
      jsonEncode({'origem': origem, 'token': t, 'tokenId': id ?? 'legado', 'salvoEm': DateTime.now().millisecondsSinceEpoch}),
    );
  }

  /// A URL foi editada na tela: se a origem mudou, o token antigo some (o usuário informa outro).
  static Future<bool> urlAlterada(String novaUrl) async {
    final atual = await servidor();
    if (atual == null) return false;
    final o = origemDe(novaUrl);
    if (o == atual.origem) return false;
    await apagarServidor();
    return true;
  }

  static Future<void> apagarServidor() async {
    try {
      await armazem.apagar(chaveServidor);
    } catch (_) {
      keystoreIndisponivel = true;
    }
  }

  /// Cabeçalhos de autenticação para [destino]. Vazio se não há credencial ou se a origem difere.
  static Map<String, String> cabecalhos(Uri destino, CredencialServidor? c) {
    if (c == null) return const {};
    final o = origemDe(destino.toString());
    if (o == null || o != c.origem) return const {};
    return {'Authorization': 'Bearer ${c.token}'};
  }

  /// Segredo da ponte Zepp (pareamento, §3.6). Null se não pareado ou Keystore indisponível.
  static Future<String?> tokenPonte() async {
    try {
      return await armazem.ler(chavePonte);
    } catch (_) {
      keystoreIndisponivel = true;
      return null;
    }
  }

  static Future<void> definirTokenPonte(String? t) =>
      t == null ? armazem.apagar(chavePonte) : armazem.gravar(chavePonte, t);

  /// Move `ia_token` do SQLite para o armazenamento seguro. Idempotente: pode ser chamada a cada início.
  /// Nunca apaga o token do SQLite sem antes reler o que gravou e conferir. Falha do Keystore não derruba o app.
  static Future<void> migrarDoSqlite(AjustesSql sql) async {
    try {
      final token = await sql.ajuste('ia_token');
      if (token == null || token.isEmpty) return;
      final url = await sql.ajuste('ia_url') ?? '';
      final origem = origemDe(url);
      final existente = await armazem.ler(chaveServidor);
      if (existente == null) {
        if (origem == null) return; // sem URL não há a que vincular: mantém no SQLite até haver
        await armazem.gravar(
          chaveServidor,
          jsonEncode({
            'origem': origem, 'token': token, 'tokenId': tokenIdDe(token) ?? 'legado',
            'salvoEm': DateTime.now().millisecondsSinceEpoch,
          }),
        );
        final lido = await armazem.ler(chaveServidor);
        final j = lido == null ? null : jsonDecode(lido);
        if (j is! Map || j['token'] != token) return; // divergência: não apaga; tenta no próximo início
      }
      await sql.definirAjuste('ia_token', null); // apaga do SQLite
      if (await sql.ajuste('seguranca_v1') != '1') {
        try {
          await sql.expurgarApagados(); // VACUUM: o valor apagado não sobra em páginas livres/WAL
        } catch (_) {}
        await sql.definirAjuste('seguranca_v1', '1');
      }
    } catch (_) {
      keystoreIndisponivel = true; // o app segue em modo "não configurado"
    }
  }

  static bool _ehLocal(String host) => const ['localhost', '127.0.0.1', '10.0.2.2'].contains(host);
}
