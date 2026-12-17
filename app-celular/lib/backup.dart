// Backup completo do celular: banco SQLite (fichas, histórico, medidas,
// perfil, IA) e fotos de evolução, num único arquivo .fichabackup.
//
// Versão 2 (SEGURANCA.md §3.7), a única que o app GERA: o contêiner v1 abaixo, inteiro,
// criptografado com AES-256-GCM e chave derivada da senha por Argon2id (pacote `cryptography`):
//   "FICHABACKUP 2\n" + u32 big-endian N + N bytes de cabeçalho JSON + cifrado + tag(16)
//   cabeçalho: {"v":2,"kdf":{"alg":"argon2id","m","t","p","salt"},"aead":{"alg":"aes-256-gcm","nonce"},
//               "criadoEm","tamanhoClaro"};  AAD = mágica + u32 + cabeçalho (parâmetros autenticados).
// Credenciais (token do servidor, token da ponte) são removidas do banco na exportação E na importação.
// A versão 1 (sem criptografia) ainda é LIDA, com aviso.
//
// Formato do contêiner (versão 1), sem dependências:
//   "FICHABACKUP 1\n"
//   para cada entrada: "<nome>\n<tamanho>\n<fnv1a32 hex>\n" + bytes
//   "FIM\n"
// Entradas: manifesto.json (obrigatório, primeiro), banco.db (obrigatório) e
// fotos/foto_<32 hex>.jpg. Cada entrada tem checksum: arquivo truncado ou
// corrompido é recusado antes de mexer em qualquer dado.
//
// Restaurar nunca apaga: o banco atual é copiado para
// ficha_treino.db.antes-restauracao e fotos existentes são mantidas. Se o banco restaurado
// não abrir, o anterior volta sozinho (rollback) e as fotos novas são removidas.
import 'dart:convert';
import 'dart:io';
import 'dart:isolate';
import 'dart:math';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';
import 'package:path/path.dart';
import 'package:sqflite/sqflite.dart';

import 'banco.dart';

const _cabecalho = 'FICHABACKUP 1\n';
const _fim = 'FIM\n';
final _nomeEntrada = RegExp(r'^(manifesto\.json|banco\.db|fotos/foto_[0-9a-f]{32}\.jpg)$');
const _versaoMaximaBanco = 7; // acompanhar a versão do Banco (v7 na Fase 3b)

/// Hash de integridade (não é segurança): FNV-1a 32 bits.
String fnv1a32(List<int> bytes) {
  var h = 0x811c9dc5;
  for (final b in bytes) {
    h ^= b;
    h = (h * 0x01000193) & 0xffffffff;
  }
  return h.toRadixString(16).padLeft(8, '0');
}

class EntradaBackup {
  EntradaBackup(this.nome, this.bytes);
  final String nome;
  final List<int> bytes;
}

/// Monta o arquivo a partir das entradas (manifesto primeiro).
Uint8List empacotarBackup(List<EntradaBackup> entradas) {
  final saida = BytesBuilder(copy: false)..add(ascii.encode(_cabecalho));
  for (final e in entradas) {
    if (!_nomeEntrada.hasMatch(e.nome)) {
      throw ArgumentError('Entrada inválida: ${e.nome}');
    }
    saida.add(utf8.encode('${e.nome}\n${e.bytes.length}\n${fnv1a32(e.bytes)}\n'));
    saida.add(e.bytes);
  }
  saida.add(ascii.encode(_fim));
  return saida.takeBytes();
}

