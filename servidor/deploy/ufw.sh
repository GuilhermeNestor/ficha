#!/usr/bin/env bash
# Firewall local (SEGURANCA.md §3.11). O ACL do Tailscale é o controle primário; o UFW é a segunda camada.
# NÃO remove a regra de SSH público por conta própria: isso só acontece com --fechar-ssh-publico, depois
# de você CONFIRMAR que entrou por SSH pela VPN (tailscale0) numa sessão separada.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "rode como root"; exit 1; }
ufw --force default deny incoming
ufw --force default allow outgoing
ufw allow in on tailscale0 to any port 443 proto tcp comment 'FP via Tailscale Serve'
ufw allow in on tailscale0 to any port 22 proto tcp comment 'SSH admin via Tailscale'
if [ "${1:-}" = "--fechar-ssh-publico" ]; then
  echo "Você está conectado AGORA por SSH pelo endereço 100.x (Tailscale) em outra sessão e testou sudo nela?"
  read -r -p "Digite exatamente 'VALIDEI A VPN' para fechar o SSH público: " resp
  [ "$resp" = "VALIDEI A VPN" ] || { echo "cancelado"; exit 1; }
  ufw delete allow 22/tcp 2>/dev/null || true
  ufw delete allow OpenSSH 2>/dev/null || true
else
  ufw allow 22/tcp comment 'SSH publico TEMPORARIO (remova com --fechar-ssh-publico)'
fi
ufw --force enable
ufw status verbose
