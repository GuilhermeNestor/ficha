// Substituto de teste do pacote sqflite, falando com o SQLite REAL
// (libsqlite3) por FFI. Só implementa o que o banco.dart usa.
import 'dart:convert';
import 'dart:ffi';
import 'dart:io';
import 'dart:typed_data';

enum ConflictAlgorithm { rollback, abort, fail, ignore, replace }

final _libc = DynamicLibrary.process();
final Pointer<Void> Function(int) _malloc =
    _libc.lookupFunction<Pointer<Void> Function(IntPtr), Pointer<Void> Function(int)>('malloc');
final void Function(Pointer<Void>) _free =
    _libc.lookupFunction<Void Function(Pointer<Void>), void Function(Pointer<Void>)>('free');

final _sl = DynamicLibrary.open('libsqlite3.so.0');

final int Function(Pointer<Uint8>, Pointer<Pointer<Void>>, int, Pointer<Void>) _open =
    _sl.lookupFunction<Int32 Function(Pointer<Uint8>, Pointer<Pointer<Void>>, Int32, Pointer<Void>),
        int Function(Pointer<Uint8>, Pointer<Pointer<Void>>, int, Pointer<Void>)>('sqlite3_open_v2');
final int Function(Pointer<Void>) _close =
    _sl.lookupFunction<Int32 Function(Pointer<Void>), int Function(Pointer<Void>)>('sqlite3_close');
final int Function(Pointer<Void>, Pointer<Uint8>, int, Pointer<Pointer<Void>>, Pointer<Pointer<Void>>) _prepare =
    _sl.lookupFunction<
        Int32 Function(Pointer<Void>, Pointer<Uint8>, Int32, Pointer<Pointer<Void>>, Pointer<Pointer<Void>>),
        int Function(Pointer<Void>, Pointer<Uint8>, int, Pointer<Pointer<Void>>, Pointer<Pointer<Void>>)>('sqlite3_prepare_v2');
final int Function(Pointer<Void>) _step =
    _sl.lookupFunction<Int32 Function(Pointer<Void>), int Function(Pointer<Void>)>('sqlite3_step');
final int Function(Pointer<Void>) _finalize =
    _sl.lookupFunction<Int32 Function(Pointer<Void>), int Function(Pointer<Void>)>('sqlite3_finalize');
final int Function(Pointer<Void>, int) _bindNull =
    _sl.lookupFunction<Int32 Function(Pointer<Void>, Int32), int Function(Pointer<Void>, int)>('sqlite3_bind_null');
final int Function(Pointer<Void>, int, int) _bindInt =
    _sl.lookupFunction<Int32 Function(Pointer<Void>, Int32, Int64), int Function(Pointer<Void>, int, int)>('sqlite3_bind_int64');
final int Function(Pointer<Void>, int, double) _bindDouble =
    _sl.lookupFunction<Int32 Function(Pointer<Void>, Int32, Double), int Function(Pointer<Void>, int, double)>('sqlite3_bind_double');
final int Function(Pointer<Void>, int, Pointer<Uint8>, int, Pointer<Void>) _bindText =
    _sl.lookupFunction<Int32 Function(Pointer<Void>, Int32, Pointer<Uint8>, Int32, Pointer<Void>),
        int Function(Pointer<Void>, int, Pointer<Uint8>, int, Pointer<Void>)>('sqlite3_bind_text');
final int Function(Pointer<Void>) _colCount =
    _sl.lookupFunction<Int32 Function(Pointer<Void>), int Function(Pointer<Void>)>('sqlite3_column_count');
final int Function(Pointer<Void>, int) _colType =
    _sl.lookupFunction<Int32 Function(Pointer<Void>, Int32), int Function(Pointer<Void>, int)>('sqlite3_column_type');
final int Function(Pointer<Void>, int) _colInt =
    _sl.lookupFunction<Int64 Function(Pointer<Void>, Int32), int Function(Pointer<Void>, int)>('sqlite3_column_int64');
final double Function(Pointer<Void>, int) _colDouble =
    _sl.lookupFunction<Double Function(Pointer<Void>, Int32), double Function(Pointer<Void>, int)>('sqlite3_column_double');
final Pointer<Uint8> Function(Pointer<Void>, int) _colText =
    _sl.lookupFunction<Pointer<Uint8> Function(Pointer<Void>, Int32), Pointer<Uint8> Function(Pointer<Void>, int)>('sqlite3_column_text');
final int Function(Pointer<Void>, int) _colBytes =
    _sl.lookupFunction<Int32 Function(Pointer<Void>, Int32), int Function(Pointer<Void>, int)>('sqlite3_column_bytes');
final Pointer<Uint8> Function(Pointer<Void>, int) _colName =
    _sl.lookupFunction<Pointer<Uint8> Function(Pointer<Void>, Int32), Pointer<Uint8> Function(Pointer<Void>, int)>('sqlite3_column_name');