/// Lê e confere o arquivo inteiro. Lança [FormatException] se algo não bater.
List<EntradaBackup> desempacotarBackup(Uint8List dados) {
  var pos = 0;
  String linha() {
    final fim = dados.indexOf(10, pos);
    if (fim < 0 || fim - pos > 200) {
      throw const FormatException('Backup incompleto ou corrompido.');
    }
    final texto = utf8.decode(dados.sublist(pos, fim));
    pos = fim + 1;
    return texto;
  }

  if ('${linha()}\n' != _cabecalho) {
    throw const FormatException('Este arquivo não é um backup da Ficha de Treino.');
  }
  final entradas = <EntradaBackup>[];
  final nomes = <String>{};
  while (true) {
    final nome = linha();
    if ('$nome\n' == _fim) break;
    final tamanho = int.tryParse(linha());
    final hash = linha();
    if (!_nomeEntrada.hasMatch(nome) ||
        !nomes.add(nome) ||
        tamanho == null ||
        tamanho < 0 ||
        pos + tamanho > dados.length) {
      throw const FormatException('Backup incompleto ou corrompido.');
    }
    final bytes = Uint8List.sublistView(dados, pos, pos + tamanho);
    pos += tamanho;
    if (fnv1a32(bytes) != hash) {
      throw FormatException('Arquivo $nome corrompido no backup.');
    }
    entradas.add(EntradaBackup(nome, bytes));
  }
  if (pos != dados.length) {
    throw const FormatException('Backup com dados extras após o fim.');
  }
  if (entradas.isEmpty || entradas.first.nome != 'manifesto.json' ||
      !nomes.contains('banco.db')) {
    throw const FormatException('Backup sem banco ou sem manifesto.');
  }
  final banco = entradas.firstWhere((e) => e.nome == 'banco.db').bytes;
  if (banco.length < 100 ||
      ascii.decode(banco.sublist(0, 15), allowInvalid: true) != 'SQLite format 3') {
    throw const FormatException('O banco do backup não é SQLite.');
  }
  return entradas;
}

/// Manifesto legível para a tela de confirmação.
Json manifestoDoBackup(List<EntradaBackup> entradas) {
  final m = jsonDecode(utf8.decode(entradas.first.bytes));
  if (m is! Map || m['app'] != 'ficha-treino' || m['versao'] != 1) {
    throw const FormatException('Manifesto do backup inválido.');
  }
  return Json.from(m);
}


// ===========================================================================
// Versão 2: criptografia
// ===========================================================================

const _magicaV2 = 'FICHABACKUP 2\n';
const tamanhoMaximoClaro = 512 * 1024 * 1024;
const tamanhoMaximoFoto = 20 * 1024 * 1024;
const senhaMinima = 10;

/// Parâmetros do Argon2id. Padrão = piso OWASP (19 MiB, 2 passadas, 1 via).
class ParametrosKdf {
  const ParametrosKdf({this.memoriaKib = 19456, this.iteracoes = 2, this.paralelismo = 1});
  final int memoriaKib;
  final int iteracoes;
  final int paralelismo;

  /// Faixa aceita na LEITURA (arquivo hostil não força custo absurdo nem parâmetro fraco).
  bool get aceitavel =>
      memoriaKib >= 19456 && memoriaKib <= 262144 && iteracoes >= 1 && iteracoes <= 10 && paralelismo >= 1 && paralelismo <= 4;
}

/// Senha errada e arquivo adulterado dão a MESMA mensagem (não ajuda quem tenta adivinhar).
class SenhaOuArquivoInvalido implements Exception {
  const SenhaOuArquivoInvalido();
  @override
  String toString() => 'Senha incorreta ou arquivo danificado.';
}

class BackupInvalido implements Exception {
  const BackupInvalido(this.mensagem);
  final String mensagem;
  @override
  String toString() => mensagem;
}

/// 2 = criptografado, 1 = antigo sem criptografia, 0 = não é backup.
int tipoDoBackup(List<int> dados) {
  bool comeca(String m) => dados.length >= m.length && ascii.decode(dados.sublist(0, m.length), allowInvalid: true) == m;
  if (comeca(_magicaV2)) return 2;
  if (comeca(_cabecalho)) return 1;
  return 0;
}

List<int> _aleatorio(int n) {
  final r = Random.secure();
  return List<int>.generate(n, (_) => r.nextInt(256));
}

Future<SecretKey> _derivar(String senha, List<int> salt, ParametrosKdf p) {
  final kdf = Argon2id(memory: p.memoriaKib, iterations: p.iteracoes, parallelism: p.paralelismo, hashLength: 32);
  return kdf.deriveKeyFromPassword(password: senha, nonce: salt);
}

