# PROGRESSO — Estabilização v4 para produção

Branch: `v4-estabilizacao`. Coordenador: sessão principal. Agentes: `fp-developer`
(sonnet) e `fp-security` (opus), definidos em `.claude/agents/`.
Atualize este arquivo ao fim de cada etapa. Outra sessão deve conseguir continuar daqui.

## Estado das fases

| Fase | Responsável | Estado |
|---|---|---|
| 1 Análise, versionamento, plano | coordenador | concluída |
| 2 Requisitos e contratos de segurança | fp-security | concluída (SEGURANCA.md revisado pelo coordenador) |
| 3a Servidor: rotas, sync, memória do Hermes | fp-developer | concluída (npm test 93/93; Flutter = 3b pendente) |
| 3b Flutter (contratos da 3a, Credenciais, chat, conectividade) | fp-developer | concluída no código (analyze limpo, flutter test 57/57); falta aparelho real. Backup/ponte = Fase 4 |
| 4 Componentes críticos de segurança | fp-security | concluída no código (servidor 108/108, Flutter 77/77, relógio 54/54); falta EC2/aparelho |
| 5 Integração e testes funcionais | fp-developer | concluída no código (servidor 110/110 + e2e, relógio 54/54, Flutter 100/100, analyze limpo); falta Linux/EC2/aparelho/Hermes real |
| 6 Auditoria de segurança | fp-security | concluída no código (servidor 117/117 + e2e, Flutter 107/107, relógio 54/54, analyze limpo); 1 P1 corrigido (A-01); S-01 (P0) e verificações na EC2 pendentes |
| 7 Revisão independente e documentação | coordenador | concluída (correção do 413 sem drenar corpo, A-03, relatório de testes com o item 11) |

## Resumo técnico (para os agentes — evita releitura)

- **Servidor** (`servidor/`, Node >= 22.13, ESM, sem dependências npm). `src/index.js` sobe
  `src/app.js` (HTTP puro). Rotas: `/saude`, `/mcp` (JSON-RPC, token do agente),
  `/uso`, `/interno/agendar|estado` (AGENDA_SEGREDO), `/historico` PUT/DELETE,
  `/historico/estado`, `/automatico/config`, `/chat` GET/POST, `/caixa`, `/caixa/lido`,
  `/automatico/rodar-agora`, `/avaliar`. Tokens do app em `API_TOKENS` (texto puro no env).
- Persistência: `historico.js` = SQLite (`node:sqlite`) com sessões, esforço, versões de
  ficha, planos, medidas, perfil, relatórios. `armazem.js` = JSON atômico (caixa, uso,
  snapshots). `consultas.js` = ferramentas somente leitura; `mcp.js` = servidor MCP;
  `agente.js` = cliente do Hermes Agent; `hermes.js` = adaptador OpenAI-compatível
  (tem fallback `mock.js`); `automatico.js` = agendador semanal; `prompt.js`, `resumo.js`
  (estatísticas determinísticas), `validar.js` (validação), `uso.js` (custos).
- (Corrigido na Fase 4) `mcp.js` guardava a captura por usuário; agora é por execução.
- Deploy atual: Caddy público (sslip.io) com lista de rotas, `fp.service` (usuário fp,
  /opt/fp), `fp-hermes.service` (usuário fp-hermes, `hermes gateway run`), configs em
  `/etc/fp/*.conf`. Timer `agendar.timer`.
- **Flutter** (`app-celular/`): SQLite v6 em `lib/banco.dart` (migrações incrementais
  `CREATE TABLE IF NOT EXISTS`). Personal: `ia_api.dart` (HTTP), `ia_nucleo.dart`
  (validação Dart, espelha `validar.js`), `ia_auto.dart` (sincronização em lotes +
  caixa), `ia_chat.dart`, `tela_ia.dart`, `home_ia.dart`. `ponte.dart` = servidor HTTP
  local 127.0.0.1:8765 para o app-side Zepp, com **token fixo** no código.
  `backup.dart` = `.fichabackup` (banco + fotos, sem criptografia). `ia_token` fica no SQLite.
- **Relógio** (`app-relogio/`): Zepp OS, `npm test` 50 testes. Não alterar lista/pausa.
- Testes executados na Fase 1: servidor `npm test` **69/69**. `e2e/semanal_e2e.js` falhou
  no Windows (spawn de `process.execPath` aponta para node inexistente) — investigar.

