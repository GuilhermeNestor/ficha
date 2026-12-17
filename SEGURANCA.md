# SEGURANÇA — requisitos e contratos (FP v4)

Fase 2 (fp-security). Documento normativo: Fase 3 (fp-developer) e Fase 4 (fp-security)
implementam o que está aqui. "DEVE" = obrigatório; "a validar" = depende de versão
instalada ou dispositivo real e precisa de teste antes de ser declarado pronto.
Base lida: `servidor/src/{app,config,mcp,agente,log,notificar}.js`, `servidor/deploy/**`,
`app-celular/lib/{ia_api,ia_auto,ponte,backup}.dart`, trechos de `banco.dart`,
`AndroidManifest.xml`, `res/xml/sem_backup.xml`, `app-relogio/app-side/index.js`.

---

## 1. Modelo de ameaça

**Ativos.** (A1) histórico de treino, medidas e relatórios (dados de saúde); (A2) credenciais:
tokens do app, token MCP, segredo da agenda, `API_SERVER_KEY` do Hermes, chave do provedor
de IA (OpenRouter/NVIDIA), token do Telegram, chave de nó Tailscale, chave SSH; (A3) orçamento
do provedor; (A4) integridade das fichas e das sugestões (nada muda sem aceite do usuário).

**Componentes e fronteiras.**
```
Relógio Zepp --BLE--> app Zepp (app-side JS) --HTTP 127.0.0.1:8765--> app FP (Flutter, Android)
app FP --HTTPS (Tailscale, WireGuard)--> tailscaled Serve :443 --> node 127.0.0.1:8080 (API app)
Hermes Agent (127.0.0.1:8642) <--/v1/responses-- node;  Hermes --/mcp--> node 127.0.0.1:8081
Hermes --HTTPS--> provedor de LLM externo;  node --HTTPS--> Telegram (opcional)
```

**Atacantes considerados.**
| # | Atacante | Capacidade | Principal defesa |
|---|---|---|---|
| T1 | Internet | varre IPs/portas da EC2, conhece o código (repo) | nenhuma porta pública; API só em loopback; Tailscale |
| T2 | Rede local / Wi-Fi hostil | intercepta tráfego do celular | só HTTPS válido via Tailscale; sem cleartext |
| T3 | App malicioso no mesmo Android | conecta em 127.0.0.1:8765, ocupa a porta se o FP estiver fechado | pareamento por instalação + HMAC (§3.6) |
| T4 | Furto/perda do celular ou do backup | lê arquivos exportados | Keystore; backup v2 criptografado; revogação |
| T5 | Conteúdo malicioso para o LLM (prompt injection) | texto em dados sincronizados, web, chat | agente sem ferramentas de ação; validação no servidor |
| T6 | Provedor de LLM / Telegram | vê o que é enviado | minimização; nada de identidade; Telegram sem conteúdo |
| T7 | Comprometimento do processo Hermes | executa código como `fp-hermes` | usuário sem privilégios, sandbox systemd, IMDSv2, sem acesso a `/opt/fp` |
| T8 | Erro operacional | abre porta, perde acesso SSH, apaga dados | procedimentos com passo de validação; backup externo |

**Fora de escopo.** Root/malware com acessibilidade no Android; comprometimento da conta
Tailscale/AWS do dono (mitigar com MFA, §3.12); ataques físicos ao relógio.

**Premissas.** Uso pessoal (1–3 usuários). Node >= 22.13 sem dependências npm. Ubuntu LTS
na EC2. Android 9+ (API 28+).

---

## 2. Achados no código atual (P0 = bloqueia produção; P3 = melhoria)

| ID | P | Achado | Onde |
|---|---|---|---|
| S-01 | P0* | Ferramentas do Hermes Agent não estão comprovadamente restritas (o `config.yaml` não está no repo). O Hermes vem com toolsets de terminal/arquivos/web; com web ativa, injeção indireta → shell como `fp-hermes` → lê chave do provedor/token MCP e pode alcançar o IMDS da EC2. *P0 até verificação na EC2.* | EC2 `/var/lib/fp-hermes`, `fp-hermes.service` |
| S-02 | P1 | API exposta à internet pelo Caddy público (sslip.io) só com bearer token. | `deploy/ec2/etc/caddy/Caddyfile` |
| S-03 | P1 | Ponte Zepp com token fixo e público no código (`ficha_9a7e…`), idêntico em toda instalação: qualquer app local lê fichas e injeta resultados/gravações. | `ponte.dart:11`, `app-side/index.js:4` |
| S-04 | P1 | `.fichabackup` sem criptografia contém o banco inteiro, inclusive `ia_ajustes.ia_token` e `ia_url`; é compartilhado via `share_plus` para qualquer app/nuvem. | `backup.dart` |
| S-05 | P1 | `ia_token` em texto puro no SQLite (`ia_ajustes`). | `banco.dart:900`, `ia_plano.dart:543,570` |
| S-06 | P1 | Cleartext permitido: `usesCleartextTraffic="true"` e `validarUrlIA` aceita `http://` para IPs privados → token enviado sem TLS na LAN. | `AndroidManifest.xml`, `ia_api.dart:46-67` |
| S-07 | P1 | Captura de evidências do MCP indexada por **usuário**: chamadas de chat concorrentes entram na evidência da revisão semanal. | `mcp.js:14-29`, `agente.js:107` |
| S-08 | P2 | Tokens em texto puro em `API_TOKENS`/`AGENTE_TOKENS` (env), mínimo 24 caracteres (pode ser senha humana), sem id, sem revogação individual, sem último uso. | `config.js:29-62` |
| S-09 | P2 | `AGENDA_SEGREDO` na linha de comando do `curl` (visível em `/proc/*/cmdline`). | `deploy/agendar.service` |
| S-10 | P2 | Resposta do Hermes lida sem limite de bytes (`resp.json()`). | `agente.js:52` |
| S-11 | P2 | Restauração sem rollback automático; restaura também `ia_url`/`ia_token` vindos do arquivo (backup adulterado pode redirecionar o app). Fotos gravadas sem checar formato. | `backup.dart:249-285` |
| S-12 | P2 | Notificação semanal envia o resumo do relatório (dado de saúde) ao Telegram. | `automatico.js:186`, `notificar.js` |
| S-13 | P2 | `fp-hermes.service`/`fp.service` com endurecimento parcial (sem filtro de syscalls, capacidades, famílias de endereço, bloqueio de IMDS). | `deploy/**/*.service` |
| S-14 | P3 | Sem limite para falhas de autenticação; chat em segundo plano sem limite de concorrência global (só por hora). | `app.js` |
| S-15 | P3 | `/saude` sem autenticação expõe `modo`. | `app.js:116` |
| S-16 | P3 | `backup_tmp/` mantém o arquivo exportado após compartilhar. | `backup.dart:123,195` |
| S-17 | P3 | Ponte devolve mensagem bruta de exceção ao cliente. | `ponte.dart:151-155` |

Positivos já existentes (manter): log só de metadados por allowlist (`log.js`); comparação
de hash em tempo constante; MCP só leitura com usuário vindo do token; validação de
resposta do modelo (`validar.js`/`ia_nucleo.dart`); `allowBackup=false` + `dataExtractionRules`;
ponte só em loopback; idempotência; orçamento de tokens; nenhum segredo versionado encontrado
(`git ls-files` só tem `.env.example`).

---

## 3. Contratos

### 3.1 Tokens do servidor

**Formato (DEVE).**
```
fp<tipo>_<id>_<segredo>
tipo    = app | mcp | agd           (app do celular | Hermes→MCP | agenda/timer)
id      = 12 hex minúsculos         (48 bits aleatórios; público; chave de busca)
segredo = 43 chars base64url sem padding de 32 bytes de crypto.randomBytes (256 bits)
regex   = ^fp(app|mcp|agd)_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$
```
Exemplo de forma: `fpapp_3f9a1c0b7d2e_<43 chars>`. O prefixo permite detecção por
scanners de segredo e roteamento por tipo antes de consultar o banco.

**Hash.** `hash = SHA-256("fp-token-v1\0" || token_completo)` em hex. Comparação com
`crypto.timingSafeEqual` sobre os 32 bytes. Justificativa: o segredo tem 256 bits uniformes;
KDF lento (scrypt/Argon2) só protege segredos de baixa entropia contra dicionário — aqui
inverter SHA-256 equivale a adivinhar 2^256 valores. O prefixo de domínio evita reuso do
hash em outro contexto. Vazamento do arquivo de hashes não permite autenticar.

