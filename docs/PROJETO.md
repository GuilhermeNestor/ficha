# FP — Ficha de Treino: arquitetura e continuidade

Referência: branch `v3`, código [103d51b — refatora modo de ia](https://github.com/GuilhermeNestor/ficha/commit/103d51be65bd4f3e41c1e86cb96394503deae845). Revisão: 10/12/2026.
Este documento distingue código no Git, pacote externo revisado e trabalho adiado.

## O que o produto faz

O usuário monta fichas no Android e treina pelo Amazfit Balance, mesmo sem internet.
No relógio escolhe a ficha pela roda da Home, ajusta a carga, registra séries,
acompanha o descanso e conclui no resumo. O Android mantém o histórico de longo
prazo. O objetivo do Personal é avaliar hipertrofia ao longo do tempo e explicar
cada sugestão com os treinos que a sustentam.

## Onde trabalhar

| Local | Responsabilidade |
|---|---|
| `app-relogio/page/gt/` | Relógio principal: páginas home, exercicio, descanso, resumo e sincronizacao; sessao.js persiste o treino e resultados.js controla o resultado pendente. |
| `app-relogio/app-side/` | Lado Zepp da comunicação com o celular. Ao alterar o protocolo, confira também ponte.dart no cliente correspondente. |
| `app-celular/lib/` | Android na raiz. Neste commit tem banco, ponte, tela principal, gravações e comparação; não contém os módulos ia_*. |
| `teste-backup/app-celular/lib/` | Android com Personal, medidas e perfil. banco.dart: SQLite e migrações; ia_auto.dart: histórico e caixa; ia_chat.dart: conversa; ia_api.dart e ia_nucleo.dart: provedor e validação; home_ia.dart: cartão da Home. |
| `teste-backup/app-relogio/` | Variante de experimentação com coleta e comparação de detectores. Não é a base das mudanças do relógio principal. |
| Servidor FP, fora desta árvore | Pacote revisado: fp-revisao.l7WdE8.tar.gz. API Node em /opt/fp, serviços fp e fp-hermes, Caddy para HTTPS. O pacote não comprova qual versão está ativa na EC2. |

## Fluxos e contratos que não podem quebrar

1. **Celular → relógio:** envia fichas versionadas. Preserve IDs; uma revisão antiga não deve substituir silenciosamente outra mais nova.
2. **Relógio → celular:** a sessão em andamento é separada do resultado final. O relógio conserva o resultado pendente até o celular confirmar a gravação do mesmo ID. Só então pode liberar o próximo treino. Falha de rede ou reenvio não pode perder nem duplicar o treino. Essa confirmação não depende da EC2.
3. **Android → servidor:** o cliente com IA usa SQLite versão 5 neste commit. Envia histórico anterior e mudanças por lotes, guarda pendências e marca registros após confirmação. O servidor recebe sessões, versões de ficha, sugestões e os dados autorizados de medidas e perfil. Fotos e sensor bruto não integram automaticamente o contexto da IA.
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

## Relógio: mudança preparada, aplicação adiada

A proposta permite deslizar para a lista durante exercício ou descanso, trocar
a ordem sem concluir séries e retomar o exercício com série, carga e reps.
Pausar deve congelar o descanso e descontar a pausa da duração ativa. Apagar
a tela não deve pausar o treino: persistir sessão e prazo do descanso e restaurar
ao acordar. Retomar a página não garante sensores ou vibração enquanto o SO a suspende.

O pacote preparado para a raiz chama-se fp-relogio-raiz-v3.zip. Não confundir
com o pacote anterior para teste-backup. Não está aplicado no commit de referência.
Antes de integrá-lo, compare com o HEAD atual e teste no relógio: iniciar voador,
adiar supino, fazer outro exercício, voltar, pausar no descanso, apagar a tela,
retomar e sincronizar. Confira ordem real, totais e carga no Android.

## Como verificar

A partir da raiz do repositório, no PowerShell (cada bloco é independente):

~~~powershell
cd app-relogio
npm install
zeus.cmd build
~~~

~~~powershell
cd teste-backup/app-celular
flutter pub get
flutter analyze
flutter test
flutter devices
flutter run
~~~

Para validar a variante Android da raiz, use app-celular como diretório.
O teste de widget do projeto com IA ainda é o exemplo de contador; não serve
como evidência de que a sincronização ou o Personal funcionam.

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

## Atualização deste guia

Ao concluir uma entrega, registre branch/commit, pasta alterada, se houve
migração, teste realmente executado e pendência de aparelho/deploy. Marque
separadamente: preparado, no Git, instalado e validado no aparelho.