## Fase 3a — servidor (concluída; commitada)

**Arquivos novos:** `src/rotas.js` (tabela de rotas), `src/ambiente.js` (HERMES_MODO obrigatório, FUSO_IANA, PORT_INTERNA), `src/fuso.js` (fuso IANA),
`src/memoria.js` (recomendações, resumos, fatos), `test/fase3.test.js` (24 testes), `test/fixtures/perfil-ficticio/gerar.js` (6 meses, seed fixa).
**Alterados:** app.js (2 sockets 8080/8081, `autenticar(req,tipos)` injetável, `/status`, paginação do chat), agente.js (fila por usuário, 4 globais, teto 1 MiB, quarentena 30 s,
`estado()`), automatico.js/notificar.js (agenda por fuso IANA, aviso genérico, aguarda treino declarado), historico.js (migração v2 por `user_version`, conflitos, confirmação por
registro, marcadores, consentimentos, config versionada), consultas.js (11 ferramentas de esquema estrito), validar.js (3 ações, fatos por sessão, chaves de aplicação recusadas),
prompt.js (PROMPT_PERSONAL), hermes.js (sem simulador fora do modo demo), index.js, e2e/semanal_e2e.js (Windows e Linux).
**Decisões:** erro em UM registro rejeita só ele (200 + `rejeitados` com motivo); ficha com mesma revisão e conteúdo diferente = conflito (não confirmada, não sobrescrita; o app
decide com `resolverConflitos`); `medidasAutorizadas:true` legado não desfaz revogação feita pelos consentimentos; deload = volume baixo com frequência normal (volume baixo por falta é
`semanaComFalta`); `/interno/*` sem segredo válido agora dá 401 (antes 404), como na tabela §3.3; simulador só com `HERMES_MODO=demo` (resposta `simulada:true`).
**Interfaces para a Fase 4 (não implementadas aqui):** `criarApp({autenticar})` (hoje `autenticarPadrao` por token do config); `mcp.iniciarExecucao({execucao,usuario,ate})` (agente.js usa se existir,
senão `iniciarCaptura`); limites de taxa/falhas de login da tabela §3.3 não aplicados (auth.js); `mcp.js` ainda não limita 20 chamadas/execução; `tools/list` tem 11 ferramentas (SEGURANCA §3.10 dizia 4: atualizar).
**Testes reais (Windows):** `npm test` 93/93 (14 agente + 55 app + 24 fase3); `node e2e/semanal_e2e.js` ok. Nenhuma chamada paga; Linux não executado.

## Fase 3b — Flutter (concluída no código; commitada)

