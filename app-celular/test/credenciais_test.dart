import 'package:ficha_treino/credenciais.dart';
import 'package:flutter_test/flutter_test.dart';

class _Sql implements AjustesSql {
  final Map<String, String> m = {};
  int expurgos = 0;
  @override
  Future<void> expurgarApagados() async => expurgos++;
  @override
  Future<String?> ajuste(String c) async => m[c];
  @override
  Future<void> definirAjuste(String c, String? v) async {
    if (v == null || v.isEmpty) {
      m.remove(c);
    } else {
      m[c] = v;
    }
  }
}

const _token = 'fpapp_0123456789ab_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

void main() {
  late ArmazemMemoria arm;
  setUp(() {
    arm = ArmazemMemoria();
    Credenciais.armazem = arm;
    Credenciais.keystoreIndisponivel = false;
  });

  test('token fica ligado à origem e só vai para ela', () async {
    await Credenciais.salvarServidor('https://fp.exemplo.ts.net/avaliar', _token);
    final c = await Credenciais.servidor();
    expect(c!.origem, 'https://fp.exemplo.ts.net');
    expect(c.tokenId, '0123456789ab');
    expect(Credenciais.cabecalhos(Uri.parse('https://fp.exemplo.ts.net/status'), c)['Authorization'], 'Bearer $_token');
    expect(Credenciais.cabecalhos(Uri.parse('https://outro.com/status'), c), isEmpty);
    expect(Credenciais.cabecalhos(Uri.parse('http://fp.exemplo.ts.net/status'), c), isEmpty);
    expect(Credenciais.cabecalhos(Uri.parse('https://fp.exemplo.ts.net:8443/status'), c), isEmpty);
    expect(Credenciais.cabecalhos(Uri.parse('https://x.com'), null), isEmpty);
  });

  test('trocar a URL apaga o token anterior', () async {
    await Credenciais.salvarServidor('https://a.exemplo.com', _token);
    expect(await Credenciais.urlAlterada('https://a.exemplo.com/avaliar'), isFalse);
    expect(await Credenciais.urlAlterada('https://b.exemplo.com'), isTrue);
    await Credenciais.salvarServidor('https://b.exemplo.com', _token); // grava o novo (origem diferente)
    expect((await Credenciais.servidor())!.origem, 'https://b.exemplo.com');
    await Credenciais.apagarServidor();
    expect(await Credenciais.servidor(), isNull);
  });

  test('http só local e explícito; token ruim recusado', () async {
    expect(() => Credenciais.salvarServidor('http://fp.exemplo.com', _token), throwsArgumentError);
    expect(() => Credenciais.salvarServidor('http://localhost:8080', _token), throwsArgumentError);
    await Credenciais.salvarServidor('http://localhost:8080', _token, permitirHttpLocal: true);
    expect(() => Credenciais.salvarServidor('https://a.com', ''), throwsArgumentError);
    expect(() => Credenciais.salvarServidor('https://a.com', 'curto'), throwsArgumentError);
    expect(() => Credenciais.salvarServidor('lixo', _token), throwsArgumentError);
  });

  test('migração: SQLite -> cofre, idempotente, sem sobrar no SQLite', () async {
    final sql = _Sql()..m['ia_token'] = _token..m['ia_url'] = 'https://fp.exemplo.com/avaliar';
    await Credenciais.migrarDoSqlite(sql);
    expect(sql.m.containsKey('ia_token'), isFalse);
    expect(sql.m['seguranca_v1'], '1');
    expect(sql.expurgos, 1, reason: 'VACUUM depois de apagar o token');
    expect((await Credenciais.servidor())!.token, _token);
    // segunda vez: nada muda, nada quebra
    await Credenciais.migrarDoSqlite(sql);
    expect((await Credenciais.servidor())!.token, _token);
    expect(sql.expurgos, 1);
  });

  test('migração: token legado vira tokenId legado; sem URL mantém no SQLite', () async {
    final sql = _Sql()..m['ia_token'] = 'token-antigo-com-mais-de-vinte-e-quatro';
    await Credenciais.migrarDoSqlite(sql);
    expect(sql.m['ia_token'], isNotNull, reason: 'sem URL não há a que vincular');
    sql.m['ia_url'] = 'https://fp.exemplo.com';
    await Credenciais.migrarDoSqlite(sql);
    expect(sql.m.containsKey('ia_token'), isFalse);
    expect((await Credenciais.servidor())!.tokenId, 'legado');
  });

  test('Keystore falhando: não apaga do SQLite, não grava de volta e o app segue', () async {
    arm.falhar = true;
    final sql = _Sql()..m['ia_token'] = _token..m['ia_url'] = 'https://fp.exemplo.com';
    await Credenciais.migrarDoSqlite(sql); // não lança
    expect(Credenciais.keystoreIndisponivel, isTrue);
    expect(sql.m['ia_token'], _token, reason: 'só sai do SQLite depois de gravado e relido');
    expect(await Credenciais.servidor(), isNull);
    arm.falhar = false;
    await Credenciais.migrarDoSqlite(sql);
    expect(sql.m.containsKey('ia_token'), isFalse);
    expect(await Credenciais.servidor(), isNotNull);
  });

  test('token da ponte fica separado do token do servidor', () async {
    await Credenciais.definirTokenPonte('ponte-123');
    expect(await Credenciais.tokenPonte(), 'ponte-123');
    expect(await Credenciais.servidor(), isNull);
    await Credenciais.definirTokenPonte(null);
    expect(await Credenciais.tokenPonte(), isNull);
  });
}
