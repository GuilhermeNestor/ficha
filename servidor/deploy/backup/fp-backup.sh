#!/usr/bin/env bash
# Backup diário do servidor FP (SEGURANCA.md §3.8). Roda na EC2 como root (fp-backup.service).
# Saída: /var/backups/fp/fp-<AAAAMMDDTHHMMZ>.tar.zst.age, criptografado com age para a CHAVE PÚBLICA em
# /etc/fp/backup-destinatario.txt. A chave privada NUNCA está na EC2: quem invadir a EC2 não lê backups.
# A máquina admin puxa os arquivos pelo Tailscale (fp-puxar-backup.sh). Sessões do Hermes ficam FORA.
set -euo pipefail
umask 077
DESTINO=${FP_BACKUP_DESTINO:-/var/backups/fp}
DADOS=${FP_DADOS:-/opt/fp/dados}
DEST_AGE=${FP_BACKUP_DESTINATARIO:-/etc/fp/backup-destinatario.txt}
HERMES_CFG=${FP_HERMES_CFG:-/var/lib/fp-hermes/.hermes/config.yaml}
RETER_DIAS=${FP_BACKUP_RETER_DIAS:-7}
for c in age zstd node tar sha256sum; do command -v "$c" >/dev/null || { echo "falta $c"; exit 1; }; done
[ -s "$DEST_AGE" ] || { echo "sem destinatário age em $DEST_AGE"; exit 1; }
grep -qE '^age1[0-9a-z]{58}$' "$DEST_AGE" || { echo "destinatário age inválido"; exit 1; }

TS=$(date -u +%Y%m%dT%H%MZ)
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/fp/dados" "$TMP/fp/etc" "$DESTINO"

# Cópias consistentes dos SQLite (VACUUM INTO, leitura só).
copiar_sqlite() {
  node -e '
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1], { readOnly: true });
    db.prepare("VACUUM INTO ?").run(process.argv[2]); db.close();' "$1" "$2"
}
for db in historico.sqlite tokens.sqlite; do
  [ -s "$DADOS/$db" ] || { echo "Banco obrigatório ausente: $db"; exit 1; }
  copiar_sqlite "$DADOS/$db" "$TMP/fp/dados/$db"
done
find "$DADOS" -maxdepth 1 -name '*.json' -exec cp -p {} "$TMP/fp/dados/" \;
cp -p /etc/fp/*.conf "$TMP/fp/etc/" 2>/dev/null || true
[ -f /etc/fp/agenda.header ] && cp -p /etc/fp/agenda.header "$TMP/fp/etc/"
[ -f "$HERMES_CFG" ] && cp -p "$HERMES_CFG" "$TMP/fp/etc/hermes-config.yaml"
( cd "$TMP/fp" && find . -type f ! -name MANIFEST.sha256 -print0 | sort -z | xargs -0 sha256sum > MANIFEST.sha256 )

SAIDA="$DESTINO/fp-$TS.tar.zst.age"
tar -C "$TMP" -cf - fp | zstd -q -19 | age -R "$DEST_AGE" > "$SAIDA.parcial"
[ -s "$SAIDA.parcial" ] || { echo "backup vazio"; exit 1; }
mv "$SAIDA.parcial" "$SAIDA"
chgrp fp-backup "$SAIDA" 2>/dev/null && chmod 0640 "$SAIDA"
sha256sum "$SAIDA" | sed "s#$DESTINO/##" > "$SAIDA.sha256"
chgrp fp-backup "$SAIDA.sha256" 2>/dev/null && chmod 0640 "$SAIDA.sha256"
find "$DESTINO" -maxdepth 1 -name 'fp-*.tar.zst.age*' -mtime +"$RETER_DIAS" -delete
echo "backup ok: $(basename "$SAIDA") ($(stat -c %s "$SAIDA") bytes)"
