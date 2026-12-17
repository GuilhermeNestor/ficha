# PROGRESSO — Estabilização v4 para produção

Branch: `v4-estabilizacao`. Coordenador: sessão principal. Agentes: `fp-developer`
(sonnet) e `fp-security` (opus), definidos em `.claude/agents/`.
Atualize este arquivo ao fim de cada etapa. Outra sessão deve conseguir continuar daqui.

## Estado das fases

| Fase | Responsável | Estado |
|---|---|---|
| 1 Análise, versionamento, plano | coordenador | concluída |
| 2 Requisitos e contratos de segurança | fp-security | concluída (SEGURANCA.md; aguarda revisão do coordenador) |
| 3 Banco, sincronização, Flutter, Hermes | fp-developer | pendente |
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