**Armazenamento.** `dados/tokens.sqlite` (`node:sqlite`, WAL, arquivo 0600, dono `fp`),
separado de `historico.sqlite` (o `DELETE /historico` não toca em credenciais).
```sql
CREATE TABLE tokens (
  id TEXT PRIMARY KEY,            -- 12 hex; legados: 'leg' + 9 hex do hash
  tipo TEXT NOT NULL CHECK (tipo IN ('app','mcp','agd')),
  usuario TEXT,                   -- obrigatório p/ app e mcp; NULL p/ agd
  hash TEXT NOT NULL UNIQUE,      -- 64 hex
  rotulo TEXT NOT NULL DEFAULT '',-- até 40 chars, ex.: "pixel-7"
  criado INTEGER NOT NULL,        -- ms
  revogado INTEGER,               -- ms ou NULL
  ultimo_uso INTEGER,             -- ms ou NULL
  legado INTEGER NOT NULL DEFAULT 0
);
```
- Autenticação: valida regex → `SELECT … WHERE id=?` → `revogado IS NULL` → `timingSafeEqual`
  → tipo permitido na rota (§3.3). Revogação vale na requisição seguinte (consulta por
  requisição; índice por PK, custo desprezível).
- `ultimo_uso` atualizado no máximo 1×/min por token (evita escrita a cada pedido).
- Qualquer falha (formato, id inexistente, revogado, hash, tipo errado) → **401 idêntico**
  `{"erro":"nao_autorizado"}` com `WWW-Authenticate: Bearer`; o motivo só vai ao log
  (`codigo`), nunca ao cliente.
- Um usuário pode ter vários tokens `app` (um por aparelho). `mcp`: 1 ativo por usuário
  (criar outro revoga o anterior, com `--substituir`).

**CLI (`servidor/src/tokens.js`, executar como `sudo -u fp node src/tokens.js …` em `/opt/fp`).**
```
criar   --tipo app|mcp|agd [--usuario U] [--rotulo R] [--substituir]
        → imprime o token UMA vez no stdout (nada no stderr/log); exit 0
listar  [--usuario U] [--todos]
        → tabela id, tipo, usuario, rotulo, criado, revogado, ultimo_uso (nunca hash/token)
revogar <id>            → marca revogado; idempotente; exit 2 se id não existe
importar-env [--arquivo /etc/fp/api.conf]
        → importa API_TOKENS (app), AGENTE_TOKENS (mcp), AGENDA_SEGREDO (agd) como legado=1
```
`usuario` DEVE casar `^[a-z0-9_-]{1,32}$`. O CLI cria o arquivo com umask 077 e recusa rodar
como root (evita arquivo com dono errado).

**Migração (compatível).**
1. v4.0: o servidor lê `tokens.sqlite`; se `FP_TOKENS_LEGADO=1` (padrão nesta versão), também
   aceita os valores de `API_TOKENS`/`AGENTE_TOKENS`/`AGENDA_SEGREDO` (comparados por hash
   com `timingSafeEqual`, como hoje) e registra `evento: auth, codigo: token_legado, tokenId`.
2. Admin roda `importar-env`, gera tokens novos (`criar`), troca no celular e no Hermes,
   confere `listar` (último uso dos legados parado), revoga os legados.
3. Define `FP_TOKENS_LEGADO=0` e remove as variáveis do `api.conf`. Com `0` e as variáveis
   presentes, o servidor **recusa iniciar** (evita falsa sensação de revogação).
4. `lerConfig` deixa de exigir `API_TOKENS` quando `tokens.sqlite` tem ao menos um token `app` ativo.

### 3.2 Separação de credenciais

| Credencial | Quem tem | Onde fica | Nunca |
|---|---|---|---|
| `fpapp_` | app FP (1 por aparelho) | celular: secure storage; servidor: hash | ir ao Hermes, ao provedor, ao log, ao backup |
| `fpmcp_` | Hermes Agent | `config.yaml` do Hermes (0600, `fp-hermes`) | ser aceito fora de `/mcp`; aparecer em prompt |
| `fpagd_` | timer systemd | `/etc/fp/agenda.token` via `LoadCredential=` | linha de comando, env de outro serviço |
| `API_SERVER_KEY` (Hermes) | node (cliente) e Hermes | `/etc/fp/api.conf` (`AGENTE_CHAVE`) e `/etc/fp/hermes.conf` | o app; o MCP |
| chave do provedor LLM | só Hermes (modo agente) ou só node (modo openai) | `/etc/fp/openrouter.conf` 0640 root:fp-hermes | o node no modo agente; o app |
| `TELEGRAM_BOT_TOKEN` | node | `/etc/fp/api.conf` | log (URL contém o token: nunca logar URL/erro do fetch) |
| token da ponte Zepp | app FP + app-side | secure storage / `settingsStorage` do Zepp | servidor; backup |
| chave age de backup (privada) | máquina admin offline | fora da EC2 | EC2, S3 |

**Nunca encaminhar:** o `Authorization` recebido do app para o Hermes ou provedor; o token
MCP para o modelo (o node não o conhece no modo agente); cabeçalhos do cliente para o Hermes
(o node monta requisições novas com allowlist de cabeçalhos); a chave do provedor para o node
quando `HERMES_MODO=agente` (o `fp.service` não carrega `openrouter.conf`).

### 3.3 Rotas por credencial e proxy

O node passa a ouvir **dois** sockets (DEVE recusar iniciar se `HOST` não for loopback, salvo
`FP_PERMITIR_HOST_EXTERNO=1` só para testes):
- `127.0.0.1:8080` "pública" — alvo do Tailscale Serve. Só rotas do app.
- `127.0.0.1:8081` "interna" — Hermes (`/mcp`), timer (`/interno/*`), `/saude`. Nunca no Serve.

| Socket | Método | Rota | Credencial | Corpo máx. | Limite de taxa (por token) |
|---|---|---|---|---|---|
| 8080 | GET | `/status` (nova) | app | 0 | 30/min |
| 8080 | GET | `/uso` | app | 0 | 30/min |
| 8080 | PUT | `/historico` | app | 512 KiB | 60/min |
| 8080 | DELETE | `/historico` | app | 0 | 3/h |
| 8080 | GET | `/historico/estado` | app | 0 | 30/min |
| 8080 | PUT | `/automatico/config` | app | 4 KiB | 10/min |
| 8080 | POST | `/automatico/rodar-agora` | app | 0 | 1/h (existente) |
| 8080 | GET | `/chat` | app | 0 | 90/min |
| 8080 | POST | `/chat` | app | 16 KiB | 30/h (existente) + 6/min |
| 8080 | GET | `/caixa` | app | 0 | 30/min |
| 8080 | POST | `/caixa/lido` | app | 16 KiB (≤200 ids) | 30/min |
| 8080 | POST | `/avaliar` | app | 256 KiB | 20/h, 60/dia (existente) |
| 8081 | POST | `/mcp` | mcp | 64 KiB, lote ≤10 | 120/min; ≤20 chamadas de ferramenta por execução |
| 8081 | POST | `/interno/agendar` | agd | 4 KiB | 12/h |
| 8081 | GET | `/interno/estado` | agd | 0 | 60/h |
| 8081 | GET | `/saude` | nenhuma | 0 | — (resposta só `{"ok":true}`) |

Regras: rota fora da tabela no socket → 404 (inclusive `/mcp` e `/interno/*` em 8080);
método errado → 405 com `Allow`; credencial de tipo errado → 401 (§3.1). Total por token
`app`: 300/min. Rotas com corpo 0: `Content-Length` > 0 ou `Transfer-Encoding` → 413.
Toda rota com corpo exige `Content-Type: application/json` (415). Pedido com `Origin` em
8080 ou 8081 → 403 (nenhum navegador é cliente legítimo).

**`GET /status`** (autenticada, nunca chama modelo nem provedor):
```json
{"ok":true,"api":4,"servidorId":"…","usuario":"guilherme","horaServidor":1765900000000,
 "agente":"conectado|demonstracao|indisponivel","revisaoAtiva":true,
 "proximaAnalise":1765900000000,"dadosAte":"2026-12-15","tokenId":"3f9a1c0b7d2e"}
```
`agente` vem de `GET http://127.0.0.1:8642/health` do Hermes (sem LLM; a validar o caminho
na versão instalada), timeout 2 s, cache 60 s; sem `AGENTE_URL` → `demonstracao`.

**Paginação de `GET /chat`.** Parâmetros: `apos` (cursor exclusivo, novas mensagens) **ou**
`antes` (cursor exclusivo, mais antigas), ambos `^\d{1,15}$`; `limite` 1–100, padrão 50.
Os dois juntos → 422. Resposta: `{"mensagens":[…],"proximoApos":<seq|null>,
"maisAntigas":true|false,"agente":"…"}` em ordem crescente de `seq`. Texto do assistente
truncado no servidor em 8000 caracteres.

