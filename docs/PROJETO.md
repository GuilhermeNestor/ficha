# FP — Ficha de Treino: arquitetura e continuidade

Base: `v4-estabilizacao`, [ead3c1e](https://github.com/GuilhermeNestor/ficha/commit/ead3c1e027066f3869df3aab00430617d4cc15fb). Atualização local de 13/12/2026: lista, pausa, retomada e tempo ativo. Não implica publicação nem teste físico.

## O que o produto faz

O usuário monta fichas no Android e treina pelo Amazfit Balance, mesmo sem internet.
No relógio escolhe a ficha pela roda da Home, ajusta a carga, registra séries,
acompanha o descanso e conclui no resumo. O Android mantém o histórico de longo
prazo. O objetivo do Personal é avaliar hipertrofia ao longo do tempo e explicar
cada sugestão com os treinos que a sustentam.

## Onde trabalhar

| Local | Responsabilidade |
|---|---|
| `app-relogio/page/gt/` | Relógio principal: páginas home, exercicio, descanso, lista, resumo e sincronizacao; sessao.js persiste o treino e resultados.js controla o resultado pendente. |
| `app-relogio/app-side/` | Lado Zepp da comunicação com o celular. Ao alterar o protocolo, confira também ponte.dart no cliente correspondente. |
| `legado-app-celular-v2/` | Android antigo, banco v2. Mesmo applicationId. Não instalar por cima da versão com IA. |
| `app-celular/lib/` | Android com Personal, medidas e perfil. banco.dart: SQLite e migrações; ia_auto.dart: histórico e caixa; ia_chat.dart: conversa; ia_api.dart e ia_nucleo.dart: provedor e validação; home_ia.dart: cartão da Home. |
| `teste-backup/app-relogio/` | Variante de experimentação com coleta e comparação de detectores. Não é a base das mudanças do relógio principal. |
| Servidor FP, fora desta árvore | Pacote revisado: fp-revisao.l7WdE8.tar.gz. API Node em /opt/fp, serviços fp e fp-hermes, Caddy para HTTPS. O pacote não comprova qual versão está ativa na EC2. |

## Fluxos e contratos que não podem quebrar

1. **Celular → relógio:** envia fichas versionadas. Preserve IDs; uma revisão antiga não deve substituir silenciosamente outra mais nova.
2. **Relógio → celular:** a sessão em andamento é separada do resultado final. O relógio conserva o resultado pendente até o celular confirmar a gravação do mesmo ID. Só então pode liberar o próximo treino. Falha de rede ou reenvio não pode perder nem duplicar o treino. Essa confirmação não depende da EC2.
3. **Android → servidor:** o cliente com IA usa SQLite versão 6 neste commit. Envia histórico anterior e mudanças por lotes, guarda pendências e marca registros após confirmação. O servidor recebe sessões, versões de ficha, sugestões e os dados autorizados de medidas e perfil. Fotos e sensor bruto não integram automaticamente o contexto da IA.
4. **Servidor → Hermes:** o agente deve buscar evidências por ferramentas de consulta. A conversa explica o motivo de decisões; as sessões registradas comprovam o que foi executado. Uma resposta simulada, mesmo correta, não comprova conexão real.
5. **Revisão semanal → Android:** o agendador no servidor produz o relatório; o celular consulta a caixa. Abrir a Home não deve gerar outra avaliação. O relatório identifica a semana, o último treino sincronizado e as evidências. Manter a ficha é um resultado válido.
6. **Sugestão → ficha:** registrar proposta e decisão. Só aplicar após aceite, verificando se ficha e exercício continuam compatíveis. Aceite não comprova que o treino seguinte foi executado com a mudança.

## Pendências conhecidas do Personal

| Prioridade | Problema identificado | Critério de aceite |
|---|---|---|
| 1 | ia_auto.dart usa o mesmo interruptor para histórico e revisão semanal. O chat prossegue mesmo se a sincronização não atualizar os dados. | Com histórico autorizado e revisão desligada, o chat enxerga o último treino. Se falhar, informa até quando tem dados. Revisão semanal exige escolha explícita. |
| 2 | Flutter lê GET /chat sem paginação; o servidor revisado devolve as primeiras 100 mensagens. Atualizar uma resposta pendente não altera seu número de sequência. | Conversa longa abre nas mensagens recentes, permite buscar antigas e acompanha a resposta pelo ID até pronta ou falha. |
| 3 | A importação cria a avaliação e depois conclui em operação separada. Uma interrupção pode deixar avaliação incompleta marcada como recebida. | Gravar avaliação e sugestões atomicamente e confirmar a leitura apenas depois. Repetir a importação não duplica. |
| 4 | O registro da sugestão guarda a decisão, mas falta ligação explícita com a sessão que a testou. | Diferenciar aceita sem treino posterior, treino sem a alteração e alteração efetivamente registrada. |
| 5 | No pacote revisado, uma URL configurada basta para indicar agente conectado. | Distinguir configurado, demonstração, indisponível e conexão real verificada. |

## Relógio: lista, pausa e retomada

O usuário pediu integrar a atualização adiada na v3. A implementação usa o app da raiz.
A tela de exercício e o descanso abrem a lista por gesto à esquerda ou botão.
A coroa ou o gesto vertical percorrem a lista. Toque em uma linha para adiar
a atual. À direita volta ao exercício ou descanso. Encerrar exige confirmação;
só séries concluídas entram no histórico. Sem séries, pode descartar.

- `treino.js`: transições, séries na ordem realizada, rascunhos por posição da ficha
  (não pode ser alterada durante o treino), pausa e prazos dos descansos.
- `fluxo.js`: persistir antes de navegar. O relógio guarda a sessão, não depende
  dos parâmetros antigos da página. `app-service/fim-descanso.js` recebe um
  alarme único do Zepp OS; não roda o detector. Sensor contínuo com a página
  suspensa não é suportado. Se o alarme falhar, o tempo segue pelo horário salvo.
- Protocolo v1: `duracaoMs = fim - inicio` na transmissão e no SQLite; campo
  opcional `pausaMs`. O resumo e a leitura em `Banco.listarResultados` descontam
  as pausas. Nenhuma nova migração além da v6. Atualize o celular primeiro:
  o anterior ignora a pausa e pode registrar duração bruta.
- Validação local: 14 testes Node, incluindo páginas com APIs Zepp simuladas.
  Ainda precisa de Dart, Flutter, Zeus, Balance e Android físicos. Ver roteiro
  em `docs/FP-v4-relogio.md`. Nenhum deploy realizado.

## Como verificar

A partir da raiz do repositório, no PowerShell (cada bloco é independente):

~~~powershell
cd app-relogio
npm install
npm test
zeus.cmd build
~~~

~~~powershell
cd app-celular
flutter pub get
flutter analyze
flutter test
flutter devices
flutter run
~~~

O `flutter test` agora roda testes de unidade (backup, fichas do relógio, URL, medidas);
as verificações com SQLite ficam em `teste_dart/rodar_todos.sh`.

No pacote Node revisado, com Node >=22.13, rodar na pasta de package.json:

~~~sh
npm test
node e2e/semanal_e2e.js
~~~

Na revisão anterior, passaram 69 testes do servidor e um fluxo ponta a ponta
com modelo falso. Isso não verifica Android físico, HTTPS público ou Hermes real.
Teste de integração prioritário: sincronizar duas sessões conhecidas de supino,
perguntar pela primeira e pela última na aba Personal e conferir data, carga e
reps por série contra o SQLite. Repetir offline, após reconectar e após reenviar
o mesmo treino. Nunca usar dados reais como fixture versionada.

## Entrega de 14/12/2026 (branch v4-estabilizacao)

Commits de 7a7d769 a este. (Histórico: o banco estava na versão 6; passou à 7 na Fase 3b, ver o estado de 17/12/2026 abaixo.)
Situação: **no Git**. Nada instalado nem validado em aparelho.

| Área | O que mudou | Verificado aqui |
|---|---|---|
| Relógio | 36 testes novos (50 no total): resultado sem perda/duplicação com ACK perdido, ACK de outro treino, séries não persistidas, falha de gravação; revisões de ficha; pausa/retomada; app-side. `fichas.obter` envia o pacote do relógio. | `npm test`: 50/50 |
| Contador de reps | `tool/avaliar-detector.mjs` mede o detector com gravações rotuladas exportadas pelo celular. Teste sintético: erro máx. 1 rep, médio 0,67 (erro no início/fim da série). | `npm test` |
| Fichas | Celular recupera as fichas do relógio quando está atrás (reinstalado): relógio vence no mesmo ID, fichas só do celular ficam, revisão sobe acima da do relógio. | sintaxe; `verificar_fichas_relogio.dart` escrito |
| Backup | Menu ⋮ na tela inicial: backup completo (.fichabackup: banco + fotos, checksums) e restauração com conferência, cópia do banco anterior em `ficha_treino.db.antes-restauracao`. Dependência nova: `file_picker`. | sintaxe; `verificar_backup.dart` escrito |
| Personal | Importação da caixa atômica (pendência 3); histórico e chat funcionam com a revisão semanal desligada e o chat avisa até quando tem dados (pendência 1). | sintaxe; `verificar_importacao_ia.dart` escrito |
| Android | Release sem `key.properties` falha (antes usava a chave de debug). Legado com applicationId `.legado`. | não compilado |

Os testes Dart **não foram executados** (sem SDK Dart no ambiente usado); só a
sintaxe foi conferida com um parser. Rode no PC:

~~~powershell
cd app-celular
flutter pub get
flutter analyze
flutter test
# Dart puro + SQLite real (WSL/Git Bash com dart no PATH):
sh teste_dart/rodar_todos.sh
~~~

### Assinatura definitiva (fazer uma vez, nesta ordem)

1. No app atual: ⋮ > Fazer backup completo. Guarde o arquivo fora do celular.
2. Gere a chave: `keytool -genkey -v -keystore ficha.jks -keyalg RSA -keysize 2048 -validity 10000 -alias ficha`.
   Guarde o .jks e as senhas com backup (perder a chave = não conseguir atualizar).
3. Crie `app-celular/android/key.properties` (já está no .gitignore):
   `storeFile=C:/caminho/ficha.jks`, `storePassword=...`, `keyAlias=ficha`, `keyPassword=...`.
4. Sincronize o relógio, desinstale o app antigo (assinatura de debug), instale
   `flutter build apk --release` e use ⋮ > Restaurar backup.
   Daí em diante as atualizações instalam por cima, sem perder dados.

### Ainda pendente

- Servidor (API Node /opt/fp e Hermes) não está no Git: precisa do pacote para versionar.
- Tudo que depende do Balance físico: tela apagada, bateria, travamentos, precisão real.
- Paginação do chat (pendência 2), ligação sugestão→sessão testada (4) e estado real do agente (5) dependem do servidor.
- Token fixo entre app-side e celular (loopback) continua no código.

## Estado de 17/12/2026 (Fases 3 a 5, branch v4-estabilizacao)

Tudo abaixo foi **executado no Windows**; nada foi executado em Linux, EC2, Hermes real, provedor pago nem aparelho Android/relógio.

- **Servidor:** rotas por socket (8080 app; 8081 `/mcp`, `/interno`, `/saude`), tokens por hash (`src/tokens.js`), `GET /status`, chat paginado, sincronização por registro com conflito de ficha e reconciliação, consentimentos independentes, configuração versionada, memória do Hermes, avaliação semanal agendada (domingo 18h America/Sao_Paulo). `npm test` 110/110 e `e2e/semanal_e2e.js` ok (modelo falso).
- **Celular:** banco na **versão 7** (tabelas `conflitos_ia`, `sync_rejeitados`; migração só com `CREATE TABLE IF NOT EXISTS`). Token do servidor no Keystore (`credenciais.dart`), https obrigatório em release, motor de sincronização (`sincronia.dart`), indicador de conectividade (`conectividade.dart`), backup v2 cifrado, ponte do relógio v2 com pareamento e HMAC.
- **Relógio:** app-side v2 (`@noble/hashes`), páginas do relógio sem alteração. `npm test` 54/54. A atualização de lista/pausa/retomada continua adiada pelo responsável.
- **Testes de integração (Fase 5):** o cliente Dart real fala com o servidor Node real em loopback (`test/integracao_servidor_test.dart`); SQLite real no Windows por `sqflite_common_ffi` (`test/banco_real_test.dart`: migrações v1/v6 para v7, offline, backup v2, restauração, rollback); app-side real do relógio contra a ponte.dart real (`test/ponte_relogio_real_test.dart`). Lista completa e contagens: `docs/RELATORIO-TESTES.md`.
- **Como rodar:** `cd app-celular && flutter analyze && flutter test` (precisa de `node` no PATH; os testes de integração sobem processos Node). `teste_dart/rodar_todos.sh` é legado e exige Linux (`libsqlite3.so.0`); parte dos scripts está desatualizada em relação ao backup v2.
- **Guias:** `docs/GUIA-HERMES-MCP.md`, `docs/GUIA-TAILSCALE-ANDROID.md`, `servidor/deploy/INSTALACAO-EC2.md`, `SEGURANCA.md`.

## Atualização deste guia

Ao concluir uma entrega, registre branch/commit, pasta alterada, se houve
migração, teste realmente executado e pendência de aparelho/deploy. Marque
separadamente: preparado, no Git, instalado e validado no aparelho.
