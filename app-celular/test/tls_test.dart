// TLS no cliente Dart (SEGURANCA.md §3.5): servidor HTTPS local de verdade, com certificados gerados NO TESTE
// pelo openssl local (nada é baixado). Verifica que o app recusa certificado autoassinado e que um certificado
// de CA conhecida, mas com hostname errado, também é recusado; e que o token nunca chega ao servidor recusado.
import 'dart:io';

import 'package:ficha_treino/banco.dart';
import 'package:ficha_treino/credenciais.dart';
import 'package:ficha_treino/ia_api.dart';
import 'package:ficha_treino/sincronia.dart';
import 'package:ficha_treino/transporte_http.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:path/path.dart' as p;
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const _token = 'fpapp_0123456789ab_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

/// openssl do PATH ou do Git for Windows. Null se não houver (os testes de execução são pulados, com motivo).
String? _acharOpenssl() {
  final candidatos = [
    'openssl',
    r'C:\Program Files\Git\usr\bin\openssl.exe',
    r'C:\Program Files\Git\ucrt64\bin\openssl.exe',
    r'C:\Program Files\Git\mingw64\bin\openssl.exe',
  ];
  for (final c in candidatos) {
    try {
      if (Process.runSync(c, ['version']).exitCode == 0) return c;
    } catch (_) {}
  }
  return null;
}

final String? _openssl = _acharOpenssl();

Future<void> _ssl(Directory d, List<String> args) async {
  final r = await Process.run(_openssl!, args, workingDirectory: d.path);
  if (r.exitCode != 0) throw StateError('openssl ${args.first} falhou: ${r.stderr}');
}

