#!/usr/bin/env bash
# Roda na MÁQUINA ADMIN (tag:fp-admin). Puxa os backups criptografados da EC2 pelo Tailscale e aplica
# retenção local: 7 diários, 4 semanais (domingo), 6 mensais (dia 1). Não precisa da chave privada.
# Uso: fp-puxar-backup.sh [usuario@fp-servidor] [pasta-local]
set -euo pipefail
ORIGEM=${1:-admin@fp-servidor}
LOCAL=${2:-$HOME/fp-backups}
mkdir -p "$LOCAL"; chmod 700 "$LOCAL"
rsync -a --chmod=F600 -e "ssh -o BatchMode=yes" "$ORIGEM:/var/backups/fp/" "$LOCAL/"
( cd "$LOCAL" && for s in fp-*.sha256; do [ -e "$s" ] && sha256sum -c --quiet "$s"; done )
cd "$LOCAL"
mapfile -t todos < <(ls -1 fp-*.tar.zst.age 2>/dev/null | sort -r)
declare -A manter=()
for f in "${todos[@]:0:7}"; do manter[$f]=1; done
sem=0; mes=0
for f in "${todos[@]}"; do
  d=${f:3:8}; dt=$(date -d "${d:0:4}-${d:4:2}-${d:6:2}" +%u-%d)
  if [ "${dt%-*}" = 7 ] && [ $sem -lt 4 ]; then manter[$f]=1; sem=$((sem+1)); fi
  if [ "${dt#*-}" = 01 ] && [ $mes -lt 6 ]; then manter[$f]=1; mes=$((mes+1)); fi
done
for f in "${todos[@]}"; do [ -n "${manter[$f]:-}" ] || rm -f -- "$f" "$f.sha256"; done
echo "ok: ${#manter[@]} backup(s) mantido(s) em $LOCAL"