final Pointer<Uint8> Function(Pointer<Void>) _errmsg =
    _sl.lookupFunction<Pointer<Uint8> Function(Pointer<Void>), Pointer<Uint8> Function(Pointer<Void>)>('sqlite3_errmsg');
final int Function(Pointer<Void>) _changes =
    _sl.lookupFunction<Int32 Function(Pointer<Void>), int Function(Pointer<Void>)>('sqlite3_changes');
final int Function(Pointer<Void>) _lastRowid =
    _sl.lookupFunction<Int64 Function(Pointer<Void>), int Function(Pointer<Void>)>('sqlite3_last_insert_rowid');

Pointer<Uint8> _cstr(String s) {
  final b = utf8.encode(s);
  final p = _malloc(b.length + 1).cast<Uint8>();
  final v = p.asTypedList(b.length + 1);
  v.setAll(0, b);
  v[b.length] = 0;
  return p;
}

String _fromC(Pointer<Uint8> p, [int? n]) {
  if (p.address == 0) return '';
  var len = n ?? 0;
  if (n == null) {
    while (p[len] != 0) {
      len++;
    }
  }
  return utf8.decode(p.asTypedList(len), allowMalformed: true);
}

class DatabaseException implements Exception {
  DatabaseException(this.message);
  final String message;
  @override
  String toString() => 'DatabaseException($message)';
}

abstract class DatabaseExecutor {
  Future<void> execute(String sql, [List<Object?>? arguments]);
  Future<int> insert(String table, Map<String, Object?> values,
      {String? nullColumnHack, ConflictAlgorithm? conflictAlgorithm});
  Future<List<Map<String, Object?>>> query(String table,
      {bool? distinct,
      List<String>? columns,
      String? where,
      List<Object?>? whereArgs,
      String? groupBy,
      String? having,
      String? orderBy,
      int? limit,
      int? offset});
  Future<List<Map<String, Object?>>> rawQuery(String sql, [List<Object?>? arguments]);
  Future<int> rawUpdate(String sql, [List<Object?>? arguments]);
  Future<int> update(String table, Map<String, Object?> values,
      {String? where, List<Object?>? whereArgs, ConflictAlgorithm? conflictAlgorithm});
  Future<int> delete(String table, {String? where, List<Object?>? whereArgs});
}

abstract class Transaction implements DatabaseExecutor {}

abstract class Database implements DatabaseExecutor {
  String get path;
  Future<T> transaction<T>(Future<T> Function(Transaction txn) action, {bool? exclusive});
  Future<void> close();
}

class _Db implements Database, Transaction {
  _Db(this._h, [this.path = '']);
  @override
  final String path;
  final Pointer<Void> _h;

  List<Map<String, Object?>> _run(String sql, List<Object?>? args) {
    final sp = _cstr(sql);
    final pp = _malloc(8).cast<Pointer<Void>>();
    final rc = _prepare(_h, sp, -1, pp, Pointer.fromAddress(0));
    final stmt = pp.value;
    _free(pp.cast());
    _free(sp.cast());
    if (rc != 0) {
      throw DatabaseException('${_fromC(_errmsg(_h))} [$sql]');
    }
    final temp = <Pointer<Uint8>>[];
    try {
      final a = args ?? const [];
      for (var i = 0; i < a.length; i++) {
        final v = a[i];
        final idx = i + 1;
        if (v == null) {
          _bindNull(stmt, idx);
        } else if (v is bool) {
          _bindInt(stmt, idx, v ? 1 : 0);
        } else if (v is int) {
          _bindInt(stmt, idx, v);
        } else if (v is double) {
          _bindDouble(stmt, idx, v);
        } else {
          final b = utf8.encode(v.toString());
          final p = _malloc(b.length + 1).cast<Uint8>();
          p.asTypedList(b.length + 1).setAll(0, [...b, 0]);
          temp.add(p);
          // SQLITE_TRANSIENT = -1
          _bindText(stmt, idx, p, b.length, Pointer.fromAddress(-1));
        }
      }
      final linhas = <Map<String, Object?>>[];
      final n = _colCount(stmt);
      while (true) {
        final r = _step(stmt);
        if (r == 100) {
          final m = <String, Object?>{};
          for (var c = 0; c < n; c++) {
            final nome = _fromC(_colName(stmt, c));
            switch (_colType(stmt, c)) {
              case 1:
                m[nome] = _colInt(stmt, c);
              case 2:
                m[nome] = _colDouble(stmt, c);
              case 3:
                m[nome] = _fromC(_colText(stmt, c), _colBytes(stmt, c));
              case 4:
                m[nome] = Uint8List(0);
              default:
                m[nome] = null;
            }
          }
          linhas.add(m);
        } else if (r == 101) {
          break;
        } else {
          throw DatabaseException('${_fromC(_errmsg(_h))} [$sql]');
        }
      }
      return linhas;
    } finally {
      _finalize(stmt);
      for (final p in temp) {
        _free(p.cast());
      }
    }
  }

  @override
  Future<void> execute(String sql, [List<Object?>? arguments]) async {
    _run(sql, arguments);
  }

