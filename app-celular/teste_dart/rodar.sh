#!/bin/sh
# Roda uma verificação Dart com o sqflite de teste (SQLite real via FFI), sem Flutter.
# Uso: ./rodar.sh tool/verificar_banco.dart vazio      (precisa do Dart SDK no PATH e de libsqlite3.so.0: Linux)
# O mapa de pacotes é gerado num ARQUIVO TEMPORÁRIO (antes reescrevia teste_dart/packages.json, que é versionado).
# No Windows o SQLite real é testado por `flutter test` (test/banco_real_test.dart, sqflite_common_ffi).
AQUI=$(cd "$(dirname "$0")" && pwd)
APP=$(cd "$AQUI/.." && pwd)
# Dart no Windows (Git Bash) precisa de caminho C:/...; no Linux cygpath não existe.
if command -v cygpath >/dev/null 2>&1; then
  AQUI_URI="/$(cygpath -m "$AQUI")"; APP_URI="/$(cygpath -m "$APP")"
else
  AQUI_URI="$AQUI"; APP_URI="$APP"
fi
PACOTES=$(mktemp)
trap 'rm -f "$PACOTES"' EXIT
cat > "$PACOTES" <<JSON
{"configVersion":2,"packages":[
{"name":"sqflite","rootUri":"file://$AQUI_URI/sqflite","packageUri":"lib/","languageVersion":"3.9"},
{"name":"path","rootUri":"file://$AQUI_URI/path","packageUri":"lib/","languageVersion":"3.9"},
{"name":"appcel","rootUri":"file://$APP_URI","packageUri":"lib/","languageVersion":"3.9"}
]}
JSON
export DBDIR=${DBDIR:-$(mktemp -d)}
export TZ=${TZ:-UTC}
dart --packages="$PACOTES" "$@"