/// Criptografa o contêiner v1 [claro]. Roda num Isolate (Argon2id é pesado).
Future<Uint8List> cifrarBackup(
  Uint8List claro,
  String senha, {
  ParametrosKdf parametros = const ParametrosKdf(),
  int? criadoEm,
}) async {
  if (senha.length < senhaMinima) {
    throw const BackupInvalido('A senha do backup precisa de pelo menos $senhaMinima caracteres.');
  }
  if (claro.length > tamanhoMaximoClaro) {
    throw const BackupInvalido('Backup grande demais (limite de 512 MiB). Remova fotos antigas.');
  }
  final salt = _aleatorio(16);
  final nonce = _aleatorio(12);
  final quando = criadoEm ?? DateTime.now().millisecondsSinceEpoch;
  return Isolate.run(() => _cifrar(claro, senha, parametros, salt, nonce, quando));
}

Future<Uint8List> _cifrar(Uint8List claro, String senha, ParametrosKdf p, List<int> salt, List<int> nonce, int quando) async {
  final cab = utf8.encode(jsonEncode({
    'v': 2,
    'kdf': {'alg': 'argon2id', 'm': p.memoriaKib, 't': p.iteracoes, 'p': p.paralelismo, 'salt': base64.encode(salt)},
    'aead': {'alg': 'aes-256-gcm', 'nonce': base64.encode(nonce)},
    'criadoEm': quando,
    'tamanhoClaro': claro.length,
  }));
  final prefixo = BytesBuilder(copy: false)
    ..add(ascii.encode(_magicaV2))
    ..add((ByteData(4)..setUint32(0, cab.length)).buffer.asUint8List())
    ..add(cab);
  final aad = prefixo.toBytes();
  final chave = await _derivar(senha, salt, p);
  final caixa = await AesGcm.with256bits().encrypt(claro, secretKey: chave, nonce: nonce, aad: aad);
  return (BytesBuilder(copy: false)
        ..add(aad)
        ..add(caixa.cipherText)
        ..add(caixa.mac.bytes))
      .takeBytes();
}

/// Decifra um backup v2 e devolve o contêiner v1. Qualquer problema de senha, tag ou
/// cabeçalho vira [SenhaOuArquivoInvalido]; parâmetros fora da faixa, [BackupInvalido].
Future<Uint8List> decifrarBackup(Uint8List dados, String senha) async {
  if (tipoDoBackup(dados) != 2) throw const BackupInvalido('Este arquivo não é um backup criptografado.');
  final m = _magicaV2.length;
  if (dados.length < m + 4 + 16) throw const SenhaOuArquivoInvalido();
  final n = ByteData.sublistView(dados, m, m + 4).getUint32(0);
  if (n < 2 || n > 4096 || dados.length < m + 4 + n + 16) throw const SenhaOuArquivoInvalido();
  final Map cab;
  try {
    final j = jsonDecode(utf8.decode(dados.sublist(m + 4, m + 4 + n)));
    if (j is! Map) throw const FormatException();
    cab = j;
  } catch (_) {
    throw const SenhaOuArquivoInvalido();
  }
  final kdf = cab['kdf'];
  final aead = cab['aead'];
  if (cab['v'] != 2 || kdf is! Map || aead is! Map || kdf['alg'] != 'argon2id' || aead['alg'] != 'aes-256-gcm') {
    throw const BackupInvalido('Backup de formato desconhecido. Atualize o app.');
  }
  final p = ParametrosKdf(
    memoriaKib: kdf['m'] is int ? kdf['m'] as int : -1,
    iteracoes: kdf['t'] is int ? kdf['t'] as int : -1,
    paralelismo: kdf['p'] is int ? kdf['p'] as int : -1,
  );
  if (!p.aceitavel) throw const BackupInvalido('Parâmetros de proteção do backup fora do permitido.');
  final List<int> salt;
  final List<int> nonce;
  try {
    salt = base64.decode(kdf['salt'] as String);
    nonce = base64.decode(aead['nonce'] as String);
  } catch (_) {
    throw const SenhaOuArquivoInvalido();
  }
  final tamanho = cab['tamanhoClaro'];
  if (salt.length != 16 || nonce.length != 12 || tamanho is! int || tamanho < 0 || tamanho > tamanhoMaximoClaro) {
    throw const SenhaOuArquivoInvalido();
  }
  final aad = Uint8List.sublistView(dados, 0, m + 4 + n);
  final corpo = Uint8List.sublistView(dados, m + 4 + n);
  if (corpo.length != tamanho + 16) throw const SenhaOuArquivoInvalido();
  return Isolate.run(() async {
    try {
      final chave = await _derivar(senha, salt, p);
      final caixa = SecretBox(
        corpo.sublist(0, corpo.length - 16),
        nonce: nonce,
        mac: Mac(corpo.sublist(corpo.length - 16)),
      );
      return Uint8List.fromList(await AesGcm.with256bits().decrypt(caixa, secretKey: chave, aad: aad));
    } catch (_) {
      throw const SenhaOuArquivoInvalido();
    }
  });
}

