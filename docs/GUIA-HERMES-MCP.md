# Guia: Hermes Agent + FP (MCP)

Este guia descreve como o Hermes Agent se liga ao servidor do FP. O que está **verificado** nesta
máquina é o lado do FP (servidor, ferramentas MCP, limites, memória, testes com modelo falso). A
instalação do Hermes em si, os nomes de configuração dele e o custo real **não foram testados aqui**
(sem EC2, sem chave de provedor). Esses pontos estão marcados "A VALIDAR".

## 1. Visão geral

```
app (celular) --HTTPS/Tailscale--> API FP :8080 --> Hermes (127.0.0.1:8642) --MCP--> FP :8081/mcp
```

- O app só fala com a API pública do FP (porta 8080, token `fpapp_`).
- O Hermes **só** consulta dados pelo MCP do FP (socket interna 8081, token `fpmcp_`). Ele não tem
  terminal, arquivos, web nem execução de código (toolsets vazios: `deploy/hermes/config.exemplo.yaml`).
- O Hermes **propõe**; nunca altera a ficha. Aplicar é uma escolha do usuário no app.
- A memória do Personal fica no banco do FP (`memoria.js`), não no Hermes.

## 2. Instalação e configuração

1. Siga `servidor/deploy/INSTALACAO-EC2.md` (passos 2 a 4). Usuários separados: `fp` e `fp-hermes`.
2. Token MCP: `sudo -u fp node src/tokens.js criar --tipo mcp --usuario <nome>` (aparece uma vez).
3. Copie `servidor/deploy/hermes/config.exemplo.yaml` para o `config.yaml` do Hermes e coloque o token
   no cabeçalho `Authorization` do servidor MCP `ficha` (URL `http://127.0.0.1:8081/mcp`).
4. No `api.conf` do FP: `HERMES_MODO=agente`, `AGENTE_URL=http://127.0.0.1:8642`, `AGENTE_CHAVE` e `AGENTE_USUARIO` (dono do token mcp do Hermes; o agente só atende esse usuário — SEGURANCA.md §8, A-01).
   `HERMES_MODO=demo` liga o simulador e marca toda resposta com `simulada:true`: só para teste.
5. A VALIDAR na versão instalada do Hermes: nomes das chaves do YAML, `hermes tools` (lista de
   ferramentas ativas) e o teste "peça ao agente para rodar `id`": deve falhar por falta de ferramenta.

## 3. Ferramentas MCP (somente leitura)

`resumo_do_periodo`, `historico_do_exercicio`, `historico_de_medidas`, `consultar_recomendacoes`,
`desempenho_do_exercicio`, `fichas_e_versoes`, `volume_por_musculo`, `resumos_semanais_e_ciclos`,
`resultado_das_recomendacoes`, `consultar_memoria`, `consultar_restricoes`.

Esquema estrito: argumento desconhecido, tipo ou faixa errados viram erro da ferramenta; texto livre
sem caracteres de controle. Todas respeitam o instante da avaliação (nada posterior entra) e os
consentimentos do usuário (revogar apaga e deixa de usar só aquele tipo).

## 4. Limites

| Limite | Valor | Onde |
|---|---|---|
| Chamadas MCP por execução | 20 (a 21ª vira erro da ferramenta) | `mcp.js` |
| Lote JSON-RPC | até 10 | `mcp.js` |
| Execuções do agente | 1 por usuário em voo, 4 no total; timeout põe o usuário em quarentena 30 s | `agente.js` |
| Resposta do agente | até 1 MiB; texto do chat 8000 caracteres | `agente.js`, `app.js` |
| Chat | 6 envios/min e 30/h por token | `auth.js`, `app.js` |
| Tokens e gasto | `LIMITE_TOKENS_DIA/MES`, `LIMITE_GASTO_MES` (exige preços) | `config.js`, `uso.js` |
| `max_turns` do Hermes | 10 | `config.exemplo.yaml` |

Sincronizar, abrir o app, `/status`, `/historico/estado`, `/caixa`, `/uso` e relatórios já prontos
**nunca** chamam o modelo (teste `test/fase5.test.js`). Só chamam: chat, `/avaliar`, avaliação semanal
agendada e "analisar agora".

## 5. Memória

Banco de histórico (SQLite) guarda recomendações com seu desfecho, resumos semanais e de ciclo (6
semanas) e fatos. Sobrevive a reinício e a migração de esquema (testes em `fase3.test.js`). Uma
recomendação é acompanhada até virar "resultado observado" (aceita sem treino, treino sem a
alteração e alteração executada são casos distintos).

## 6. Validar com o Hermes real sem custo excessivo (A VALIDAR; nada disto foi executado)

1. Primeiro com modelo falso/demo: `node e2e/semanal_e2e.js` e `npm test` (custo zero).
2. Defina `LIMITE_TOKENS_DIA=20000`, `LIMITE_TOKENS_MES=200000` e, se souber os preços,
   `LIMITE_GASTO_MES` baixo. Use um usuário de teste com poucos dados.
3. Uma chamada só: `curl http://127.0.0.1:8080/status` (sem custo) e depois **uma** pergunta curta
   no chat. Confira `GET /uso` (tokens reais x estimados: o campo `estimado` indica quando o provedor
   não informou o uso).
4. Só então uma avaliação semanal (`/automatico/rodar-agora`) e confira que o relatório cita sessões
   reais e no máximo 3 ações.
5. Confira em `hermes tools` que nada além do MCP `ficha` está ativo e `ss -ltnp | grep 8642` só em 127.0.0.1.
