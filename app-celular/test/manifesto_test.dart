// Regressão de configuração Android (SEGURANCA.md §3.5) e busca estática no código.
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

void main() {
  final manifesto = File('android/app/src/main/AndroidManifest.xml').readAsStringSync();

  test('sem backup automático do sistema e sem transferência entre aparelhos', () {
    expect(manifesto, contains('android:allowBackup="false"'));
    expect(manifesto, contains('android:fullBackupContent="false"'));
    expect(manifesto, contains('android:dataExtractionRules="@xml/sem_backup"'));
    final regras = File('android/app/src/main/res/xml/sem_backup.xml').readAsStringSync();
    for (final d in ['root', 'file', 'database', 'sharedpref']) {
      expect(RegExp('<cloud-backup[^>]*>.*<exclude domain="$d"/>', dotAll: true).hasMatch(regras), isTrue, reason: d);
      expect(RegExp('<device-transfer>.*<exclude domain="$d"/>', dotAll: true).hasMatch(regras), isTrue, reason: d);
    }
  });

  test('sem cleartext global; rede.xml só libera 127.0.0.1 e só confia nos certificados do sistema', () {
    expect(manifesto, isNot(contains('usesCleartextTraffic="true"')));
    expect(manifesto, contains('android:networkSecurityConfig="@xml/rede"'));
    final rede = File('android/app/src/main/res/xml/rede.xml').readAsStringSync();
    expect(rede, contains('<base-config cleartextTrafficPermitted="false">'));
    expect(rede, contains('<certificates src="system" />'));
    expect(rede, isNot(contains('src="user"')));
    final dominios = RegExp(r'<domain[^>]*>([^<]+)</domain>').allMatches(rede).map((m) => m.group(1)).toList();
    expect(dominios, ['127.0.0.1']);
    expect(RegExp(r'cleartextTrafficPermitted="true"').allMatches(rede).length, 1);
  });

  test('Tailscale visível só por <queries> e o canal nativo só abre esse pacote', () {
    expect(manifesto, contains('<package android:name="com.tailscale.ipn" />'));
    final kt = File('android/app/src/main/kotlin/com/example/ficha_treino/MainActivity.kt').readAsStringSync();
    expect(kt, contains('"fp/tailscale"'));
    expect(kt, contains('setOf("com.tailscale.ipn")'));
  });

  test('código: nenhum badCertificateCallback, nenhum token literal, nenhum segredo fixo da ponte', () {
    final arquivos = Directory('lib').listSync(recursive: true).whereType<File>().where((f) => f.path.endsWith('.dart'));
    for (final f in arquivos) {
      final t = f.readAsStringSync();
      expect(t.contains('badCertificateCallback'), isFalse, reason: f.path);
      expect(RegExp(r'fp(app|mcp|agd)_[0-9a-f]{12}_[A-Za-z0-9_-]{43}').hasMatch(t), isFalse, reason: f.path);
      expect(t.contains('ficha_9a7e2b46d8104f5b8196e032a67c43fd'), isFalse, reason: f.path);
    }
  });
}
