# Relatório de testes (Fases 5–7, 17/12/2026)

Legenda: **Real** = executado nesta máquina (Windows 11, Node 22, Flutter estável) contra código de verdade.
**Simulado** = executado com um duplo (servidor falso, modelo falso, Keystore em memória). **Pendente** = não
executado (precisa de Linux, EC2, aparelho, relógio, Hermes ou provedor reais). Nenhuma chamada paga foi feita.

## Item 11 do pedido: correspondência

| Validação pedida | Situação | Onde |
|---|---|---|
| Migrações de banco | **Real** (Flutter v1/v6→v7 em SQLite real; servidor v1→v2) | `banco_real_test.dart`, `fase3.test.js` |
| Funcionamento offline | **Real** (treino, fila e conflitos sem rede) | `banco_real_test.dart` |
| Backup e restauração | **Real** local; restauração do servidor na EC2 pendente | `banco_real_test.dart`, `backup_v2_test.dart` |
| Sincronização interrompida | **Real** | `integracao_servidor_test.dart` |
| Conflitos de fichas | **Real** | `integracao_servidor_test.dart`, `fase3.test.js` |
| Reinstalação do servidor | **Real** (banco novo + reconciliação) | `integracao_servidor_test.dart` |
| Chat com mais de 100 mensagens | **Real** (260 mensagens) | `integracao_servidor_test.dart` |
| Avaliação semanal automática | **Real** com relógio simulado; Hermes real pendente | `fase3.test.js`, `app.test.js` |
| Memória após reinicialização | **Real** (banco em arquivo reaberto) | `fase3.test.js` |
| Acompanhamento das recomendações | **Real** | `fase3.test.js` |
| Controle de custos | **Real** com modelo falso; custo real pendente | `app.test.js`, `fase5.test.js` |
| Integração Flutter e servidor | **Real** (processos reais em loopback) | `integracao_servidor_test.dart` |
| Compatibilidade com o relógio | **Real** em Node (app-side real × ponte real); runtime Zepp e relógio físico pendentes | `ponte_relogio_real_test.dart` |
| API inacessível publicamente | **Real** local (bind só loopback, HOST externo aborta); EC2 (`ss`/nmap) pendente | `auditoria.test.js` |
| Autenticação obrigatória | **Real** (todas as rotas da tabela) | `auditoria.test.js` |
| Revogação de tokens | **Real** | `seguranca.test.js`, `integracao_servidor_test.dart` |
| Certificados inválidos recusados | **Real** (autoassinado, hostname errado, CA desconhecida) | `tls_test.dart` |
| Ausência de credenciais nos backups | **Real** (backup v2 decifrado) | `auditoria_test.dart` |
| Backup com senha incorreta recusado | **Real** | `auditoria_test.dart`, `banco_real_test.dart` |
| Isolamento do Hermes | **Só estático** (systemd/config); Hermes instalado pendente (**S-01, P0**) | `seguranca.test.js` |
| Proteção do MCP | **Real** (somente leitura, entradas hostis, por execução) | `auditoria.test.js`, `fase5.test.js` |
| Ausência de segredos no Git | **Real** (duas varreduras independentes do histórico da branch) | SEGURANCA.md §8 |
| Recuperação após falhas | **Real** local (rollback, queda de envio, reinstalação); EC2 pendente | vários |

## Contagens (última execução completa)

| Suíte | Comando | Resultado |
|---|---|---|
| Servidor | `cd servidor && npm test` | **117/117** (agente 14, app 55, fase3 24, seguranca 15, fase5 2, auditoria 7); 6 execuções seguidas sem falha após a correção do 413 |
| Servidor e2e | `node e2e/semanal_e2e.js` | ok (1 chamada ao modelo falso, 3400 tokens contados) |
| Relógio | `cd app-relogio && npm test` | **54/54** |
| Flutter análise | `flutter analyze` | sem problemas |
| Flutter | `flutter test` | **107/107** (inclui 11 de integração com servidor Node real, 8 de SQLite real, 4 de ponte real, 5 de TLS, 2 de auditoria) |

## Por área

