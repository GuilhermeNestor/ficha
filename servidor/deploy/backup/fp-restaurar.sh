#!/usr/bin/env bash
# Restauração verificada (SEGURANCA.md §3.8). Roda como root no servidor de destino (o mesmo ou um novo).
#   fp-restaurar.sh BACKUP.tar.zst.age CHAVE_AGE [--aplicar]
# CHAVE_AGE: identidade privada copiada TEMPORARIAMENTE (ex.: /dev/shm/fp.key) e apagada ao fim.
# Sem --aplicar: só decifra e verifica (MANIFEST, integrity_check, sobe a API em portas temporárias e
# exige GET /status = 200). Com --aplicar: troca /opt/fp/dados com ROLLBACK automático se a API não subir.
set -euo pipefail
umask 077
ARQ=${1:?arquivo .age}; CHAVE=${2:?identidade age}; APLICAR=${3:-}
FP=${FP_RAIZ:-/opt/fp}
for c in age zstd node tar sha256sum curl; do command -v "$c" >/dev/null || { echo "falta $c"; exit 1; }; done
TMP=$(mktemp -d)
PID=""
limpar() { [ -n "$PID" ] && kill "$PID" 2>/dev/null || true; rm -rf "$TMP"; }
trap limpar EXIT

age -d -i "$CHAVE" "$ARQ" | zstd -dq | tar -C "$TMP" -xf -
( cd "$TMP/fp" && sha256sum -c --quiet MANIFEST.sha256 ) || { echo "MANIFEST não confere"; exit 1; }
for nome in historico.sqlite tokens.sqlite; do
  [ -s "$TMP/fp/dados/$nome" ] || { echo "Backup incompleto: $nome"; exit 1; }
done
for db in "$TMP"/fp/dados/*.sqlite; do
  node -e '
    const { DatabaseSync } = require("node:sqlite");
    const r = new DatabaseSync(process.argv[1], { readOnly: true }).prepare("PRAGMA integrity_check").get();
    if (Object.values(r)[0] !== "ok") { console.error("integrity_check falhou", process.argv[1]); process.exit(1); }' "$db"
done

# Prova de vida com os dados restaurados: cópia descartável + token temporário.
mkdir -p "$TMP/prova"; cp -a "$TMP/fp/dados/." "$TMP/prova/"
TOKEN=$(cd "$FP" && FP_ARQUIVO_TOKENS="$TMP/prova/tokens.sqlite" FP_TOKENS_PERMITIR_ROOT=1 node src/tokens.js criar --tipo app --usuario verificacao --rotulo restauracao 2>/dev/null)
P1=$(( 20000 + RANDOM % 20000 )); P2=$(( P1 + 1 ))
( cd "$FP" && env -i PATH="$PATH" HOST=127.0.0.1 PORT=$P1 PORT_INTERNA=$P2 HERMES_MODO=demo AGENDA_ATIVA=0 FP_TOKENS_LEGADO=0 \
  FP_ARQUIVO_TOKENS="$TMP/prova/tokens.sqlite" ARQUIVO_HISTORICO="$TMP/prova/historico.sqlite" \
  ARQUIVO_USO="$TMP/prova/uso.json" ARQUIVO_SNAPSHOTS="$TMP/prova/snapshots.json" ARQUIVO_CAIXA="$TMP/prova/caixa.json" \
  node src/index.js >/dev/null 2>&1 ) & PID=$!
ok=0; for _ in $(seq 1 50); do
  if curl -fsS -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$P1/status" >/dev/null 2>&1; then ok=1; break; fi; sleep 0.2
done
kill "$PID" 2>/dev/null || true; PID=""; unset TOKEN
[ $ok = 1 ] || { echo "a API não respondeu /status com os dados restaurados"; exit 1; }
echo "verificação ok: MANIFEST, integrity_check e /status"
[ "$APLICAR" = "--aplicar" ] || { echo "(nada aplicado; use --aplicar para trocar os dados)"; exit 0; }

ANTES="$FP/dados.antes-restauracao-$(date -u +%Y%m%dT%H%M%SZ)"
NOVO=$(mktemp -d "$FP/.dados-novos.XXXXXXXX")
[ ! -e "$ANTES" ] || exit 1
parado=0
reverter() {
  local rc=$?
  trap - EXIT INT TERM
  set +e
  if [ "$parado" = 1 ]; then
    if [ -d "$ANTES" ]; then
      systemctl stop fp.service
      if [ -e "$FP/dados" ]; then mv -T "$FP/dados" "$NOVO"; fi
      mv -T "$ANTES" "$FP/dados" || echo "Recupere manualmente $ANTES" >&2
    fi
    systemctl start fp.service || echo "Verifique fp.service" >&2
  fi
  limpar
  exit "$rc"
}
trap reverter EXIT
trap 'exit 1' INT TERM
cp -a "$TMP/fp/dados/." "$NOVO/"
chown -R fp:fp "$NOVO"
chmod 700 "$NOVO"
parado=1
systemctl stop fp.service
mv -T "$FP/dados" "$ANTES"
mv -T "$NOVO" "$FP/dados"
systemctl start fp.service
ok=0
for _ in $(seq 1 50); do
  curl -fsS http://127.0.0.1:8081/saude >/dev/null 2>&1 && { ok=1; break; }
  sleep 0.2
done
[ "$ok" = 1 ] || { echo "API não subiu: ROLLBACK"; exit 1; }
parado=0
ETC="/root/fp-restauracao-etc-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -m 700 "$ETC"; cp -a "$TMP/fp/etc/." "$ETC/"
echo "restaurado. Dados anteriores em $ANTES (apague depois de conferir)."
echo "Configs do backup (com segredos) em $ETC: compare com /etc/fp, copie o que faltar e apague a pasta."