**Tailscale Serve.** `tailscale serve --bg --https=443 http://127.0.0.1:8080` (raiz inteira
para o socket público; a filtragem de rotas é do node — fonte única). Proibido:
`tailscale funnel`, `--set-path` para 8081, qualquer proxy para 8081/8642. `X-Forwarded-For`
só é confiado no socket 8080 (único cliente é o tailscaled) e só para limite de falhas.

**Limites de falha de autenticação** (S-14): por IP de `X-Forwarded-For` em 8080 / por socket
em 8081: 20 falhas/min → 429 por 10 min; global 200 falhas/min → 429. Não muda o 401.

**Timeouts.** node: `headersTimeout` 15 s, `requestTimeout` 30 s, `keepAliveTimeout` 5 s,
`maxHeaderSize` 8 KiB (`--max-http-header-size=8192`), `maxRequestsPerSocket` 100. `/avaliar`:
prazo total 80 s (existente). Chat ao agente: 240 s em segundo plano. Hermes: resposta lida
com teto de **1 MiB** (S-10), corte do stream ao exceder. MCP: cada ferramenta ≤ 2 s.
Concorrência global de chamadas ao modelo (avaliar + chat + revisão): 4. App: conexão 15 s,
`/avaliar` 90 s, demais 30 s, resposta ≤ 4 MiB (existente).

### 3.4 Regras de log

- Allowlist de campos (`log.js`) mantida; adicionar só `tokenId`, `socket`, `rota`, `metodo`.
- Nunca: cabeçalhos, `Authorization`, tokens, hashes, segredos, URLs com query, corpo de
  pedido/resposta, texto de chat, nomes de exercício, cargas, medidas, argumentos de
  ferramentas MCP, `e.message` de exceção (pode conter dados) — só `codigo` fixo.
- `rota` é logada pela tabela (valor canônico), nunca `req.url` cru.
- Telegram: o texto enviado DEVE ser genérico ("Sua avaliação semanal está pronta no app"),
  sem resumo (S-12). Erros do `fetch` do Telegram não são logados com URL.
- Hermes: nível de log sem conteúdo de prompt/resposta (a validar a chave de config na versão
  instalada); `/var/lib/fp-hermes` 0700. Sessões salvas pelo Hermes contêm dado de saúde:
  retenção definida em §3.10.
- Flutter: sem `print`/`debugPrint` de token, URL com credencial ou conteúdo de saúde;
  `Ponte._informar` só com mensagens fixas.
- journald: `/etc/systemd/journald.conf.d/fp.conf` com `Storage=persistent`,
  `SystemMaxUse=200M`, `MaxRetentionSec=30day`. Sem arquivos de log próprios (sem logrotate
  necessário); se algum for criado, logrotate diário, 14 rotações, `create 0600`.

### 3.5 Android: credenciais, rede e backup do sistema

**Pacotes (pubspec, só a Fase 4 edita).** `flutter_secure_storage ^10.3.4` (Fase 3b), `cryptography ^2.9.0`
(Argon2id + AES-GCM em Dart puro; `cryptography_flutter` **não** foi adicionado para não trazer código
nativo novo — desempenho em aparelho a validar), `crypto ^3.0.8` (SHA-256/HMAC da equipe Dart, ponte).
Na versão 10 do `flutter_secure_storage` o `encryptedSharedPreferences` foi descontinuado: usam-se as
opções padrão (cifra com chave no Android Keystore) — comportamento em aparelho **a validar**.

**API (`lib/credenciais.dart`, novo, Fase 4).**
```dart
class CredencialServidor { final String origem; final String token; final String tokenId; }
abstract final class Credenciais {
  static Future<void> migrarDoSqlite();                 // idempotente; chamada no início do app
  static Future<CredencialServidor?> servidor();
  static Future<void> salvarServidor(String url, String token); // valida https + regex fpapp_
  static Future<void> apagarServidor();
  static Map<String,String> cabecalhos(Uri destino, CredencialServidor? c); // vazio se origem difere
  static Future<String> tokenPonte(); static Future<void> definirTokenPonte(String? t);
}
```
Chave única no secure storage: `fp.servidor.v1` = JSON `{origem, token, tokenId, salvoEm}`;
`fp.ponte.v1` = token da ponte (§3.6).

**Vínculo token↔servidor.** `origem` = `scheme://host[:porta]` normalizado da URL salva junto
com o token. O token só é enviado se a origem do pedido for **idêntica**. Alterar a URL na
tela DEVE limpar o campo token e exigir novo token; `salvarServidor` com URL de origem
diferente da gravada apaga a credencial anterior. `ia_url` pode continuar no SQLite
(não é segredo), mas a origem válida para envio é a do secure storage.

**Migração do `ia_token` (idempotente, antes de qualquer chamada de rede).**
1. Lê `ia_token` e `ia_url` de `ia_ajustes`. Sem token → passo 5.
2. Se `fp.servidor.v1` não existe: grava `{origem(ia_url), token, tokenId:'legado'}`, relê e
   compara; divergência → aborta sem apagar (tenta no próximo início).
3. Se já existe (queda entre passos) → não sobrescreve.
4. `PRAGMA secure_delete=ON`; `DELETE FROM ia_ajustes WHERE chave='ia_token'`;
   `PRAGMA wal_checkpoint(TRUNCATE)`; `VACUUM` (uma vez; marca `seguranca_v1=1` em `ia_ajustes`).
5. Fim. Falha do Keystore → app segue funcionando em modo "não configurado" com aviso; nunca
   volta a gravar token no SQLite.
Token legado (não `fpapp_`) continua aceito pelo app até o servidor exigir formato novo; a tela
mostra "gere um token novo" quando `tokenId=='legado'`.