**Dependências:** `share_plus ^12.0.2` (a ^13 exige win32 incompatível com `file_picker`), `file_picker` resolve em 11.0.3 (`FilePicker.pickFiles`, sem `.platform`), `flutter_secure_storage ^10.3.4`.
`analysis_options.yaml`: exclui `teste_dart/` e `tool/` (scripts avulsos) e silencia 6 lints de estilo antigos (P3).
**Novos:** `credenciais.dart` (token no Keystore ligado à ORIGEM; trocar a URL apaga o token; `migrarDoSqlite` idempotente, só apaga do SQLite depois de reler; Keystore falho = "não configurado", nunca volta ao SQLite),
`ajustes_sql.dart`, `hash_canonico.dart` (SHA-256 e JSON canônico puros em Dart, iguais ao servidor: teste dourado gerado pelo próprio `historico.js`), `sincronia.dart` (motor testável: `Transporte`/`RepositorioSync` injetáveis),
`transporte_http.dart` (HTTP real: token só para a origem certa, sem redirecionar, teto 4 MiB, 30 s), `repositorio_banco.dart`, `conectividade.dart` (estado, backoff, indicador, botão Tailscale).
**Alterados:** `banco.dart` (v7), `ia_auto.dart` (usa o motor), `ia_api.dart` (https só; token via Credenciais; 502 e `simulada`), `ia_plano.dart` (4 consentimentos independentes, token no cofre, conflitos, fichas ausentes, recusados),
`ia_nucleo.dart` (recusa chaves de "aplicado" no topo e em cada sugestão), `ia_chat.dart` (recentes, `antes`, acompanha por id, 8000 caracteres, texto puro), `main.dart` (migração antes de tudo, indicador, gatilhos), `perfil.dart` (só um ignore).
**Migração v7 (só `CREATE TABLE IF NOT EXISTS`, nada apagado):** `conflitos_ia(id,tipo,hash_servidor,hash_enviado,detectado_em,decisao,resolvido_em)` e `sync_rejeitados(chave,tipo,id,motivo,em)`. Mesma rotina em `onCreate` e `onUpgrade`.
**Contrato:** só o `confirmados` por registro vira "enviado"; `rejeitados` e `conflitos` ficam guardados e visíveis; conflito de ficha nunca sobrescreve (usuário escolhe `usar_enviado` ou `manter_servidor`, vai em `resolverConflitos`);
`declarado` em todo envio; `/historico/estado` compara contagens e, se divergir (ou a cada 12 h), `?detalhe=1` reenvia só os ids com hash diferente; config com `baseRevisao` e 409 adota a efetiva; `simulada`/`aviso` da caixa marcam a avaliação.
**Conectividade:** sincroniza ao abrir, ao voltar ao app, ao receber treino do relógio e ao recuperar conexão (debounce 2 s); falha = espera 5 s·2^n, teto 15 min, jitter ±20 %; usa `GET /status`; nunca chama a IA; treino offline intocado.
**Testes reais (Windows):** `flutter analyze` sem problemas; `flutter test` 57/57 (credenciais 7, hash dourado 4, sincronia 18, conectividade 15, validador 7, widget 6 com o teste de URL atualizado para https-only). Servidor falso e modelo falso, nenhuma chamada paga.
**Não executado:** `teste_dart/rodar_todos.sh` (precisa de `libsqlite3.so.0` do Linux; no Windows os 7 arquivos falham ao abrir o banco; compilam com as importações novas); migração v7 em SQLite real e telas em aparelho; Keystore real; botão Tailscale.
**Pedidos à Fase 4:** (1) canal nativo `fp/tailscale` (`abrir`, argumento `pacote`) na MainActivity e `<queries><package android:name="com.tailscale.ipn"/></queries>` no manifest; sem eles o botão mostra "abra o Tailscale manualmente";
(2) revisar `credenciais.dart` e o comportamento do `flutter_secure_storage` 10 no Android (Keystore, backup automático desligado para `fp.*`); (3) `ponte.dart` ainda usa token fixo e `backup.dart` não criptografa (`fp.ponte.v1` já reservada em `Credenciais`).

## Fase 4 — segurança (concluída no código; commitada)

