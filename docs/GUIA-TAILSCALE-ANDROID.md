# Guia do usuário: conectar o celular ao seu servidor FP (Tailscale)

O servidor FP não fica aberto na internet. Ele só responde dentro da sua rede privada Tailscale.
O treino no relógio e no celular **funciona sem internet e sem VPN**; a VPN só é necessária para
sincronizar com o servidor e conversar com o Personal.

> Estado: o fluxo abaixo foi montado a partir de `servidor/deploy/INSTALACAO-EC2.md` e
> `servidor/deploy/tailscale/`. **Não foi executado em aparelho real nem na EC2.**

## 1. No celular

1. Instale o app **Tailscale** (Google Play) e entre com a mesma conta do administrador do servidor.
2. Peça ao administrador para marcar este celular com a etiqueta `tag:fp-celular` (regras em
   `servidor/deploy/tailscale/acl.hujson`: o celular só alcança o servidor, na porta HTTPS).
3. Abra o Tailscale e ligue a VPN.

## 2. Deixar sempre ligado

1. Configurações do Android > Rede e Internet > VPN > Tailscale (engrenagem).
2. Ative **VPN sempre ativa**. Se aparecer "Bloquear conexões sem VPN", deixe **desligado**: ele
   cortaria a internet inteira quando a VPN cair.
3. Configurações do Android > Apps > Tailscale > Bateria: **Sem restrições**, para o Android não
   encerrar a VPN em segundo plano.
4. No app Tailscale, ative iniciar automaticamente quando o aparelho ligar (se a opção existir na sua versão).

## 3. Conectar o FP

1. No FP: Personal IA > Ajustes > Hermes.
2. URL: `https://<nome-da-maquina>.<seu-tailnet>.ts.net` (o administrador vê a URL ao rodar `serve.sh`).
3. Token: o administrador cria com `node src/tokens.js criar --tipo app --usuario <voce>` e entrega uma
   vez. Ele começa com `fpapp_`, fica guardado no cofre do Android e some se você trocar a URL.
4. Toque em Salvar. O ícone de nuvem na barra superior mostra o estado do servidor (separado do relógio).

## 4. Se algo falhar

| O que aparece | O que fazer |
|---|---|
| "VPN desligada" | Toque no ícone de nuvem > **Abrir Tailscale** (ou abra o app manualmente) e ligue. |
| "Sem conexão" | Confira a internet do celular; o app tenta de novo sozinho com intervalos crescentes. |
| "Acesso negado" | O token foi revogado ou está errado: peça outro ao administrador. |
| "Servidor com erro" | O servidor está fora do ar; o treino continua normal e o envio acontece depois. |

## 5. Pareamento do relógio (separado da VPN)

Relógio e celular conversam só no próprio celular (127.0.0.1), sem VPN. No FP: **Parear relógio**,
leia o código de 6 dígitos no relógio, toque em **Confirmar** (janela de 120 s).