  String _conflito(ConflictAlgorithm? c) => switch (c) {
        ConflictAlgorithm.replace => ' OR REPLACE',
        ConflictAlgorithm.ignore => ' OR IGNORE',
        ConflictAlgorithm.abort => ' OR ABORT',
        ConflictAlgorithm.fail => ' OR FAIL',
        ConflictAlgorithm.rollback => ' OR ROLLBACK',
        null => '',
      };

  @override
  Future<int> insert(String table, Map<String, Object?> values,
      {String? nullColumnHack, ConflictAlgorithm? conflictAlgorithm}) async {
    final cols = values.keys.toList();
    _run(
      'INSERT${_conflito(conflictAlgorithm)} INTO $table (${cols.join(',')}) '
      'VALUES (${List.filled(cols.length, '?').join(',')})',
      [for (final c in cols) values[c]],
    );
    return _lastRowid(_h);
  }

  @override
  Future<List<Map<String, Object?>>> query(String table,
      {bool? distinct,
      List<String>? columns,
      String? where,
      List<Object?>? whereArgs,
      String? groupBy,
      String? having,
      String? orderBy,
      int? limit,
      int? offset}) async {
    final sb = StringBuffer('SELECT ${distinct == true ? 'DISTINCT ' : ''}'
        '${columns == null ? '*' : columns.join(',')} FROM $table');
    if (where != null) sb.write(' WHERE $where');
    if (groupBy != null) sb.write(' GROUP BY $groupBy');
    if (having != null) sb.write(' HAVING $having');
    if (orderBy != null) sb.write(' ORDER BY $orderBy');
    if (limit != null) sb.write(' LIMIT $limit');
    if (offset != null) sb.write(' OFFSET $offset');
    return _run(sb.toString(), whereArgs);
  }

  @override
  Future<List<Map<String, Object?>>> rawQuery(String sql, [List<Object?>? arguments]) async =>
      _run(sql, arguments);

  @override
  Future<int> rawUpdate(String sql, [List<Object?>? arguments]) async {
    _run(sql, arguments);
    return _changes(_h);
  }

  @override
  Future<int> update(String table, Map<String, Object?> values,
      {String? where, List<Object?>? whereArgs, ConflictAlgorithm? conflictAlgorithm}) async {
    final cols = values.keys.toList();
    _run(
      'UPDATE${_conflito(conflictAlgorithm)} $table SET ${cols.map((c) => '$c = ?').join(', ')}'
      '${where == null ? '' : ' WHERE $where'}',
      [for (final c in cols) values[c], ...?whereArgs],
    );
    return _changes(_h);
  }

  @override
  Future<int> delete(String table, {String? where, List<Object?>? whereArgs}) async {
    _run('DELETE FROM $table${where == null ? '' : ' WHERE $where'}', whereArgs);
    return _changes(_h);
  }

  bool _emTransacao = false;

  @override
  Future<T> transaction<T>(Future<T> Function(Transaction txn) action, {bool? exclusive}) async {
    if (_emTransacao) throw StateError('transação aninhada');
    _emTransacao = true;
    _run('BEGIN', null);
    try {
      final r = await action(this);
      _run('COMMIT', null);
      return r;
    } catch (_) {
      _run('ROLLBACK', null);
      rethrow;
    } finally {
      _emTransacao = false;
    }
  }

  @override
  Future<void> close() async {
    _close(_h);
  }
}

typedef OnDatabaseCreateFn = Future<void> Function(Database db, int version);
typedef OnDatabaseVersionChangeFn = Future<void> Function(Database db, int oldVersion, int newVersion);

Future<String> getDatabasesPath() async => Platform.environment['DBDIR']!;

Future<Database> openDatabase(String path,
    {int? version, OnDatabaseCreateFn? onCreate, OnDatabaseVersionChangeFn? onUpgrade}) async {
  final cp = _cstr(path);
  final pp = _malloc(8).cast<Pointer<Void>>();
  // READWRITE | CREATE
  final rc = _open(cp, pp, 6, Pointer.fromAddress(0));
  final h = pp.value;
  _free(pp.cast());
  _free(cp.cast());
  if (rc != 0) throw DatabaseException('não abriu ($rc)');
  final db = _Db(h, path);
  final atual = (await db.rawQuery('PRAGMA user_version')).first['user_version'] as int;
  if (version != null && atual != version) {
    if (atual == 0) {
      await db.transaction((t) async {
        await onCreate?.call(db, version);
      });
    } else if (atual < version) {
      await db.transaction((t) async {
        await onUpgrade?.call(db, atual, version);
      });
    } else {
      throw DatabaseException('downgrade $atual -> $version');
    }
    await db.execute('PRAGMA user_version = $version');
  }
  return db;
}

class Sqflite {
  static int? firstIntValue(List<Map<String, Object?>> list) {
    if (list.isEmpty || list.first.isEmpty) return null;
    final v = list.first.values.first;
    return v is int ? v : null;
  }
}
