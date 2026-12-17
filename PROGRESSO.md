# PROGRESSO — Estabilização v4 para produção

Branch: `v4-estabilizacao`. Coordenador: sessão principal. Agentes: `fp-developer`
(sonnet) e `fp-security` (opus), definidos em `.claude/agents/`.
Atualize este arquivo ao fim de cada etapa. Outra sessão deve conseguir continuar daqui.

## Estado das fases

| Fase | Responsável | Estado |
|---|---|---|
| 1 Análise, versionamento, plano | coordenador | concluída |
| 2 Requisitos e contratos de segurança | fp-security | concluída (SEGURANCA.md; aguarda revisão do coordenador) |
| 3a Servidor: rotas, sync, memória do Hermes | fp-developer | concluída (npm test 93/93; Flutter = 3b pendente) |
| 3b Flutter (contratos da 3a, Credenciais, chat, backup) | fp-developer | pendente |
| 4 Componentes críticos de segurança | fp-security | pendente |
| 5 Integração e testes funcionais | fp-developer | pendente |
| 6 Auditoria de segurança | fp-security | pendente |
| 7 Revisão independente e documentação | coordenador | pendente |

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
- `mcp.js` guarda a "captura" de evidências num `Map` por **usuário**: uma consulta de
  chat concorrente entra na evidência da avaliação (bug confirmado por leitura).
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

## Fase 3a — servidor (concluída; não commitada)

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

## Decisões técnicas

1. Servidor oficial = ZIP `fp-servidor-ec2.zip` → `servidor/`. Hostname público trocado por
   placeholder. `.gitignore` reescrito (havia trecho em UTF-16).
2. App Flutter oficial = `app-celular/` da raiz; relógio = `app-relogio/` da raiz.
   `teste-backup/` não é base.
3. Subagentes chamados com modelo explícito (sonnet/opus). Sem agentes extras.

## Commits

| Commit | Descrição |
|---|---|
| 4481494 | servidor: importa a versão oficial da EC2 (sanitizada) |

## Testes

| Teste | Tipo | Resultado |
|---|---|---|
| servidor `npm test` (linha de base) | real | 69/69 |
| servidor `e2e/semanal_e2e.js` | real | falhou (ambiente Windows) |
| relógio `npm test` | real | 50/50 |
| Flutter `pub get` / `analyze` / `test` | real | **falhou**: `share_plus ^13.3.1` incompatível com `file_picker <12` (win32). App nunca compilou após 14/12 → P1 |

Observação: `app-relogio/node_modules/` (107 arquivos) está versionado no Git — remover do índice (P3).

## Pendências (P0–P3)

Achados de segurança S-01..S-17 (P0–P3) em SEGURANCA.md §2. Decisões do usuário pendentes em SEGURANCA.md §6.

## Próximas tarefas

Fase 2: fp-security define SEGURANCA.md (requisitos, contratos de autenticação, tokens,
rotas, backups, Android, Hermes/MCP, Tailscale).

### Decisões padrão do coordenador para SEGURANCA.md §6 (revisáveis pelo usuário)

1. Backup do servidor: pull pela máquina administrativa via Tailscale (sem custo AWS adicional). S3 fica documentado como opção.
2. Sessões internas do Hermes fora do backup (a memória oficial está no banco do FP).
3. UDP 41641 fechado (DERP funciona; abrir é otimização opcional).
4. Ponte Zepp: HMAC é o alvo; se `@noble/hashes` não rodar no app-side, token por instalação via pareamento, registrado como risco residual.
5. Migração do EBS para volume criptografado: procedimento documentado; execução na janela do usuário.
6. Ponte: celular e relógio atualizados juntos (documentado no guia).