/// Lê um arquivo .fichabackup (v1 ou v2) e devolve as entradas conferidas.
Future<List<EntradaBackup>> abrirBackup(Uint8List dados, {String? senha}) async {
  switch (tipoDoBackup(dados)) {
    case 2:
      if (senha == null || senha.isEmpty) throw const BackupInvalido('Informe a senha do backup.');
      return desempacotarBackup(await decifrarBackup(dados, senha));
    case 1:
      return desempacotarBackup(dados);
    default:
      throw const FormatException('Este arquivo não é um backup da Ficha de Treino.');
  }
}

/// Foto aceitável: nome no padrão, até 20 MiB, começa como JPEG (FF D8 FF).
bool fotoValida(EntradaBackup e) =>
    e.nome.startsWith('fotos/') &&
    e.bytes.length >= 3 &&
    e.bytes.length <= tamanhoMaximoFoto &&
    e.bytes[0] == 0xFF &&
    e.bytes[1] == 0xD8 &&
    e.bytes[2] == 0xFF;

/// Chaves de `ia_ajustes` que são credenciais e nunca entram/saem de um backup.
const sqlRemoverCredenciais = "DELETE FROM ia_ajustes WHERE chave IN ('ia_token','ponte_token') "
    "OR chave LIKE '%token%' OR chave LIKE '%segredo%' OR chave LIKE '%chave%' OR chave LIKE '%senha%'";

/// Troca o arquivo [destino] pelos [novos] bytes com rollback: se [reabrir] falhar, o arquivo
/// anterior volta ao lugar e [desfazer] é chamado. Separado para ser testável sem SQLite.
Future<void> trocarComRollback({
  required String destino,
  required List<int> novos,
  required Future<void> Function() fechar,
  required Future<void> Function() reabrir,
  Future<void> Function()? desfazer,
}) async {
  await fechar();
  final atual = File(destino);
  final copia = File('$destino.antes-restauracao');
  final tinhaAtual = await atual.exists();
  if (tinhaAtual) await atual.copy(copia.path);
  final novo = File('$destino.restaurando');
  await novo.writeAsBytes(novos, flush: true);
  Future<void> limparAuxiliares() async {
    for (final sufixo in const ['-wal', '-shm', '-journal']) {
      final f = File('$destino$sufixo');
      if (await f.exists()) await f.delete();
    }
  }

  await limparAuxiliares();
  await novo.rename(destino);
  try {
    await reabrir();
  } catch (_) {
    try {
      await fechar();
    } catch (_) {}
    await limparAuxiliares();
    if (tinhaAtual) {
      await copia.copy(destino);
    } else if (await atual.exists()) {
      await atual.delete();
    }
    if (desfazer != null) await desfazer();
    try {
      await reabrir();
    } catch (_) {}
    throw const BackupInvalido('O banco do backup não abriu neste aparelho. Nada foi alterado.');
  }
}

class Backup {
  Backup._();
  static final instancia = Backup._();

  /// Ponto de teste: força falha depois de trocar o arquivo (verifica o rollback).
  static Future<void> Function()? falhaAposTroca;

  Future<Directory> _temporaria() async {
    final dir = Directory(join(await getDatabasesPath(), 'backup_tmp'));
    if (!await dir.exists()) await dir.create(recursive: true);
    return dir;
  }

  /// Apaga sobras (backups exportados, cópias claras). Chamar ao iniciar o app e após compartilhar.
  Future<void> limparTemporarios() async {
    try {
      final dir = Directory(join(await getDatabasesPath(), 'backup_tmp'));
      if (!await dir.exists()) return;
      await for (final f in dir.list()) {
        try {
          await f.delete(recursive: true);
        } catch (_) {}
      }
    } catch (_) {}
  }

