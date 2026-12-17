# Instalação e atualização na EC2 (Ubuntu LTS) — FP v4

Guia operacional de SEGURANCA.md §3.8–§3.11. **Nada aqui foi executado na EC2 de produção.**
Cada bloco termina com uma verificação; só siga quando ela passar. Comandos como root (`sudo -i`)
salvo indicação. `<...>` = preencher.

## 0. Antes de começar (máquina admin)

- MFA na conta AWS (root e IAM) e no provedor de login do Tailscale.
- Gere o par de chaves do backup **na máquina admin** (`age-keygen -o fp-backup.key`); guarde a
  chave privada offline (cofre de senhas + cópia em mídia). Só a linha `age1...` vai para a EC2.
- Tenha uma sessão SSH aberta na EC2 o tempo todo; não feche até o passo 6.

## 1. AWS

1. IMDSv2 obrigatório: `aws ec2 modify-instance-metadata-options --instance-id <id> --http-tokens required --http-put-response-hop-limit 1`.
   Verifique: `curl -s -m 2 http://169.254.169.254/latest/meta-data/` deve falhar (401) sem token.
2. Criptografia padrão de EBS na região: `aws ec2 enable-ebs-encryption-by-default`.
   Volume atual sem criptografia (`aws ec2 describe-volumes --query 'Volumes[].Encrypted'`): na janela de
   manutenção, snapshot → `copy-snapshot --encrypted` → novo volume → trocar o volume raiz (parar a instância). Pendente de decisão de data.
3. Acesso de emergência: papel da instância com `AmazonSSMManagedInstanceCore`; abra uma sessão
   `aws ssm start-session --target <id>` e confirme que funciona. **Sem isso não feche o SSH público.**

## 2. Usuários, pastas e permissões

```bash
adduser --system --group --home /opt/fp --shell /usr/sbin/nologin fp
adduser --system --group --home /var/lib/fp-hermes --shell /usr/sbin/nologin fp-hermes
addgroup --system fp-backup && usermod -aG fp-backup <usuario_admin>
install -d -o root -g root -m 0750 /etc/fp
install -d -o fp -g fp -m 0700 /opt/fp/dados
install -d -o fp-hermes -g fp-hermes -m 0700 /var/lib/fp-hermes
install -d -o root -g fp-backup -m 0750 /var/backups/fp
chown root:fp /etc/fp && chmod 0750 /etc/fp
# api.conf (do .env.example) 0640 root:fp ; hermes.conf e openrouter.conf 0640 root:fp-hermes
```
O código em `/opt/fp` fica `root:root 0755` (o serviço não consegue alterá-lo); só `dados/` é do `fp`.
Verifique: `sudo -u fp-hermes cat /etc/fp/api.conf` → "Permission denied".

## 3. API do FP (127.0.0.1:8080 e :8081)

1. Copie `servidor/` para `/opt/fp` (sem `dados/`, sem `.env`). Node LTS >= 22.13 oficial.
2. `cp deploy/ec2/etc/systemd/system/{fp,fp-hermes,agendar}.service deploy/ec2/etc/systemd/system/agendar.timer /etc/systemd/system/`
3. Tokens (aparecem uma vez; cole direto no destino):
   ```bash
   cd /opt/fp
   sudo -u fp node src/tokens.js importar-env --arquivo /etc/fp/api.conf   # migração dos legados
   sudo -u fp node src/tokens.js criar --tipo app --usuario <nome> --rotulo <aparelho>
   sudo -u fp node src/tokens.js criar --tipo mcp --usuario <nome>
   sudo -u fp node src/tokens.js criar --tipo agd --rotulo timer
   ```
   O token `agd` vai para `/etc/fp/agenda.header` (root:root 0600) numa linha:
   `Authorization: Bearer fpagd_...`. Use um editor (não `echo` com o token na linha de comando).
4. `systemctl daemon-reload && systemctl enable --now fp.service agendar.timer`
5. Verifique: `ss -ltnp | grep node` mostra só `127.0.0.1:8080` e `127.0.0.1:8081`;
   `curl -s 127.0.0.1:8081/saude` → `{"ok":true}`; `systemd-analyze security fp.service` (anote o valor; meta <= 3.0).
   Se o serviço morrer com SIGSYS/EPERM, anote a syscall (`journalctl -u fp`) e ajuste `SystemCallFilter`.
6. Depois de trocar o token no celular e no Hermes: `tokens.js listar` (último uso dos `leg...` parado) →
   `tokens.js revogar <leg...>` → em `api.conf` apague `API_TOKENS`, `AGENTE_TOKENS`, `AGENDA_SEGREDO`
   e defina `FP_TOKENS_LEGADO=0` → `systemctl restart fp`.

## 4. Hermes Agent (127.0.0.1:8642)

1. Instale a versão escolhida **fixada** como `fp-hermes` (`sudo -u fp-hermes -H ...`), com lock de dependências.
2. Copie `deploy/hermes/config.exemplo.yaml` para `/var/lib/fp-hermes/.hermes/config.yaml` (0600) e
   preencha o token `fpmcp_`. **A validar na versão instalada** (nomes de chave): `sudo -u fp-hermes -H hermes tools`
   deve listar nenhum toolset nativo para `api_server`; registre a saída no PROGRESSO.
3. `API_SERVER_KEY` (>= 256 bits: `openssl rand -base64 32`) em `/etc/fp/hermes.conf`; a mesma em
   `AGENTE_CHAVE` no `api.conf`. Chave do provedor só em `/etc/fp/openrouter.conf`, com **limite de gasto
   configurado no painel do provedor**.