/// Gera: CA de teste; folha "boa" (127.0.0.1) assinada pela CA; folha com hostname errado assinada pela CA;
/// folha autoassinada para 127.0.0.1. Chaves EC P-256, validade de 2 dias, só na pasta temporária.
Future<void> _gerarCertificados(Directory d) async {
  const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'];
  await _ssl(d, ['req', '-x509', ...ec, '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '2', '-subj', '/CN=FP Teste CA',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign']);
  for (final (nome, san) in [('bom', 'IP:127.0.0.1,DNS:localhost'), ('outro', 'DNS:outro.exemplo')]) {
    await _ssl(d, ['req', ...ec, '-keyout', '$nome.key', '-out', '$nome.csr', '-subj', '/CN=$nome',
      '-addext', 'subjectAltName=$san']);
    await _ssl(d, ['x509', '-req', '-in', '$nome.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial',
      '-out', '$nome.crt', '-days', '2', '-copy_extensions', 'copyall']);
  }
  await _ssl(d, ['req', '-x509', ...ec, '-keyout', 'auto.key', '-out', 'auto.crt', '-days', '2', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost']);
}

class _Servidor {
  _Servidor(this.s);
  final HttpServer s;
  final cabecalhosRecebidos = <String?>[]; // Authorization de cada pedido que CHEGOU (deve ficar vazio nos recusados)
  String get base => 'https://127.0.0.1:${s.port}';

  static Future<_Servidor> subir(Directory d, String nome) async {
    final ctx = SecurityContext()
      ..useCertificateChain(p.join(d.path, '$nome.crt'))
      ..usePrivateKey(p.join(d.path, '$nome.key'));
    final srv = _Servidor(await HttpServer.bindSecure('127.0.0.1', 0, ctx));
    srv.s.listen((req) async {
      srv.cabecalhosRecebidos.add(req.headers.value('authorization'));
      await req.drain<void>();
      req.response
        ..statusCode = 200
        ..headers.contentType = ContentType.json
        ..write('{"ok":true}');
      await req.response.close();
    }, onError: (_) {});
    return srv;
  }
}

void main() {
  test('estático: lib/ não desliga verificação de certificado nem instala confiança extra', () {
    final proibido = RegExp(r'badCertificateCallback|onBadCertificate|HttpOverrides|SecurityContext\(|withTrustedRoots|setTrustedCertificates');
    final achados = <String>[];
    for (final f in Directory('lib').listSync(recursive: true).whereType<File>().where((f) => f.path.endsWith('.dart'))) {
      final linhas = f.readAsLinesSync();
      for (var i = 0; i < linhas.length; i++) {
        if (proibido.hasMatch(linhas[i])) achados.add('${f.path}:${i + 1}');
      }
    }
    expect(achados, isEmpty);
    // E os dois clientes HTTP do app não seguem redirecionamento (o token não vai para outro destino).
    for (final f in ['lib/transporte_http.dart', 'lib/ia_api.dart']) {
      expect(File(f).readAsStringSync(), contains('followRedirects = false'), reason: f);
    }
  });

  group('servidor TLS local', () {
    late Directory d;
    late _Servidor auto;
    late _Servidor outro;
    late _Servidor bom;

    setUpAll(() async {
      d = await Directory.systemTemp.createTemp('fp-tls-');
      await _gerarCertificados(d);
      auto = await _Servidor.subir(d, 'auto');
      outro = await _Servidor.subir(d, 'outro');
      bom = await _Servidor.subir(d, 'bom');
      sqfliteFfiInit();
      databaseFactory = databaseFactoryFfi;
      await databaseFactoryFfi.setDatabasesPath(d.path);
    });

    tearDownAll(() async {
      for (final s in [auto, outro, bom]) {
        await s.s.close(force: true);
      }
      await Banco.instancia.fecharParaRestaurar();
      try {
        await d.delete(recursive: true);
      } catch (_) {}
    });

    test('TransporteHttp (sincronia/chat): certificado autoassinado = erro de certificado; token não enviado', () async {
      Credenciais.armazem = ArmazemMemoria();
      await Credenciais.salvarServidor(auto.base, _token);
      await Banco.instancia.definirAjuste('ia_url', auto.base);
      await expectLater(
        TransporteHttp().chamar('GET', '/historico/estado', null),
        throwsA(isA<ErroRede>().having((e) => e.mensagem, 'mensagem', contains('certificado'))),
      );
      expect(auto.cabecalhosRecebidos, isEmpty);
    });

    test('ProvedorHttp (/avaliar): certificado autoassinado = erro de certificado; token não enviado', () async {
      final cred = CredencialServidor(origem: auto.base, token: _token, tokenId: '0123456789ab');
      await expectLater(
        ProvedorHttp('${auto.base}/avaliar', cred).avaliar({'avaliacaoId': 'aval_tls_1'}),
        throwsA(isA<ErroIA>().having((e) => e.mensagem, 'mensagem', contains('certificado'))),
      );
      expect(auto.cabecalhosRecebidos, isEmpty);
    });

    test('CA confiável mas hostname errado = recusado; mesma CA com hostname certo = aceito (controle)', () async {
      final ctx = SecurityContext(withTrustedRoots: false)..setTrustedCertificates(p.join(d.path, 'ca.crt'));
      final cliente = HttpClient(context: ctx);
      try {
        Future<int> get(_Servidor s) async {
          final req = await cliente.getUrl(Uri.parse('${s.base}/x'));
          req.headers.set('Authorization', 'Bearer $_token');
          final r = await req.close();
          await r.drain<void>();
          return r.statusCode;
        }

        await expectLater(get(outro), throwsA(isA<HandshakeException>()));
        expect(outro.cabecalhosRecebidos, isEmpty);
        expect(await get(bom), 200, reason: 'o teste em si funciona: a CA e o servidor estão certos');
        expect(bom.cabecalhosRecebidos, ['Bearer $_token']);
      } finally {
        cliente.close(force: true);
      }
    });

    test('o app não confia na CA de teste: certificado "bom" de CA desconhecida pelo sistema é recusado', () async {
      Credenciais.armazem = ArmazemMemoria();
      await Credenciais.salvarServidor(bom.base, _token);
      await Banco.instancia.definirAjuste('ia_url', bom.base);
      final antes = bom.cabecalhosRecebidos.length;
      await expectLater(TransporteHttp().chamar('GET', '/status', null), throwsA(isA<ErroRede>()));
      expect(bom.cabecalhosRecebidos.length, antes);
    });
  }, skip: _openssl == null ? 'openssl não encontrado: geração local de certificados indisponível' : false);
}