**Rede.** Remover `android:usesCleartextTraffic="true"`; adicionar
`android:networkSecurityConfig="@xml/rede"`:
```xml
<network-security-config>
  <base-config cleartextTrafficPermitted="false">
    <trust-anchors><certificates src="system"/></trust-anchors>
  </base-config>
  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="false">127.0.0.1</domain>
  </domain-config>
</network-security-config>
```
`dart:io HttpClient` **não** é governado de forma confiável por esse arquivo, então o Dart DEVE
impor a mesma regra: `validarUrlIA` em release aceita só `https://` (remove `_redeLocal`);
`http://` apenas para `localhost`/`127.0.0.1`/`10.0.2.2` quando `kDebugMode`. Proibido
`badCertificateCallback`, `SecurityContext` customizado ou certificado embutido. A ponte não
precisa de cleartext de saída (o FP é servidor; o cliente é o app Zepp). Host esperado:
`https://<nome>.<tailnet>.ts.net` (certificado público Let's Encrypt emitido pelo Tailscale).

**Backup do sistema.** Manter `allowBackup="false"`, `fullBackupContent="false"`,
`dataExtractionRules=@xml/sem_backup` (já exclui `sharedpref`, `database`, `file`, `root`);
teste de regressão lê o manifesto e falha se mudar.

**Exibição.** Texto do agente é renderizado como texto puro (sem Markdown/HTML, sem links
clicáveis), limitado a 8000 caracteres.

### 3.6 Ponte local Zepp (127.0.0.1:8765)

Restrições do Zepp OS: o app-side roda dentro do app Zepp, conversa com o relógio por
BLE/messaging e com a rede por `fetch`; não há canal direto app FP → app-side além do próprio
HTTP local e do `settingsStorage` (persistente no app Zepp). Portanto o segredo nasce no
celular e é entregue pelo próprio HTTP local numa janela aberta pelo usuário, com confirmação
visual por código.

**Pareamento (v2).**
1. No FP, o usuário toca "Parear relógio": janela de 120 s, estado `aguardando`.
2. O app-side, sem token salvo ou ao receber `401 {"erro":"pareamento_necessario"}`, chama
   `POST /parear {"versao":2,"requestId":…}` (sem token).
3. FP: janela fechada → 403 `pareamento_fechado`. Segundo `/parear` na mesma janela → janela
   **anulada**, nenhum token ativado, aviso "duas tentativas de pareamento; tente de novo".
   Caso contrário gera `token` = `fpponte_` + 32 bytes `Random.secure()` base64url e
   `codigo` = 6 dígitos `Random.secure()`, estado `pendente`, responde `{token, codigo}`.
4. App-side grava `ponte_token` (pendente) em `settings.settingsStorage` e devolve ao relógio a
   mensagem já exibida pela tela de sincronização: "Pareamento: código 123456. Confirme no
   celular e sincronize de novo." (sem mudar a tela do relógio).
5. FP mostra o código da requisição aceita; usuário compara e toca "Confirmar". Só então o
   token fica ativo (`fp.ponte.v1`) e o anterior é revogado. "Cancelar"/expirar descarta.

**Requisições (`POST /rpc`, `versao:2`).** O token não trafega após o pareamento. O MAC vai no
**corpo** e cobre **texto JSON** (`paramsJson`/`dadosJson`), porque o `fetch` do app-side pode
entregar o corpo já convertido em objeto (bytes originais perdidos):
- pedido: `{versao:2, requestId, ts, method, paramsJson, mac}`,
  `mac = hex(HMAC-SHA256(token, "req\n" + requestId + "\n" + ts + "\n" + method + "\n" + hex(SHA-256(paramsJson))))`;
- FP valida MAC em tempo constante, |agora − ts| ≤ 60 s, `requestId` não repetido nos últimos
  10 min (cache em memória ≤ 1000);
- resposta: `{app, requestId, dadosJson, mac}`, `mac = HMAC(token, "resp\n" + requestId + "\n" + hex(SHA-256(dadosJson)))`;
  o app-side DEVE validar antes de confirmar ACK ao relógio. Resposta sem MAC só é aceita como
  **erro** (nunca como ACK). Isso impede que um app que ocupe a porta 8765 (FP fechado) obtenha o
  token ou forje ACK.
- HMAC no app-side via `@noble/hashes@1.8.0` (auditada; `hmac` + `sha256`), UTF-8 sem
  `TextEncoder`. O módulo `sha2.js` cria constantes `BigInt` ao carregar: **a validar** que o runtime do
  app-side (API 3.0) tem `BigInt` (o próprio `zml-side.js` exige `Buffer`). Se não tiver: fallback v2a
  (segredo por instalação enviado como cabeçalho), risco R-03 maior — decisão a registrar.
- Limites: corpo 512 KiB (existente), leitura 6 s, 20 falhas/min → ignora `/rpc` por 60 s e
  avisa na tela. Erros ao cliente só com códigos fixos (`token_invalido`, `formato_invalido`,
  `revisao_mais_recente`, …) (S-17).
- Transição: corte único (FP e app-side atualizados juntos); o token fixo antigo é rejeitado.
  Sem perda: o relógio mantém resultados até receber ACK.
- Token da ponte fora de qualquer backup; reinstalar o FP exige parear de novo.

### 3.7 Backup do celular `.fichabackup` v2

**Formato.**
```
"FICHABACKUP 2\n"                                  (14 bytes ASCII)
u32 big-endian N + N bytes de cabeçalho JSON UTF-8:
  {"v":2,"kdf":{"alg":"argon2id","m":19456,"t":2,"p":1,"salt":"<b64 16 bytes>"},
   "aead":{"alg":"aes-256-gcm","nonce":"<b64 12 bytes>"},"criadoEm":<ms>,"tamanhoClaro":<n>}
ciphertext || tag(16)
```
- Texto claro = contêiner v1 completo (`FICHABACKUP 1\n…FIM\n`), reaproveitando
  `empacotarBackup`/`desempacotarBackup` e os checksums.
- AAD = os 14 bytes mágicos + u32 + cabeçalho JSON (parâmetros autenticados).
- KDF: Argon2id do pacote `cryptography` (`Argon2id(memory:19456, iterations:2,
  parallelism:1, hashLength:32)`, piso OWASP), rodando em `Isolate`; leitura aceita
  `m` 19456–262144, `t` 1–10, `p` 1–4 (fora disso → recusa, evita DoS por arquivo hostil).
  Meta: ≤ 3 s no aparelho — calibrar e registrar; parâmetros maiores só via cabeçalho.
- AEAD: `AesGcm.with256bits()`; salt e nonce novos por exportação (`SecureRandom`).
- Limite: texto claro ≤ 512 MiB (GCM em uma passada, em memória como no v1); acima → recusa
  com mensagem (v3 em blocos fica como risco R-05).
- Senha: mínimo 10 caracteres, digitada duas vezes, nunca armazenada; sem recuperação (dito na
  tela). Senha errada e arquivo adulterado → mesma mensagem "senha incorreta ou arquivo danificado".

**Exportação.** `VACUUM INTO` → abre a cópia → `DELETE FROM ia_ajustes WHERE chave IN
('ia_token','ponte_token') OR chave LIKE '%token%' OR chave LIKE '%segredo%' OR chave LIKE
'%chave%'` → `VACUUM` → empacota → criptografa → arquivo em `backup_tmp/`; apagar a cópia
clara imediatamente e o `.fichabackup` após o compartilhamento (e no início do app, limpar
`backup_tmp/`) (S-16). Exportação v1 deixa de existir.

**Importação (v1 e v2).** Detecta pela linha mágica. v1: aceita com aviso "backup antigo sem
criptografia". Pipeline, sem tocar no banco ativo até o passo 6:
1. v2: valida cabeçalho/params → Argon2id → AES-GCM decrypt (tag) em memória.
2. `desempacotarBackup` (checksums, nomes, fim) + manifesto (`versao` 1).
3. Banco em arquivo temporário: `user_version` 1.._versaoMaximaBanco, tabelas obrigatórias,
   `PRAGMA integrity_check`.
4. Remove credenciais na cópia (mesma lista da exportação); `ia_url` restaurada não herda token
   (vínculo §3.5).
5. Fotos: nome no padrão, ≤ 20 MiB cada, começam com `FF D8 FF`.
6. Troca com **rollback automático**: fecha banco → copia atual para `.antes-restauracao` →
   grava `.restaurando` (flush) → remove `-wal/-shm/-journal` → `rename` → reabre (migrações)
   → consulta de sanidade (`SELECT COUNT(*) FROM fichas`). Qualquer falha: fecha, restaura
   `.antes-restauracao` por `rename`, reabre, apaga fotos gravadas nesta restauração, relança.
7. Só após sucesso grava fotos novas (nunca sobrescreve existentes).

API para a UI (Fase 3 consome): `Backup.criar({required String senha})`,
`Backup.tipo(String caminho) → 1|2`, `Backup.conferir(caminho, {String? senha})`,
`Backup.restaurar(caminho, {String? senha})`; exceções `SenhaOuArquivoInvalido`,
`BackupInvalido(String mensagemFixa)`.

### 3.8 Backups do servidor

- Script `servidor/deploy/backup/fp-backup.sh` + `fp-backup.service`/`.timer` (diário 03:30,
  `Persistent=true`), executado como usuário `fp-backup` (membro do grupo `fp`, leitura apenas).
- Conteúdo: cópia consistente de `historico.sqlite` e `tokens.sqlite` (`VACUUM INTO` via
  `node -e` com `node:sqlite`), `dados/*.json`, `/etc/fp/*.conf`, `config.yaml` do Hermes
  (sem sessões, ver §3.10), arquivo `MANIFEST.sha256`.
- Criptografia: `tar | zstd | age -r <chave pública>` (pacote `age` do Ubuntu). A EC2 só tem a
  **chave pública**: um invasor da EC2 não lê backups antigos. Chave privada só na máquina
  admin (e cópia offline).
- Destino (escolher, §6): (a) S3 privado: Block Public Access, SSE-KMS, versionamento, Object
  Lock modo governance 35 dias, lifecycle 35 dias (diários) e 180 dias (prefixo `mensal/`);
  papel da instância só com `s3:PutObject` no prefixo (sem Get/Delete/List). (b) Pull pela
  máquina admin via Tailscale (`rsync` por SSH só da `tag:fp-admin`), retenção 7 diários,
  4 semanais, 6 mensais.
- Restauração `fp-restaurar.sh` (na máquina admin ou instância nova): `age -d` → confere
  `MANIFEST.sha256` → `PRAGMA integrity_check` → sobe o node em porta temporária com os dados
  e um token novo → `GET /status` deve responder 200 → só então copia para `/opt/fp/dados`
  com o serviço parado. Teste de restauração mensal registrado.

### 3.9 Hermes Agent

- Usuário `fp-hermes`, shell `/usr/sbin/nologin`, sem sudo, home `/var/lib/fp-hermes` 0700.
- Somente a plataforma `api_server` habilitada, ouvindo em **127.0.0.1:8642**, com
  `API_SERVER_KEY` ≥ 256 bits; sem Telegram/Discord/etc. no gateway (a validar nomes das
  variáveis/chaves na versão instalada).
- Ferramentas: **todos os toolsets nativos desabilitados** (terminal, arquivos, web, browser,
  code execution, delegação/subagentes, criação de skills, cron) para a plataforma usada; só o
  MCP `ficha` com `tools.include` das 11 ferramentas de `consultas.js` (Fase 3a). O Hermes configura toolsets por plataforma
  em `platform_toolsets` do `config.yaml` (lista vazia = nenhum; segundo o `cli-config.yaml.example`
  do repositório oficial em dez/2026) — **a validar na versão instalada**;
  evidência exigida: saída de listagem de ferramentas ativas anexada ao PROGRESSO e teste
  "peça para rodar `id`" que deve falhar por ausência de ferramenta.
- Memória persistente/skills automáticas desligadas ou restritas ao diretório do Hermes (a validar).
- Sandbox systemd (independe da config do Hermes — defesa se alguma ferramenta escapar):
  `ProtectSystem=strict`, `ReadWritePaths=/var/lib/fp-hermes`, `ProtectHome=true`,
  `PrivateTmp`, `PrivateDevices`, `NoNewPrivileges`, `CapabilityBoundingSet=`,
  `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX`, `RestrictNamespaces`, `LockPersonality`,
  `SystemCallFilter=@system-service`, `SystemCallArchitectures=native`,
  `IPAddressDeny=169.254.169.254 fd00:ec2::254` (IMDS), `InaccessiblePaths=/opt/fp /etc/fp/api.conf`,
  `UMask=0077`. Saída restrita a 443 do provedor + 127.0.0.1 é desejável (proxy com allowlist)
  mas fica como risco R-04.
- Custo: limite de gasto na própria chave do provedor (OpenRouter: limite por chave) como teto
  absoluto; no node os limites existentes (`LIMITE_TOKENS_*`, `LIMITE_GASTO_MES`,
  `LIMITE_CHAT_POR_HORA`) + concorrência global 4; no Hermes `max_turns`/iterações ≤ 10
  (a validar chave).
- Minimização: o MCP só devolve treino, medidas autorizadas e recomendações; nada de nome,
  nascimento, observações de saúde, fotos (já é assim); textos livres vindos do celular
  (nomes de exercício/ficha) truncados em 80 chars e sem caracteres de controle.
- Validação no servidor (já existe para a revisão: `validarResposta` com IDs de evidência e
  enums). Chat: texto puro, 8000 chars, sem ações; qualquer ação continua exigindo aceite no app.
- Defesas de prompt injection **no código**: (1) o agente não tem ferramenta de escrita/execução
  — injeção não age; (2) o usuário dos dados vem do token MCP, nunca do modelo; (3) saída
  estruturada só é aceita após validação de esquema e de existência de IDs; (4) resposta lida
  com teto de 1 MiB; (5) ferramentas com argumentos validados por esquema estrito (propriedades
  extras → erro), limites numéricos e de bytes; (6) dados de ferramentas entregues como JSON,
  nunca concatenados ao prompt do sistema.

### 3.10 MCP

- Interface nova: `mcp.iniciarExecucao({execucao, usuario, ate}) → {chamadas, fim()}` onde
  `execucao` = `avaliacaoId` da revisão. Capturas em `Map<execucao, …>` + ponteiro
  `ativa: Map<usuario, execucao>`.
- O node serializa chamadas ao agente **por usuário** (fila: no máximo 1 chat ou revisão em voo
  por usuário). Assim toda chamada MCP do usuário durante uma execução pertence a ela.
- Após timeout/abort de uma chamada ao agente, a próxima execução do mesmo usuário só começa
  depois de 30 s ou da resposta tardia (o Hermes pode seguir consultando); chamadas MCP sem
  execução ativa são servidas, não capturadas, logadas `codigo: fora_de_execucao`.
- Limites: ≤ 20 `tools/call` por execução (excedente → `isError` "limite de consultas"),
  captura ≤ 12 chamadas / 150 kB (existente), texto por ferramenta ≤ `MAX_TEXTO` (existente),
  lote ≤ 10, corpo 64 KiB.
- Somente leitura, allowlist fixa das 11 ferramentas (esquema estrito, propriedades extras = erro), sem SQL arbitrário, sem ferramenta que
  receba consulta livre; `tools/list` estático.
- Sessões do Hermes (histórico de conversas) contêm dado de saúde: retenção 90 dias por
  limpeza agendada (a validar mecanismo), fora do backup por padrão (decisão §6).

### 3.11 Infraestrutura (EC2 Ubuntu)

**Tailscale.** Pacote do repositório oficial. Servidor: `tailscale up --advertise-tags=tag:fp-servidor
--ssh=false` com auth key de uso único, pré-autorizada, marcada com a tag. Proibido:
`--advertise-exit-node`, `tailscale funnel`, rotas de sub-rede. No celular: não usar Exit Node.
Nome da máquina não identificável (certificados `*.ts.net` vão para logs públicos de CT).

**ACL (policy file; só o que está listado é permitido).**
```json
{
  "tagOwners": {
    "tag:fp-servidor": ["autogroup:admin"],
    "tag:fp-celular":  ["autogroup:admin"],
    "tag:fp-admin":    ["autogroup:admin"]
  },
  "acls": [
    {"action": "accept", "src": ["tag:fp-celular"], "dst": ["tag:fp-servidor:443"]},
    {"action": "accept", "src": ["tag:fp-admin"],   "dst": ["tag:fp-servidor:22,443"]}
  ],
  "ssh": [],
  "nodeAttrs": [],
  "tests": [
    {"src": "tag:fp-celular", "accept": ["tag:fp-servidor:443"], "deny": ["tag:fp-servidor:22", "tag:fp-servidor:8080", "tag:fp-admin:22"]},
    {"src": "tag:fp-admin",   "accept": ["tag:fp-servidor:22"]},
    {"src": "tag:fp-servidor","deny":   ["tag:fp-admin:22", "tag:fp-celular:443"]}
  ]
}
```
(Remover a regra padrão `*:*`. Sem `autogroup:internet` → ninguém usa exit node. Sem atributo
de funnel.)

**Portas e firewall.** Node em 127.0.0.1:8080/8081, Hermes em 127.0.0.1:8642 (conferir com
`ss -ltnp`: nada em `0.0.0.0`/`::` exceto sshd durante a transição). UFW: `default deny
incoming`, `default allow outgoing`, `allow in on tailscale0 to any port 443 proto tcp`,
`allow in on tailscale0 to any port 22 proto tcp`. O ACL do Tailscale é o controle primário
(o tailscaled insere regras próprias no iptables). sshd: só chave, `PasswordAuthentication no`,
`PermitRootLogin no`.

**Ordem de migração (cada passo só após validar o anterior).**
1. Instalar/ativar Tailscale, ACL aplicada, `tailscale status` mostra a tag.
2. **Validar** SSH pela VPN a partir da máquina `tag:fp-admin` (`ssh <usuario>@fp-servidor`),
   em sessão separada mantida aberta. Habilitar SSM Session Manager (papel da instância com
   `AmazonSSMManagedInstanceCore`) como acesso de emergência e **validar** uma sessão SSM.
3. Configurar Serve; validar `/status` no celular pela URL `*.ts.net`.
4. Desativar Caddy (`systemctl disable --now caddy`; purge depois de 7 dias sem uso).
5. Security Group: remover entradas 80, 443, 8080 em IPv4 **e** IPv6 (`::/0`).
6. Só depois: remover SSH 22 do Security Group (IPv4/IPv6). Script DEVE pedir confirmação
   explícita digitada após mostrar o resultado dos testes 2 e 3; nunca automático.
7. Estado final do SG: nenhuma entrada (opcional: UDP 41641 para conexão direta do WireGuard).

**AWS.** IMDSv2 obrigatório (`HttpTokens=required`, `HttpPutResponseHopLimit=1`); EBS
criptografado (volume atual sem criptografia → snapshot → cópia criptografada → novo volume,
com janela de manutenção); criptografia padrão de EBS ligada na região; MFA na conta root e no
IAM do admin; MFA/2FA no provedor de identidade do Tailscale.

**systemd.** `fp.service`: manter o atual + `PrivateDevices`, `ProtectKernelTunables`,
`ProtectKernelModules`, `ProtectKernelLogs`, `ProtectControlGroups`, `ProtectClock`,
`ProtectHostname`, `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX`, `RestrictNamespaces`,
`RestrictRealtime`, `RestrictSUIDSGID`, `LockPersonality`, `CapabilityBoundingSet=`,
`SystemCallArchitectures=native`, `SystemCallFilter=@system-service`,
`IPAddressDeny=169.254.169.254`, `ExecStart=/usr/bin/node --max-http-header-size=8192
src/index.js`. Sem `MemoryDenyWriteExecute` (JIT do V8). Meta: `systemd-analyze security`
≤ 3.0 (registrar valor). `agendar.service`: `LoadCredential=agenda:/etc/fp/agenda.header`,
`curl -fsS -H @${CREDENTIALS_DIRECTORY}/agenda.header … http://127.0.0.1:8081/interno/agendar`
(S-09), `DynamicUser=yes`.
Permissões: `/etc/fp` 0750 root:root; `api.conf` 0640 root:fp; `hermes.conf` e
`openrouter.conf` 0640 root:fp-hermes; `/opt/fp` root:root 0755 com `dados/` fp:fp 0700.

**Atualizações e dependências.** `unattended-upgrades` (security + origem do Tailscale),
reinício automático 04:00 se necessário. Node: LTS oficial, atualização mensal. Hermes: versão
fixada (`uv`/`pip` com lock e hashes), atualização manual com changelog revisado e retestagem
do §3.9. Flutter: `pubspec.lock` versionado; `osv-scanner` sobre `pubspec.lock`, lock do
Hermes e `package-lock` do relógio, mensal.

**Recuperação.**
- Celular perdido: `tokens.js revogar <id>`; remover o nó do tailnet; parear de novo o relógio
  no celular novo; restaurar `.fichabackup`.
- Suspeita de comprometimento da EC2: isolar (SG vazio, `tailscale down`), girar chave do
  provedor, `API_SERVER_KEY`, todos os tokens, token Telegram, chave do nó; subir instância
  nova a partir de AMI limpa + `fp-restaurar.sh`; analisar journald copiado.
- Perda de acesso SSH: SSM Session Manager; em último caso, desanexar EBS e montar em outra
  instância.
- Perda da senha do backup do celular: sem recuperação (por projeto).

---

## 4. Tarefas

Regra de posse: cada arquivo tem um dono por fase; `servidor/src/app.js` é editado
**primeiro** pela Fase 3 e só depois pela Fase 4 (nunca em paralelo). Pedidos de dependência
no `pubspec.yaml` passam pelo coordenador (dono: Fase 4).

### Fase 3 — fp-developer (seguindo os contratos)
1. `servidor/src/app.js`: dois sockets (8080 app, 8081 interno) a partir de uma **tabela de
   rotas** `{socket, metodo, caminho, tipos, corpoMax, limite}` (§3.3); 404/405/413/415/403
   genéricos; `GET /status`; paginação de `GET /chat`; `/saude` só em 8081 com `{ok:true}`;
   chamada de autenticação por uma função injetada `autenticar(req, tipos)` (implementação
   atual temporária = `usuarioDoToken`). `index.js`: abrir os dois listeners.
2. `servidor/src/agente.js`: fila por usuário (§3.10), concorrência global 4, teto de 1 MiB na
   resposta, truncamento 8000 chars no chat, uso de `mcp.iniciarExecucao({execucao,…})`.
3. `servidor/src/automatico.js` + `notificar.js`: texto genérico no Telegram (S-12).
4. `servidor/src/consultas.js`: esquema estrito dos argumentos, truncamento 80 chars e remoção
   de caracteres de controle em textos livres.
5. `app-celular/lib/ia_api.dart`, `ia_auto.dart`, `ia_plano.dart`: usar `Credenciais`
   (§3.5) em vez de `ajuste('ia_token')`; `validarUrlIA` só https em release; trocar URL limpa
   o token; formato `fpapp_` validado na tela.
6. `app-celular/lib/ia_chat.dart`/`tela_ia.dart`: paginação (`apos`/`antes`), texto puro, 8000 chars.
7. Tela de backup (arquivo da UI que chama `Backup`): campos de senha (2×, mínimo 10), aviso v1,
   mensagens fixas; tela de "Parear relógio" (janela 120 s, código, Confirmar/Cancelar)
   chamando a API da ponte da Fase 4.
8. `main.dart`: chamar `Credenciais.migrarDoSqlite()` antes de qualquer rede; limpar `backup_tmp/`.
9. Testes funcionais: `servidor/test/app.test.js`, `agente.test.js`; `app-celular/test/*` das telas.

### Fase 4 — fp-security (componentes críticos)
1. `servidor/src/tokens.js` (novo): armazenamento SQLite, hash, CLI, `importar-env`.
2. `servidor/src/auth.js` (novo): `autenticar(req, tipos)`, legado `FP_TOKENS_LEGADO`, limites
   por token/IP, falhas de autenticação; depois liga em `app.js` (após a Fase 3).
3. `servidor/src/config.js`: loopback obrigatório, portas 8080/8081, regra de início com legado.
4. `servidor/src/mcp.js`: captura por execução, limites (§3.10).
5. `servidor/src/log.js`: campos novos, proibições (§3.4).
6. `servidor/deploy/**`: `fp.service`, `fp-hermes.service`, `agendar.service` endurecidos;
   `tailscale/acl.json`, `tailscale/LEIA-ME.md` (passos §3.11 com validações);
   `ufw.sh`; `journald/fp.conf`; `backup/fp-backup.sh`, `fp-restaurar.sh`, unidades; guia de
   remoção do Caddy (manter o Caddyfile só como histórico ou remover); `hermes/config.exemplo.yaml`
   sem segredos e com toolsets desligados (marcado "a validar").
7. `servidor/test/seguranca.test.js` (novo).
8. `app-celular/pubspec.yaml`, `lib/credenciais.dart` (novo), `lib/backup.dart` (v2),
   `lib/ponte.dart` (pareamento + HMAC), `android/app/src/main/AndroidManifest.xml`,
   `res/xml/rede.xml` (novo), `test/credenciais_test.dart`, `test/backup_v2_test.dart`,
   `test/ponte_test.dart`, `test/manifesto_test.dart`.
9. `app-relogio/app-side/index.js` (+ dependência `@noble/hashes` no `package.json` do relógio,
   validando o runtime); `app-relogio/test/` correspondente. Páginas do relógio não mudam.

---

## 5. Plano de testes defensivos (Fase 6) e riscos residuais

Classificar cada item como **executado / simulado / pendente (dispositivo/EC2)**.

**Servidor (`node --test`, executável localmente).**
1. Token: formato inválido, id inexistente, revogado, hash errado, tipo errado → todos 401
   com corpo idêntico; revogação efetiva no pedido seguinte; `listar` nunca imprime segredo.
2. Tabela de rotas: cada rota × cada tipo de credencial × cada socket (`/mcp` e `/interno/*`
   em 8080 → 404; token `app` em `/mcp` → 401; token `mcp` em `/chat` → 401).
3. Corpo acima do limite por rota → 413; GET com corpo → 413; sem `Content-Type` → 415;
   `Origin` presente → 403; cabeçalho > 8 KiB → 431.
4. Limites: excesso por token → 429 com `Retry-After`; 21 falhas/min do mesmo XFF → 429.
5. Log: captura de stdout durante a suíte inteira; nenhuma linha contém `fp(app|mcp|agd)_`,
   `Bearer`, texto de chat de teste, nome de exercício de teste.
6. MCP: chat concorrente durante revisão não entra em `consultas` da revisão; 21ª chamada na
   execução → `isError`; lote 11 → 400; argumento extra → erro; ferramenta fora da lista → erro.
7. Agente: resposta de 2 MiB do Hermes falso → `provedor_indisponivel` sem estourar memória.
8. `/status` não chama o Hermes falso de `/v1/responses` (contador = 0).
9. `config`: `HOST=0.0.0.0` → recusa iniciar; `FP_TOKENS_LEGADO=0` com `API_TOKENS` → recusa.

**Flutter (`flutter test`).**
10. Migração do token: SQLite com token → secure storage (mock) gravado, SQLite sem a chave;
    rodar 2× = mesmo estado; falha simulada no passo 2 não apaga.
11. Vínculo: credencial de `https://a.ts.net` não gera `Authorization` para `https://b.ts.net`.
12. `validarUrlIA`: `http://192.168.0.10` recusado em release.
13. Backup v2: ida e volta; senha errada; 1 byte alterado em cabeçalho, nonce, ciphertext e
    tag → recusado; params KDF fora da faixa → recusado; v1 lido; credenciais ausentes no
    banco exportado e removidas na importação; falha injetada após o `rename` → rollback
    restaura o banco original e remove fotos novas.
14. Manifesto: `allowBackup=false`, sem `usesCleartextTraffic=true`, `networkSecurityConfig`
    presente e com cleartext só para 127.0.0.1.
15. Ponte: `/rpc` sem MAC/MAC errado/ts velho/requestId repetido → recusado; segundo `/parear`
    na janela anula; janela expirada → 403; resposta assinada verificável.
16. Busca estática: nenhum `badCertificateCallback`, nenhum token literal no código.

**Relógio (`npm test`).** 17. app-side recusa resposta com MAC inválido e não confirma ACK.

**Pendentes de dispositivo/EC2 (não declarar aprovado sem execução real).**
18. Android real: Keystore, migração com o banco de produção copiado, pareamento com o relógio,
    HMAC no runtime do app-side, tempo do Argon2id.
19. EC2: `ss -ltnp`; varredura externa (`nmap -Pn -p- -6/-4` no IP público) sem portas;
    `curl` ao hostname sslip.io falha; `tailscale funnel status` vazio; testes do ACL passam no
    console; celular sem Tailscale não alcança a API; `systemd-analyze security` registrado;
    IMDSv2 (`curl 169.254.169.254` sem token falha; como `fp-hermes` falha sempre); EBS
    `Encrypted=true`; Hermes recusa executar comando; backup restaurado numa instância de teste.

**Riscos residuais conhecidos.**
| ID | Risco | Aceito porque / mitigação futura |
|---|---|---|
| R-01 | Conta Tailscale ou AWS comprometida dá acesso total | MFA; uso pessoal |
| R-02 | Provedor de LLM vê histórico de treino enviado | minimização; escolher provedor sem retenção |
| R-03 | App malicioso local com a porta 8765 ocupada vê o corpo de um pedido do relógio (resultado do treino) | MAC impede roubo de token e ACK falso; confidencialidade do corpo exigiria cifra no app-side |
| R-04 | Hermes comprometido pode exfiltrar por HTTPS (saída não filtrada por domínio) | sandbox, sem ferramentas; proxy de saída com allowlist como melhoria |
| R-05 | Backup v2 em uma passada limita tamanho a 512 MiB e usa memória | v3 em blocos se as fotos crescerem |
| R-06 | Hostname `*.ts.net` público nos logs de CT | nome não identificável; nada responde fora do tailnet |
| R-07 | Sessões do Hermes guardam conversas com dado de saúde na EC2 | 0700, EBS criptografado, retenção 90 dias |
| R-08 | Root/malware com acessibilidade no Android lê tudo | fora de escopo |
| R-09 | Chaves de config do Hermes não verificadas nesta fase | evidência obrigatória na Fase 4/6 |
| R-10 | Durante a janela de pareamento (120 s) um app local pode pedir `/parear` primeiro | o código só aparece no relógio de quem pediu; segundo pedido anula; o usuário só confirma se o código do relógio bater |
| R-11 | Argon2id e AES-GCM em Dart puro: tempo/memória no aparelho desconhecidos | Isolate; parâmetros no cabeçalho; medir no aparelho (meta ≤ 3 s) |
| R-12 | Filtros systemd (`SystemCallFilter`, `ProtectProc`, `IPAddressDeny`) não testados em Linux | `SystemCallErrorNumber=EPERM`; validar com `systemd-analyze security` e `journalctl` na instalação |
| R-13 | Sessões em andamento do Hermes após timeout podem consultar o MCP durante a próxima execução | quarentena de 30 s (agente.js) + captura por execução; resíduo aceito |

---

## 6. Decisões que dependem do usuário

1. Destino do backup do servidor: S3 (papel só-escrita, Object Lock) **ou** pull pela máquina admin via Tailscale.
2. Incluir ou não as sessões/memória do Hermes no backup do servidor (padrão: não incluir).
3. Abrir UDP 41641 no Security Group para conexão direta do WireGuard (padrão: fechado).
4. Aceitar o fallback v2a da ponte (token sem HMAC) se `@noble/hashes` não rodar no app-side.
5. Janela de manutenção para migrar o EBS para volume criptografado.
6. Corte único da ponte (FP + app-side atualizados juntos) — exige reinstalar os dois apps no mesmo dia.

---

## 7. Estado da implementação (Fase 4, fp-security)

Tudo abaixo está no código, **sem commit** (o coordenador integra). "Executado" = teste rodado nesta
máquina (Windows 11, Node 22.23, Flutter estável); nada rodou em Linux, Android real ou na EC2.

| Item | Arquivos | Estado |
|---|---|---|
| Tokens por hash + CLI + migração do legado | `servidor/src/tokens.js` | executado (testes) |
| Autenticação, 401 único, limites por token/rota, bloqueio por falhas (XFF só na pública) | `servidor/src/auth.js`, `app.js` (429), `index.js` | executado |
| Config: legado `FP_TOKENS_LEGADO`, recusa 0 + variáveis, `API_TOKENS` opcional | `servidor/src/config.js` | executado |
| MCP: captura por id de execução, 20 chamadas/execução, lote ≤ 10 | `servidor/src/mcp.js` | executado |
| Log: `tokenId/socket/rota/metodo`; valor com cara de credencial vira `[removido]` | `servidor/src/log.js` | executado |
| Deploy: systemd endurecido (8080/8081, IMDS bloqueado, `LoadCredential`), Tailscale Serve/ACL, UFW com confirmação, journald, logrotate (Hermes), unattended-upgrades, backup `age` + pull + restauração com rollback, `hermes/config.exemplo.yaml`, guia `INSTALACAO-EC2.md`; Caddyfile removido | `servidor/deploy/**` | estático testado; scripts só `bash -n`; **pendente EC2/Linux** |
| Credenciais Android: revisão, expurgo (`VACUUM`) após migrar, token da ponte | `lib/credenciais.dart`, `ajustes_sql.dart`, `banco.dart` (`expurgarApagados`) | executado (mock do Keystore) |
| Manifest: sem cleartext global, `rede.xml`, `<queries>` Tailscale; canal `fp/tailscale` com allowlist | `AndroidManifest.xml`, `res/xml/rede.xml`, `MainActivity.kt` | estático testado; **pendente aparelho** |
| Backup v2 (Argon2id + AES-256-GCM), v1 lido, credenciais fora, fotos validadas, rollback | `lib/backup.dart`, `main.dart` (senha) | executado sem SQLite; **restauração real pendente aparelho** |
| Ponte v2: pareamento com código, HMAC pedido/resposta, anti-reenvio, pausa por falhas | `lib/ponte.dart`, `main.dart` (Parear/Confirmar) | executado (servidor HTTP real em loopback) |
| app-side v2 com `@noble/hashes@1.8.0` | `app-relogio/app-side/index.js`, `package.json` | executado em Node; **runtime Zepp pendente** |

Correção incidental: `backup.dart` aceitava banco até v6, mas a Fase 3b criou a v7 — backups novos
seriam recusados na restauração. Agora aceita até 7.

Achados novos: (P3) `hash_canonico.dart` implementa SHA-256 à mão para o hash de sincronização
(integridade, não segredo; tem teste dourado) — trocar por `package:crypto` quando a Fase 5 mexer
nele. (P3) `app-relogio/node_modules/` versionado: `npm install` reescreveu fins de linha e trouxe
`@noble/hashes` não versionado.

## 8. Auditoria (Fase 6, fp-security, sobre HEAD 7812b31)

Escopo: diff `ff58787..HEAD` (código da Fase 3 não auditado antes: `app.js`, `rotas.js`, `consultas.js`,
`memoria.js`, `historico.js`, `agente.js`, `validar.js`, `prompt.js`; `sincronia.dart`, `conectividade.dart`,
`ia_api.dart`, `ia_chat.dart`, `repositorio_banco.dart`, `transporte_http.dart`) contra §3, mais a varredura
de todo o histórico Git da branch.

### 8.1 Achados

| ID | Sev. | Achado | Estado |
|---|---|---|---|
| A-01 | P1 | O Hermes consulta o MCP com **um** token `mcp` fixo (de um usuário). Com AGENTE_URL ligado, chat e revisão de **outro** usuário do app eram respondidos com os dados do dono do token (vazamento entre usuários; a evidência da revisão ficava vazia e o chat não valida evidência). | **Corrigido**: `config.agente.usuario` (`AGENTE_USUARIO`); `index.js` deduz do `tokens.sqlite` quando há exatamente 1 usuário com token mcp ativo e **recusa subir** se houver 0 ou 2+ sem `AGENTE_USUARIO`; `agente.conversar` recusa outro usuário (`agente_outro_usuario`, sem chamar o Hermes); `POST /chat` de outro usuário = 403 `agente_indisponivel_para_usuario`. Multiusuário real exige um Hermes (e token mcp) por usuário. |
| A-02 | P3 | Esquema MCP: `desde` de `resumo_do_periodo`/`historico_de_medidas` sem `maxLength`/`pattern` (o valor já era validado por `dataParaMs` e truncado; sem impacto). | Corrigido (`...DATA`). |
| A-03 | P3 | `ehLoopback` aceita o nome `localhost` (depende do `/etc/hosts`). O deploy usa `127.0.0.1` e o teste estático exige isso. | Aberto (registrado). |
| A-04 | P3 | `POST /avaliar` em modo agente de usuário que não é o dono responde como IA indisponível (502), não 403. | Aberto (sem vazamento; só mensagem). |

Sem achado nos demais pontos revisados:
- SQL: tudo parametrizado. As interpolações são de listas fixas de tabelas, `COLS_CHAT` constante, placeholders `?` gerados ou `PRAGMA user_version` numérico.
- IDOR: o usuário vem sempre do token; nenhuma ferramenta MCP aceita `usuario`, e todas as consultas recebem `usuario` do autenticador.
- Limites:
  - chat: `limite` de 1 a 100, mensagem até 2000 caracteres, 30 por hora;
  - `caixa/lido`: até 200 ids;
  - MCP: lote de até 10, 20 chamadas por execução, 64 KiB;
  - corpos por rota.
- Erros: as mensagens de `Invalido` ecoam só nomes de campo ou `idSeguro`; erros 500 são genéricos; o MCP devolve "Erro interno" fora de `ErroFerramenta`.
- Texto livre: `limpar` remove caracteres de controle e põe teto de 80/300.
- Prompt injection: o modelo só lê. Ações viram sugestões validadas por `validar.js` e só alteram a ficha com o aceite do usuário. Nada vindo do servidor grava a ficha sozinho no app.
- Redirecionamento: `followRedirects=false` em `TransporteHttp` e `ProvedorHttp`; o token só segue para a própria origem.
- Timing: `timingSafeEqual` / `igualConstante`.

### 8.2 Validações exigidas (real = executado aqui; simulado = sem o serviço real; pendente)

| Validação | Tipo | Teste / resultado |
|---|---|---|
| API não pública: bind | **real** | `auditoria.test.js` sobe `src/index.js` em processo próprio: as portas pública e interna aceitam conexão em 127.0.0.1 e a recusam em todo IPv4 não-loopback da máquina. `HOST=0.0.0.0` faz o processo terminar com erro antes de abrir a porta. |
| API não pública: deploy | real (estático) | Nenhum arquivo de `deploy/` nem `.env.example` liga `FP_PERMITIR_HOST_EXTERNO` ou usa HOST diferente de 127.0.0.1. Continua valendo o teste de deploy da Fase 4 (Serve só para 8080, sem Funnel/Caddy, ACL). Na EC2: **pendente** (`ss -ltnp`, `nmap` de fora). |
| Autenticação em todas as rotas | **real** | Percorre `ROTAS` inteira: 15 rotas × (sem token, lixo, revogado, cada tipo errado) → 401. Com a credencial certa, a rota existe; no outro socket, 404. Só `/saude` (interna) é aberta. |
| Revogação de tokens | **real** | Revogado = 401 na requisição seguinte, em todas as rotas, além dos testes da Fase 4. Teste Dart de integração com revogação (Fase 5). |
| Certificado inválido no cliente Dart | **real** | `tls_test.dart`: certificados gerados no teste pelo openssl local (EC P-256, 2 dias). Servidor `HttpServer.bindSecure` real. Casos: (1) autoassinado → `TransporteHttp` e `ProvedorHttp` recusam e o servidor não recebe nenhum pedido (o token não sai); (2) CA confiável com hostname errado → `HandshakeException`, com controle: mesma CA e hostname certo dá 200; (3) CA desconhecida pelo sistema → recusado; (4) estático: `lib/` sem `badCertificateCallback`/`HttpOverrides`/`SecurityContext`. Sem openssl, o grupo é pulado com o motivo. |
| Backups sem credenciais | **real** | `auditoria_test.dart`: decifra o v2 e procura nos bytes de todas as entradas os ajustes `*token*/*segredo*/*chave*/*senha*` e o token do Keystore → ausentes. A cópia é limpa, o banco em uso não. As exportações (`prepararEnvioHistorico`, `exportarParaIA`, `exportarFichas`) também não levam segredos. |
| Senha de backup incorreta | **real** | `abrirBackup`/`restaurar` → `SenhaOuArquivoInvalido`, banco intacto (este teste e `banco_real_test`). |
| Isolamento do Hermes | real (estático) / **pendente** | Unidade systemd (sandbox, IMDS bloqueado, `InaccessiblePaths`) e `config.exemplo.yaml` (`api_server: []`, MCP só 8081, memória e skills desligadas) testados como texto. Novo: o agente atende só o dono do token mcp (A-01). Validar as chaves no Hermes instalado = S-01, **P0 pendente**. |
| Proteção do MCP | **real** | Por HTTP: todas as ferramentas têm `additionalProperties:false`, nenhuma aceita `usuario`, nomes sem verbo de escrita e strings com `maxLength` ≤ 200. Entradas hostis (`' OR 1=1`, `DROP TABLE`, `%`, `_`, NUL, 5000 caracteres) em todo argumento de texto não produzem erro de SQL nem stack. Os dados de outro usuário (com nomes de "prompt injection") nunca aparecem; controle: o próprio dono vê os dele. Limites e isolamento por execução: testes da Fase 4. |
| Recuperação após falhas | real / pendente | Rollback da restauração, queda no meio do PUT /historico e reinstalação do servidor com reenvio já são cobertos por testes reais (Fases 4 e 5). `fp-restaurar.sh` e `fp-backup.sh` só passaram por `bash -n`; **pendente** em Linux/EC2. |
| Segredos no Git | **real** | Ver 8.3. |

### 8.3 Varredura do histórico Git

Comando: `git log -p` de toda a branch (54 commits, ~4,3 MB de patch, sem `app-relogio/node_modules`), com
regex para:
- chaves de provedor: `nvapi-`, `sk-`, `sk-or-v1-`, `ghp_`, `AKIA`/`ASIA`, `xox*-`, bot Telegram, `tskey-`, `AGE-SECRET-KEY-1`;
- `-----BEGIN … PRIVATE KEY-----`;
- tokens `fp(app|mcp|agd)_…` e `fpponte_`;
- `VAR=valor` das variáveis sensíveis;
- IPv4, `*.ts.net`, `sslip.io`/`nip.io`, `amazonaws.com`, e-mails;
- nomes de arquivo `.env`, `.pem`, `.key`, `.p12`, `.jks`, `.db`, `.sqlite`, `id_rsa`.

Resultado:
- **nenhum segredo real**;
- único token no formato: fixture `fpapp_0123456789ab_AAAA…` (teste);
- variáveis só com placeholders (`SEU_TOKEN`, `nvapi-...`, `<API_SERVER_KEY>`);
- IPs: 127.0.0.1, 169.254.169.254 (bloqueio IMDS), 10.0.2.2 (emulador), 0.0.0.0 (asserções), 192.168.0.10 e 100.x (casos de teste);
- hostnames só de exemplo (`fp.exemplo.ts.net`, `fp.tail1234.ts.net`…);
- nenhum `.env`/`.db`/`.pem`/chave versionado; só `.env.example`.

Hashes de 40/64 hex no histórico são `revision:` do `.metadata` do Flutter e `sha256:` do `pubspec.lock`.

### 8.4 Contagem dos testes desta fase (execução real, Windows)

- Servidor `npm test`: **117/117**. Novos em `test/auditoria.test.js`: rotas, bind real, deploy estático, MCP hostil, A-01 ×2, varredura de log.
- `e2e/semanal_e2e.js`: ok.
- Flutter `analyze`: sem problemas. `flutter test`: **107/107**. Novos: `tls_test.dart` 5, `auditoria_test.dart` 2.
- Relógio `npm test`: **54/54**.

### 8.5 Riscos residuais e o que bloqueia produção

Bloqueia produção (P0/P1):
- **S-01 (P0)**: provar no Hermes instalado que `platform_toolsets.api_server: []` deixa o agente sem terminal, arquivos ou web, e que só o MCP `ficha` está exposto. Evidência: `hermes tools list` ou equivalente, e uma tentativa de usar terminal que falha.
- Na EC2, antes de abrir para o celular:
  - `ss -ltnp` mostra só 127.0.0.1:8080/8081/8642;
  - porta 8080 fechada para fora;
  - `tailscale serve status` sem Funnel;
  - `systemd-analyze security fp fp-hermes`;
  - restauração de teste com `fp-restaurar.sh`.

Riscos residuais:
- os R-01..R-13 de §5 continuam valendo;
- R-14: multiusuário com agente exige um Hermes por usuário (A-01 só impede o vazamento);
- R-15: o teste de certificado usa o openssl local; no Android a verificação é a do sistema, confirmar no aparelho com hostname errado.