**Servidor:** `src/tokens.js` (novo: `fp<tipo>_<id>_<segredo>`, SHA-256 com domínio, `dados/tokens.sqlite`, CLI `criar|listar|revogar|importar-env`),
`src/auth.js` (novo: `criarAutenticador`; 401 idêntico; limites por token/rota da tabela §3.3; 20 falhas/min por IP do X-Forwarded-For só na socket pública → 429 por 10 min),
`app.js` (usa auth.js; 429 com Retry-After; `igual`/`sha256` locais removidos), `index.js` (abre tokens.sqlite, exige token app ativo ou legado), `config.js` (`FP_TOKENS_LEGADO`,
recusa 0 + variáveis, `API_TOKENS` deixou de ser obrigatório), `mcp.js` (`iniciarExecucao`, captura por execução, 20 chamadas/execução, lote ≤ 10), `log.js` (campos `tokenId/socket/rota/metodo`;
valor com cara de credencial vira `[removido]`), `e2e/semanal_e2e.js` (FP_ARQUIVO_TOKENS no temporário), `.env.example`.
**Deploy:** `deploy/ec2/etc/systemd/system/{fp,fp-hermes,agendar}.service` endurecidos (8081 interno, IMDS bloqueado, `LoadCredential` para o token agd, `InaccessiblePaths`),
`deploy/fp.service`/`agendar.service` = cópias; Caddyfile **removido**; `tailscale/acl.hujson` + `serve.sh`; `ufw.sh` (só fecha SSH público com confirmação digitada);
`journald.conf.d/fp.conf`, `logrotate.d/fp` (logs do Hermes), `apt.conf.d/52fp-unattended`; `backup/fp-backup.{sh,service,timer}` (age com chave pública), `fp-puxar-backup.sh` (pull pela máquina admin),
`fp-restaurar.sh` (MANIFEST + integrity_check + /status em portas temporárias; `--aplicar` com rollback); `hermes/config.exemplo.yaml` (toolsets vazios, memória/skills off, max_turns 10 — "a validar");
`INSTALACAO-EC2.md` (passo a passo; SSH público só fecha depois de validar VPN e SSM). `testar-ec2.sh` usa 8081 e Bearer fpagd_.
**Flutter:** `backup.dart` v2 (Argon2id 19 MiB/t2/p1 + AES-256-GCM, cabeçalho em AAD, v1 lido com aviso, credenciais removidas na exportação e importação, fotos JPEG ≤ 20 MiB,
`trocarComRollback`, `limparTemporarios`; aceitava só banco ≤ v6 → corrigido para v7), `ponte.dart` v2 (pareamento 120 s + código de 6 dígitos + confirmação; HMAC no corpo; anti-reenvio; pausa após 20 falhas;
mensagens fixas), `main.dart` (senha do backup 2×, Parear/Confirmar/Cancelar, limpeza de `backup_tmp` no início), `credenciais.dart` (VACUUM após migrar; `tokenPonte` tolerante),
`ajustes_sql.dart` + `banco.dart` (`expurgarApagados`), `AndroidManifest.xml` (sem `usesCleartextTraffic`, `networkSecurityConfig`, `<queries>` Tailscale), `res/xml/rede.xml`, `MainActivity.kt` (canal `fp/tailscale`, allowlist).
**Dependências novas:** Flutter `cryptography ^2.9.0`, `crypto ^3.0.8`; relógio `@noble/hashes 1.8.0` (exata). Nenhuma no servidor.
**Relógio:** `app-side/index.js` v2 (pareamento, HMAC, resposta sem MAC nunca vira ACK); páginas do relógio **não** alteradas.
**Testes reais (Windows):** servidor `npm test` 108/108 (14 novos em `test/seguranca.test.js` + 1 estático do deploy); `node e2e/semanal_e2e.js` ok; Flutter `analyze` limpo, `flutter test` 77/77
(novos: `backup_v2_test` 9, `ponte_test` 7, `manifesto_test` 4; credenciais +expurgo); relógio `npm test` 54/54 (app-side 7). Vetores HMAC cruzados Dart ↔ Node.
**Simulado/pendente:** scripts de deploy só `bash -n` (sem age/zstd/systemd aqui); restauração com SQLite real, Keystore, Argon2id no aparelho, canal Tailscale e app-side no runtime Zepp (BigInt) — aparelho;
toolsets do Hermes, `systemd-analyze security`, nmap externo — EC2. Uma execução de `npm test` do servidor travou uma vez (cancelada; as seguintes passaram) — observar na Fase 5.

## Fase 5 — integração e testes funcionais (concluída no código; commitada)