  Future<int> _contar(Database db, String tabela) async {
    try {
      return Sqflite.firstIntValue(
            await db.rawQuery('SELECT COUNT(*) FROM $tabela'),
          ) ??
          0;
    } catch (_) {
      return 0;
    }
  }

  /// Remove credenciais de um arquivo SQLite (cópia), compacta e devolve os bytes.
  Future<List<int>> _semCredenciais(File arquivo) async {
    final db = await openDatabase(arquivo.path, singleInstance: false);
    try {
      final ajustes = await db.rawQuery(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='ia_ajustes'");
      if (ajustes.isNotEmpty) {
        await db.execute('PRAGMA secure_delete = ON');
        await db.execute(sqlRemoverCredenciais);
        // Não reativar permissões nem restaurar envios de chat de uma cópia antiga.
        await db.execute("DELETE FROM ia_ajustes WHERE chave IN ('ia_consent_historico', "
            "'ia_compartilhar_medidas','ia_consent_restricoes','ia_auto','ia_config_pendente', "
            "'ia_revogacao_confirmada') OR chave LIKE 'chat_envio_%'");
      }
      await db.execute('VACUUM');
    } finally {
      await db.close();
    }
    return arquivo.readAsBytes();
  }

  /// Cria o arquivo de backup CRIPTOGRAFADO (v2) e devolve o caminho dele.
  Future<File> criar({required String senha, DateTime? agora}) async {
    if (senha.length < senhaMinima) {
      throw const BackupInvalido('A senha do backup precisa de pelo menos $senhaMinima caracteres.');
    }
    final banco = Banco.instancia;
    final db = await banco.database;
    await limparTemporarios();
    final tmp = await _temporaria();
    final copia = File(join(tmp.path, 'copia.db'));
    if (await copia.exists()) await copia.delete();

    // Cópia consistente mesmo com o app gravando (SQLite 3.27+).
    List<int> bytesBanco;
    try {
      try {
        await db.execute('VACUUM INTO ?', [copia.path]);
      } catch (_) {
        throw const BackupInvalido('Não foi possível criar uma cópia consistente. Confira o espaço disponível e a versão do SQLite.');
      }
      bytesBanco = await _semCredenciais(copia);
    } finally {
      if (await copia.exists()) await copia.delete();
    }

    final fotos = <EntradaBackup>[];
    final pasta = await banco.pastaFotos();
    await for (final f in pasta.list()) {
      final nome = basename(f.path);
      if (f is File && RegExp(r'^foto_[0-9a-f]{32}\.jpg$').hasMatch(nome)) {
        fotos.add(EntradaBackup('fotos/$nome', await f.readAsBytes()));
      }
    }

    final quando = agora ?? DateTime.now();
    final versaoBanco =
        (await db.rawQuery('PRAGMA user_version')).first['user_version'];
    final manifesto = {
      'app': 'ficha-treino',
      'versao': 1,
      'criadoEm': quando.millisecondsSinceEpoch,
      'versaoBanco': versaoBanco,
      'treinos': await _contar(db, 'resultados'),
      'fichas': await _contar(db, 'fichas'),
      'medidas': await _contar(db, 'medidas'),
      'fotos': fotos.length,
      'ultimoTreinoMs': await banco.ultimoTreinoMs(),
    };
    final claro = empacotarBackup([
      EntradaBackup('manifesto.json', utf8.encode(jsonEncode(manifesto))),
      EntradaBackup('banco.db', bytesBanco),
      ...fotos,
    ]);
    // Confere o próprio contêiner antes de cifrar.
    desempacotarBackup(claro);
    final dados = await cifrarBackup(claro, senha, criadoEm: quando.millisecondsSinceEpoch);

    final d = quando;
    String dois(int n) => n.toString().padLeft(2, '0');
    final arquivo = File(join(
      tmp.path,
      'ficha_backup_${d.year}-${dois(d.month)}-${dois(d.day)}_${dois(d.hour)}${dois(d.minute)}.fichabackup',
    ));
    await arquivo.writeAsBytes(dados, flush: true);
    return arquivo;
  }

  /// 1 (antigo, sem senha) ou 2 (criptografado). 0 = não é backup.
  Future<int> tipo(String caminho) async {
    final f = await File(caminho).open();
    try {
      return tipoDoBackup(await f.read(16));
    } finally {
      await f.close();
    }
  }

  /// Lê e confere um backup sem alterar nada. Use para mostrar o resumo.
  /// O manifesto devolvido traz `criptografado: true|false`.
  Future<Json> conferir(String caminho, {String? senha}) async {
    final dados = await File(caminho).readAsBytes();
    final entradas = await abrirBackup(dados, senha: senha);
    final m = manifestoDoBackup(entradas);
    await _bancoLimpo(entradas);
    return {...m, 'criptografado': tipoDoBackup(dados) == 2};
  }

  /// Valida o banco do backup e devolve os bytes SEM credenciais.
  Future<List<int>> _bancoLimpo(List<EntradaBackup> entradas) async {
    final tmp = await _temporaria();
    final arquivo = File(join(tmp.path, 'conferencia.db'));
    await arquivo.writeAsBytes(
      entradas.firstWhere((e) => e.nome == 'banco.db').bytes,
      flush: true,
    );
    Database? db;
    try {
      db = await openDatabase(arquivo.path, singleInstance: false);
      final versao =
          (await db.rawQuery('PRAGMA user_version')).first['user_version'] as int;
      if (versao < 1 || versao > _versaoMaximaBanco) {
        throw FormatException(
          'Backup de uma versão do app ($versao) que esta não conhece. '
          'Atualize o app antes de restaurar.',
        );
      }
      final tabelas = (await db.rawQuery(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      ))
          .map((l) => l['name'])
          .toSet();
      for (final t in const ['fichas', 'resultados', 'configuracao']) {
        if (!tabelas.contains(t)) {
          throw FormatException('Backup sem a tabela $t.');
        }
      }
      final ok = (await db.rawQuery('PRAGMA integrity_check')).first.values.first;
      if (ok != 'ok') throw const FormatException('Banco do backup danificado.');
      await db.close();
      db = null;
      return await _semCredenciais(arquivo);
    } finally {
      await db?.close();
      if (await arquivo.exists()) await arquivo.delete();
    }
  }

  /// Substitui o banco pelo do backup e acrescenta as fotos.
  /// O banco anterior fica salvo em ficha_treino.db.antes-restauracao; se o novo
  /// não abrir, o anterior volta sozinho.
  Future<Json> restaurar(String caminho, {String? senha}) async {
    final dados = await File(caminho).readAsBytes();
    final entradas = await abrirBackup(dados, senha: senha);
    final manifesto = manifestoDoBackup(entradas);
    final bancoLimpo = await _bancoLimpo(entradas);
    final fotosValidas = entradas.where((e) => e.nome.startsWith('fotos/')).where(fotoValida).toList();

    final banco = Banco.instancia;
    final destino = await banco.caminhoBanco();
    // Grave antes de trocar o banco. Uma colisão com conteúdo diferente cancela a operação.
    final pasta = await banco.pastaFotos();
    final novas = <File>[];
    var fotos = 0;
    try {
      for (final e in fotosValidas) {
        final f = File(join(pasta.path, e.nome.substring('fotos/'.length)));
        if (await f.exists()) {
          final atual = await f.readAsBytes();
          if (atual.length != e.bytes.length) throw const BackupInvalido('Foto em conflito.');
          for (var i = 0; i < atual.length; i++) {
            if (atual[i] != e.bytes[i]) throw const BackupInvalido('Foto em conflito.');
          }
          continue;
        }
        await f.create(exclusive: true);
        novas.add(f);
        await f.writeAsBytes(e.bytes, flush: true);
        fotos++;
      }
      await trocarComRollback(
        destino: destino,
        novos: bancoLimpo,
        fechar: banco.fecharParaRestaurar,
        reabrir: () async {
          final db = await banco.database;
          await db.rawQuery('SELECT COUNT(*) FROM fichas');
          final falha = falhaAposTroca;
          if (falha != null) await falha();
        },
      );
    } catch (_) {
      for (final f in novas) {
        if (await f.exists()) await f.delete();
      }
      rethrow;
    }
    return {
      ...manifesto,
      'fotosRestauradas': fotos,
      'fotosIgnoradas': entradas.where((e) => e.nome.startsWith('fotos/')).length - fotosValidas.length,
      'criptografado': tipoDoBackup(dados) == 2,
    };
  }
}