4. `systemctl enable --now fp-hermes`. Verifique: `ss -ltnp | grep 8642` → só `127.0.0.1`;
   `sudo -u fp-hermes curl -s -m 2 169.254.169.254` falha; pedir no chat "rode o comando id" → o agente
   responde que não tem essa ferramenta.
5. `cp deploy/ec2/etc/logrotate.d/fp /etc/logrotate.d/fp` (logs do Hermes, 14 dias).

## 5. Tailscale (sem Funnel, sem Exit Node)

1. Repositório oficial do Tailscale; `apt install tailscale`.
2. No console: aplique `deploy/tailscale/acl.hujson` (remova a regra padrão `*:*`; a aba de testes deve passar).
   Gere uma auth key de uso único, pré-autorizada, com `tag:fp-servidor`.
3. `tailscale up --auth-key=<chave> --advertise-tags=tag:fp-servidor --ssh=false`
   Nome da máquina sem dado pessoal (vai para logs públicos de certificado).
4. No console, marque o celular com `tag:fp-celular` e a máquina admin com `tag:fp-admin`.
5. **Validação do SSH pela VPN (obrigatória):** da máquina admin, em OUTRA janela,
   `ssh <usuario_admin>@<ip-100.x-da-ec2>` e `sudo -v`. Só siga se funcionou.
6. `deploy/tailscale/serve.sh` (Serve 443 → 127.0.0.1:8080). No celular com Tailscale ligado, no app:
   URL `https://<maquina>.<tailnet>.ts.net`, token `fpapp_` → indicador "conectado".

## 6. Fechar a exposição pública (só depois do passo 5)

1. Caddy: `systemctl disable --now caddy`; confirme que o app continua funcionando pelo Tailscale por
   7 dias; então `apt purge caddy` e apague `/etc/caddy`. O hostname sslip.io deixa de responder.
2. Security Group: remova 80, 443 e 8080 em **IPv4 e IPv6** (`0.0.0.0/0` e `::/0`).
3. UFW: `deploy/ufw.sh` (mantém SSH público temporário). Verifique de fora (rede móvel, sem VPN):
   `nmap -Pn -p 22,80,443,8080,8081,8642 <ip-publico>` → só 22 aberto.
4. Com a sessão SSH pela VPN **e** uma sessão SSM testadas agora: remova a regra 22 do Security Group
   (IPv4 e IPv6) e rode `deploy/ufw.sh --fechar-ssh-publico` (pede confirmação digitada).
   Verifique: `nmap` de fora → nada aberto; `ssh` pelo 100.x continua funcionando.
5. Estado final do SG: nenhuma regra de entrada (UDP 41641 fica fechado por decisão; o WireGuard usa NAT traversal/DERP).

## 7. Sistema

- `apt install unattended-upgrades age zstd curl` ; `cp deploy/ec2/etc/apt/apt.conf.d/52fp-unattended /etc/apt/apt.conf.d/`
- `install -D -m 0644 deploy/ec2/etc/systemd/journald.conf.d/fp.conf /etc/systemd/journald.conf.d/fp.conf && systemctl restart systemd-journald`
- sshd: `PasswordAuthentication no`, `PermitRootLogin no`, `KbdInteractiveAuthentication no`.
- Mensal: `osv-scanner` no `pubspec.lock` do app, no lock do Hermes e no `package-lock.json` do relógio; Node LTS atualizado.

## 8. Backup do servidor (pull pela máquina admin)

1. Na EC2: a linha `age1...` em `/etc/fp/backup-destinatario.txt` (0644);
   `cp deploy/backup/fp-backup.{service,timer} /etc/systemd/system/ && systemctl enable --now fp-backup.timer`;
   `systemctl start fp-backup.service && ls -l /var/backups/fp`.
2. Na máquina admin (tag:fp-admin): `deploy/backup/fp-puxar-backup.sh <usuario_admin>@<maquina> ~/fp-backups`
   (agende diariamente; retenção 7 diários, 4 semanais, 6 mensais).
3. Teste de restauração mensal numa instância de teste: copie o `.age` e a chave privada para `/dev/shm`,
   `deploy/backup/fp-restaurar.sh /dev/shm/fp-....tar.zst.age /dev/shm/fp-backup.key` (só verifica),
   depois `shred -u /dev/shm/fp-backup.key`. Em produção, `--aplicar` troca os dados com rollback automático.
   Sessões/memória do Hermes ficam fora do backup (decisão §6): após restaurar, a conversa recomeça.

## 9. Atualização do FP

1. `systemctl start fp-backup.service` (backup antes).
2. Copie a nova versão para `/opt/fp.novo`, `npm test` lá (Linux), troque `/opt/fp` ↔ `/opt/fp.novo`
   mantendo `dados/`, `systemctl restart fp`, `curl 127.0.0.1:8081/saude`.
3. Falhou: volte o diretório anterior e reinicie; dados intactos (migrações só acrescentam).

## 10. Incidentes

- Celular perdido: `tokens.js revogar <id>`; remover o nó no console do Tailscale; no aparelho novo,
  token novo e parear o relógio de novo.
- Suspeita de invasão: SG sem regras e `tailscale down` (acesso por SSM); girar chave do provedor,
  `API_SERVER_KEY`, todos os tokens (`criar` + `revogar`), token do Telegram, chave do nó Tailscale;
  subir instância nova limpa e restaurar com `fp-restaurar.sh --aplicar`; guardar o journald antigo para análise.
- Perda do SSH: SSM; em último caso, desanexar o EBS e montar em outra instância.