**Novos testes (Flutter):** `integracao_servidor_test.dart` (11; sobe o servidor Node real via `servidor/e2e/ajudante_dart.mjs`, `HERMES_MODO=demo`, banco temporário, token criado por `tokens.js`, cliente Dart real + SQLite real),
`banco_real_test.dart` (8; migrações v1/v6 para v7, offline, backup v2, restauração e rollback pela API pública), `ponte_relogio_real_test.dart` (4; app-side real em Node via `app-relogio/test/cliente_ponte.mjs` contra a ponte.dart real).
**Servidor:** `test/fase5.test.js` (2: zero chamadas ao modelo em sync/estado/status/caixa/uso/chat/config; 8 execuções MCP simultâneas sem mistura). Agendador, memória, custos e MCP por execução já estavam cobertos (fase3/app/seguranca) e foram conferidos.
**Infra de teste:** `sqflite_common_ffi` em dev_dependencies (o pacote `sqlite3` baixa o binário pelo hook oficial do pub; nada de fonte não oficial); `teste_dart/rodar.sh` grava o mapa de pacotes em arquivo temporário e usa caminho Windows (`teste_dart/packages.json` saiu do Git e do .gitignore);
`.gitattributes` força LF em *.sh, *.service, *.timer, *.yaml, *.yml, *.hujson e deploy/**.
**Docs:** `docs/GUIA-HERMES-MCP.md`, `docs/GUIA-TAILSCALE-ANDROID.md`, `docs/RELATORIO-TESTES.md`; atualizados `servidor/LEIA-ME.md` (sem Caddy, tokens por CLI) e `docs/PROJETO.md` (estado de 17/12).
**Defeitos:** nenhum em criptografia/auth/tokens/ponte/backup cifrado. Corrigido: `rodar.sh` reescrevia arquivo versionado (P2). Sem conserto (P3): `teste_dart/tool/verificar_backup.dart` usa a API do backup v1; `hash_canonico.dart` ainda implementa SHA-256 à mão (`package:crypto` já é dependência; teste dourado cobre).
**Não executado:** `rodar_todos.sh` (precisa de Linux); Linux/EC2/Hermes real/aparelho/relógio físico/custo real. Detalhe em `docs/RELATORIO-TESTES.md`.

## Fase 6 — auditoria de segurança (concluída no código; commitada)

Detalhes em SEGURANCA.md §8.

**Escopo:** diff `ff58787..HEAD` e todo o histórico Git da branch.

**Achados e correções:**
- **A-01 (P1), corrigido.** Com o agente ligado, um usuário que não é o dono do token mcp do Hermes recebia respostas feitas com os dados do dono.
  - Agora existe `AGENTE_USUARIO`, deduzido do `tokens.sqlite` quando há um único dono; o servidor não sobe se o dono for ambíguo.
  - `POST /chat` de outro usuário recebe 403.
  - `agente.conversar` recusa outro usuário sem chamar o Hermes.
  - Arquivos: `servidor/src/{config,agente,app,index}.js`, `.env.example`, `docs/GUIA-HERMES-MCP.md`.
- **A-02 (P3), corrigido.** Faltava `maxLength`/`pattern` em `desde` no esquema MCP.
- **A-03 e A-04 (P3), abertos.** `localhost` é aceito como loopback; `/avaliar` de usuário que não é o dono responde 502 em vez de 403.

**Novos testes:**
- `servidor/test/auditoria.test.js` (7): auth percorrendo toda a tabela de rotas, bind real de `src/index.js`, deploy estático, MCP com entrada hostil e isolamento entre usuários, A-01 ×2, log.
- `app-celular/test/tls_test.dart` (5): servidor TLS local com certificados gerados pelo openssl no teste (autoassinado, hostname errado, CA desconhecida); estático sem `badCertificateCallback`.
- `app-celular/test/auditoria_test.dart` (2): backup v2 decifrado e exportações sem credenciais; senha errada recusada.

**Varredura do Git:** nenhum segredo, chave, `.env`, `.db` ou `.pem`, IP real ou hostname real. Só fixtures e placeholders.

**Suítes (real, Windows):**

| Suíte | Resultado |
|---|---|
| Servidor | 117/117 + e2e ok |
| Flutter | analyze limpo, 107/107 |
| Relógio | 54/54 |

**Bloqueia produção:**
- S-01 (P0): validar no Hermes instalado que ele não tem ferramentas além do MCP.
- Verificações na EC2: `ss -ltnp`, Serve sem Funnel, `systemd-analyze security`, restauração de teste.
- Não executado: Linux/EC2, Hermes real, aparelho e relógio físicos.

## Decisões técnicas

1. Servidor oficial = ZIP `fp-servidor-ec2.zip` → `servidor/`. Hostname público trocado por
   placeholder. `.gitignore` reescrito (havia trecho em UTF-16).
2. App Flutter oficial = `app-celular/` da raiz; relógio = `app-relogio/` da raiz.
   `teste-backup/` não é base.
3. Subagentes chamados com modelo explícito (sonnet/opus). Sem agentes extras.

## Fase 7 — revisão independente (coordenador)

- Reexecutei todas as suítes após cada fase (nunca aceitei só o relatório do agente).
- Achado novo: `npm test` falhava ~1 em 8 execuções (`fetch failed`). Causa: o servidor respondia 413
  e fechava a conexão sem drenar o corpo, gerando RST; o app veria "falha de rede" e repetiria o envio
  indefinidamente. Corrigido em `servidor/src/app.js` (drena até 2 MiB antes de responder). 6 execuções
  seguidas sem falha.
- A-03 (P3) corrigido: `localhost` não conta mais como loopback (`servidor/src/ambiente.js`).
- Varredura própria do histórico da branch (padrões de chaves de provedores, AWS, age, Tailscale,
  GitHub, Telegram, IP público antigo, arquivos .env/.db/.pem/.jks): nada encontrado.
- `docs/RELATORIO-TESTES.md`: correspondência linha a linha com o item 11 do pedido.

## Commits (branch v4-estabilizacao)

`git log --oneline 433afe2..HEAD` lista todos. Principais: 4481494 (servidor importado), ff58787
(SEGURANCA.md), ec86267..7316d55 (Fase 3a), 771c0c3..4a93b2b (Fase 3b), 285b780..ff947c0 (Fase 4),
ae907ab..7812b31 (Fase 5), auditoria da Fase 6 e revisão da Fase 7 em seguida.

## Testes (última execução, Windows 11, Node 22.23, Flutter estável)

| Suíte | Tipo | Resultado |
|---|---|---|
| Servidor `npm test` | real (modelo falso) | 117/117 |
| Servidor `e2e/semanal_e2e.js` | real (modelo falso) | ok |
| Relógio `npm test` | real (mocks do Zepp) | 54/54 |
| Flutter `analyze` / `test` | real | sem problemas / 107/107 |
| Linha de base antes do trabalho | real | servidor 69/69; relógio 50/50; Flutter não resolvia dependências |

Detalhe real/simulado/pendente: `docs/RELATORIO-TESTES.md`.

## Pendências (P0–P3)

**P0 — bloqueia produção**
- S-01: provar no Hermes instalado na EC2 que o agente não tem terminal, arquivos nem web, só o MCP
  `ficha` (`servidor/deploy/hermes/config.exemplo.yaml` está marcado "a validar").

**P1 — impede uso confiável em produção (validações críticas não realizadas)**
- EC2: aplicar `servidor/deploy/INSTALACAO-EC2.md`; conferir `ss -ltnp` só 127.0.0.1, `tailscale serve status`
  sem Funnel, Security Groups IPv4/IPv6, `systemd-analyze security`, backup `age` e uma restauração de teste.
- Em produção com agente: definir `AGENTE_USUARIO` (ou um único dono de token mcp).
- Aparelho Android: Keystore real, migração do `ia_token`, tempo do Argon2id (meta ≤ 3 s), canal Tailscale,
  VPN sempre ativa, telas novas, instalação do APK assinado com a chave definitiva.
- Relógio físico / runtime Zepp: app-side v2 (`@noble/hashes` precisa de BigInt) e pareamento. Celular e
  relógio devem ser atualizados juntos.
- Hermes real: nomes de configuração, `/health`, memória e custo real (sem chamadas pagas até agora).

**P2**
- A-04: `/avaliar` de outro usuário responde 502 em vez de 403 (não vaza dados).
- `teste_dart/tool/verificar_*` exigem Linux; `verificar_backup.dart` usa a API do backup v1.
- Migração do EBS para volume criptografado (procedimento documentado; janela do usuário).

**P3**
- `hash_canonico.dart` implementa SHA-256 à mão (coberto por teste dourado; trocar por `package:crypto`).
- Lints de estilo antigos silenciados em `analysis_options.yaml`.
- `teste-backup/app-celular/` não versionado, fora do escopo.

## Próximas tarefas

1. S-01 e verificações na EC2 seguindo `servidor/deploy/INSTALACAO-EC2.md` (sem fechar o SSH antes de
   validar a VPN).
2. Instalar o APK e o app do relógio juntos; seguir `docs/GUIA-TAILSCALE-ANDROID.md`.
3. Validar o Hermes real com `docs/GUIA-HERMES-MCP.md` (uma avaliação de teste com limite de gasto baixo).

## Conclusão

As sete fases foram concluídas no código e na documentação.

**ENTREGA FINAL PRONTA PARA REVISÃO EXTERNA**

Não está pronta para produção: há uma pendência P0 (S-01) e validações P1 que dependem da EC2,
do aparelho Android, do relógio físico e do Hermes real.

### Decisões padrão do coordenador para SEGURANCA.md §6 (revisáveis pelo usuário)

1. Backup do servidor: pull pela máquina administrativa via Tailscale (sem custo AWS adicional). S3 fica documentado como opção.
2. Sessões internas do Hermes fora do backup (a memória oficial está no banco do FP).
3. UDP 41641 fechado (DERP funciona; abrir é otimização opcional).
4. Ponte Zepp: HMAC é o alvo; se `@noble/hashes` não rodar no app-side, token por instalação via pareamento, registrado como risco residual.
5. Migração do EBS para volume criptografado: procedimento documentado; execução na janela do usuário.
6. Ponte: celular e relógio atualizados juntos (documentado no guia).