| Área | O que foi verificado | Tipo | Onde |
|---|---|---|---|
| Sync cliente real x servidor real | envio inicial do perfil fictício (77 sessões), reenvio idempotente, envio interrompido e retomado (2º lote cai), conflito de ficha e resolução, reinstalação do servidor (banco novo) e reconciliação, config 409, consentimento revogado, `/status`, chat com 260 mensagens paginado, token revogado = 401 tratado sem derrubar o app, token só vai à origem certa | **Real** (processo Node, HTTP em loopback, `HERMES_MODO=demo`) | `app-celular/test/integracao_servidor_test.dart` |
| Confirmação por registro, parcial, rejeitados | lote parcial, retomada, divergência reenvia só o que diverge | Simulado (servidor falso do contrato) | `sincronia_test.dart` |
| Hash canônico Dart = servidor | SHA-256, JSON canônico, sessão/versão/medida/sugestão | **Real** (valores gerados pelo `historico.js`) | `hash_canonico_test.dart` |
| SQLite real | banco legado v1 e v6 sobem à v7 sem perder dados; reabrir é idempotente; treino, fila de envio, conflitos e fichas ausentes offline | **Real** (`sqflite_common_ffi`) | `banco_real_test.dart` |
| Backup v2 e restauração | criar, alterar, restaurar; credencial não sai nem volta; senha errada e arquivo adulterado recusados com banco intacto; rollback após falha; backup de banco v6 migra | **Real** (SQLite real; Argon2id no VM do teste, não no aparelho) | `banco_real_test.dart`, `backup_v2_test.dart` |
| Relógio <-> celular | app-side real (Node) contra ponte.dart real (Dart, SQLite real): pareamento com código, HMAC nos dois sentidos, ACK só após commit, ACK perdido sem duplicar, mesmo id com outro conteúdo recusado, celular fora do ar e volta, celular reinstalado exige parear | **Real** (loopback) | `ponte_relogio_real_test.dart` |
| Ponte / vetores | HMAC e vetores compartilhados Dart <-> Node, anti-reenvio, janela de 120 s | Real | `ponte_test.dart`, `app-relogio/test/sincronizacao.test.mjs` |
| Conectividade | backoff exponencial com teto e jitter, debounce, estados (sem conexão, VPN, acesso negado), indicador | Simulado (relógio e rede falsos) + Real no teste de integração | `conectividade_test.dart` |
| Credenciais | origem, troca de URL, migração do SQLite, Keystore falhando | Simulado (Keystore em memória) | `credenciais_test.dart` |
| Manifest/rede | sem cleartext global, `rede.xml`, `<queries>` Tailscale | Real (estático) | `manifesto_test.dart` |
| Servidor: agendador | domingo 18h America/Sao_Paulo, horário de verão (Nova York), fusos IANA; relatório uma vez, depois do horário, sem app aberto; não duplica | Real (relógio simulado) | `fase3.test.js`, `app.test.js` |
| Servidor: memória | recomendações até resultado observado; resumos; reinício (banco em arquivo); migração v1 para v2 | Real | `fase3.test.js` |
| Servidor: custos | limite de tokens/dia/mês, limite de gasto com preços, replay não gasta; `/uso` | Real (modelo falso) | `app.test.js` |
| Servidor: nenhuma IA fora da avaliação | sync, estado, status, caixa, uso, chat (leitura), config, reenvio: 0 chamadas ao modelo | Real | `fase5.test.js` |
| Servidor: MCP | captura por execução, 20 chamadas, lote 10, 8 execuções simultâneas não se misturam | Real | `seguranca.test.js`, `fase5.test.js` |
| Servidor: tokens/auth | hash, revogação, 401 único, limites por token/rota, bloqueio por falhas | Real | `seguranca.test.js` |
| Relógio | dados, detector, fluxo, sincronização, app-side | Real (Node, mocks do Zepp) | `app-relogio/test` |

## Pendente (não executado)

- **Linux/EC2:** scripts de `servidor/deploy` (só `bash -n` e testes estáticos), systemd, `ufw.sh`, Tailscale Serve/ACL, backup com `age`, restauração com `fp-restaurar.sh`, nmap externo, `systemd-analyze security`.
- **Hermes e provedor reais:** nomes de configuração do Hermes, toolsets vazios, custo real (`docs/GUIA-HERMES-MCP.md` seção 6).
- **Aparelho Android:** Keystore real, tempo do Argon2id, canal `fp/tailscale`, VPN sempre ativa, bateria, telas novas, instalação do APK.
- **Relógio físico / runtime Zepp:** app-side (BigInt, `@noble/hashes`), contagem de repetições em campo, pareamento no relógio.
- **`teste_dart/rodar_todos.sh`:** `rodar.sh` agora usa arquivo temporário e caminho do Windows, mas os scripts exigem `libsqlite3.so.0` (Linux) e `verificar_backup.dart` está obsoleto (API do backup v2). Resultado no Windows: `verificar_evidencias` 11/0 ok; os demais falham por ambiente ou por estarem desatualizados. Coberto de outra forma por `banco_real_test.dart`.
