// Backup completo do celular: banco SQLite (fichas, histórico, medidas,
// perfil, IA) e fotos de evolução, num único arquivo .fichabackup.
//
// Formato (versão 1), sem dependências:
//   "FICHABACKUP 1\n"
//   para cada entrada: "<nome>\n<tamanho>\n<fnv1a32 hex>\n" + bytes
//   "FIM\n"
// Entradas: manifesto.json (obrigatório, primeiro), banco.db (obrigatório) e
// fotos/foto_<32 hex>.jpg. Cada entrada tem checksum: arquivo truncado ou
// corrompido é recusado antes de mexer em qualquer dado.
//
// Restaurar nunca apaga: o banco atual é copiado para
// ficha_treino.db.antes-restauracao e fotos existentes são mantidas.
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:path/path.dart';
import 'package:sqflite/sqflite.dart';

import 'banco.dart';

const _cabecalho = 'FICHABACKUP 1\n';
const _fim = 'FIM\n';
final _nomeEntrada = RegExp(r'^(manifesto\.json|banco\.db|fotos/foto_[0-9a-f]{32}\.jpg)$');
const _versaoMaximaBanco = 6;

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

class Backup {
  Backup._();
  static final instancia = Backup._();

  Future<Directory> _temporaria() async {
    final dir = Directory(join(await getDatabasesPath(), 'backup_tmp'));
    if (!await dir.exists()) await dir.create(recursive: true);
    return dir;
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

  /// Cria o arquivo de backup e devolve o caminho dele.
  Future<File> criar({DateTime? agora}) async {
    final banco = Banco.instancia;
    final db = await banco.database;
    final tmp = await _temporaria();
    final copia = File(join(tmp.path, 'copia.db'));
    if (await copia.exists()) await copia.delete();

    // Cópia consistente mesmo com o app gravando (SQLite 3.27+).
    // Em aparelhos antigos, consolida o WAL e copia o arquivo.
    List<int> bytesBanco;
    try {
      await db.execute('VACUUM INTO ?', [copia.path]);
      bytesBanco = await copia.readAsBytes();
      await copia.delete();
    } catch (_) {
      try {
        await db.rawQuery('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch (_) {}
      bytesBanco = await File(await banco.caminhoBanco()).readAsBytes();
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
    final dados = empacotarBackup([
      EntradaBackup('manifesto.json', utf8.encode(jsonEncode(manifesto))),
      EntradaBackup('banco.db', bytesBanco),
      ...fotos,
    ]);
    // Confere o próprio arquivo antes de entregar.
    desempacotarBackup(dados);

    final d = quando;
    String dois(int n) => n.toString().padLeft(2, '0');
    final arquivo = File(join(
      tmp.path,
      'ficha_backup_${d.year}-${dois(d.month)}-${dois(d.day)}_${dois(d.hour)}${dois(d.minute)}.fichabackup',
    ));
    await arquivo.writeAsBytes(dados, flush: true);
    return arquivo;
  }

  /// Lê e confere um backup sem alterar nada. Use para mostrar o resumo.
  Future<Json> conferir(String caminho) async {
    final entradas = desempacotarBackup(await File(caminho).readAsBytes());
    final m = manifestoDoBackup(entradas);
    await _validarBanco(entradas);
    return m;
  }

  Future<void> _validarBanco(List<EntradaBackup> entradas) async {
    final tmp = await _temporaria();
    final arquivo = File(join(tmp.path, 'conferencia.db'));
    await arquivo.writeAsBytes(
      entradas.firstWhere((e) => e.nome == 'banco.db').bytes,
      flush: true,
    );
    Database? db;
    try {
      db = await openDatabase(arquivo.path);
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
    } finally {
      await db?.close();
      if (await arquivo.exists()) await arquivo.delete();
    }
  }

  /// Substitui o banco pelo do backup e acrescenta as fotos.
  /// O banco anterior fica salvo em ficha_treino.db.antes-restauracao.
  Future<Json> restaurar(String caminho) async {
    final entradas = desempacotarBackup(await File(caminho).readAsBytes());
    final manifesto = manifestoDoBackup(entradas);
    await _validarBanco(entradas);

    final banco = Banco.instancia;
    final destino = await banco.caminhoBanco();
    await banco.fecharParaRestaurar();

    final atual = File(destino);
    if (await atual.exists()) {
      await atual.copy('$destino.antes-restauracao');
    }
    final novo = File('$destino.restaurando');
    await novo.writeAsBytes(
      entradas.firstWhere((e) => e.nome == 'banco.db').bytes,
      flush: true,
    );
    for (final sufixo in const ['-wal', '-shm', '-journal']) {
      final f = File('$destino$sufixo');
      if (await f.exists()) await f.delete();
    }
    await novo.rename(destino);

    final pasta = await banco.pastaFotos();
    var fotos = 0;
    for (final e in entradas.where((e) => e.nome.startsWith('fotos/'))) {
      final f = File(join(pasta.path, e.nome.substring('fotos/'.length)));
      if (!await f.exists()) {
        await f.writeAsBytes(e.bytes, flush: true);
        fotos++;
      }
    }
    // Reabre já, para rodar migrações e falhar aqui (não na próxima tela).
    await banco.database;
    return {...manifesto, 'fotosRestauradas': fotos};
  }
}
