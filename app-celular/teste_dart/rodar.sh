#!/bin/sh
# Roda uma verificação Dart com o sqflite de teste (SQLite real via FFI), sem Flutter.
# Uso: ./rodar.sh tool/verificar_banco.dart vazio      (precisa do Dart SDK no PATH)
AQUI=$(cd "$(dirname "$0")" && pwd)
APP=$(cd "$AQUI/.." && pwd)
cat > "$AQUI/packages.json" <<JSON
{"configVersion":2,"packages":[
{"name":"sqflite","rootUri":"file://$AQUI/sqflite","packageUri":"lib/","languageVersion":"3.9"},
{"name":"path","rootUri":"file://$AQUI/path","packageUri":"lib/","languageVersion":"3.9"},
{"name":"appcel","rootUri":"file://$APP","packageUri":"lib/","languageVersion":"3.9"}
]}
JSON
export DBDIR=${DBDIR:-$(mktemp -d)}
export TZ=${TZ:-UTC}
exec dart --packages="$AQUI/packages.json" "$@"
