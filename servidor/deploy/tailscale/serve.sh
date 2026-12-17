#!/usr/bin/env bash
# Publica a API do FP SÓ no tailnet (HTTPS com certificado *.ts.net) -> 127.0.0.1:8080.
# Nunca expor a socket interna nem o Hermes; sem Funnel e sem exit node. Rode como root na EC2.
set -euo pipefail
command -v tailscale >/dev/null || { echo "tailscale não instalado"; exit 1; }
tailscale status --json | grep -q '"tag:fp-servidor"' || { echo "o nó não tem tag:fp-servidor"; exit 1; }
ss -ltn | grep -q '127.0.0.1:8080 ' || { echo "fp.service não está em 127.0.0.1:8080"; exit 1; }
tailscale funnel reset 2>/dev/null || true
tailscale serve reset
tailscale serve --bg --https=443 http://127.0.0.1:8080
tailscale serve status
if tailscale funnel status 2>/dev/null | grep -qi 'funnel on'; then echo "ERRO: Funnel ativo"; exit 1; fi
echo "OK. Teste no celular (Tailscale ligado): https://$(tailscale status --json | sed -n 's/.*"DNSName": *"\([^"]*\)\.".*/\1/p' | head -1)/status"
