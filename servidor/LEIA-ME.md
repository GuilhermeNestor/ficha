# Servidor do Personal IA

App Flutter → **esta API** (HTTPS) → Hermes. A chave do Hermes fica só aqui, no `.env`.
O contrato completo está no `PERSONAL_IA.md` do app. Sem dependências: só Node 22.13+ (usa o SQLite embutido).

## Rodar local (modo demonstração, sem IA)

```bash
cp .env.example .env        # troque API_TOKENS por um token longo
node --env-file=.env src/index.js
curl http://127.0.0.1:8080/saude
npm test                    # 24 testes
```

No app: Personal → Ajustes → Hermes → URL `http://10.0.2.2:8080/avaliar` (emulador Android) e o token.
Celular real: precisa de HTTPS (veja abaixo). O app só aceita http para localhost.

## Ligar no Nemotron (NVIDIA)

1. Gere uma chave em build.nvidia.com (começa com `nvapi-`).
2. No `.env`:
   ```
   HERMES_MODO=openai
   HERMES_URL=https://integrate.api.nvidia.com/v1/chat/completions
   HERMES_MODEL=nvidia/nemotron-3-super-120b-a12b
   HERMES_API_KEY=nvapi-...
   HERMES_JSON_MODE=0
   HERMES_CORPO_EXTRA={"reasoning_effort":"low"}
   ```
3. Teste direto (sem o app):
   ```bash
   curl -s http://127.0.0.1:8080/avaliar -H "Authorization: Bearer SEU_TOKEN" \
     -H "Content-Type: application/json" -H "Idempotency-Key: teste_00000001" -d @pedido.json
   ```
   (`pedido.json` = o texto de "Ver dados que serão enviados" no app.)

Pontos da documentação da NVIDIA que o servidor já respeita: `stream` é enviado como `false`
(o padrão deles é streaming), `response_format` não é enviado (o endpoint não o aceita) e o
raciocínio é controlado por `reasoning_effort`. Se vier `<think>...</think>` no texto, ele é removido.

**Outro provedor ou modelo:** só troca `HERMES_URL`, `HERMES_MODEL`, `HERMES_API_KEY` e, se precisar,
`HERMES_CORPO_EXTRA`. Qualquer API compatível com `/v1/chat/completions` serve. Um formato diferente
(ex.: a API de mensagens da Anthropic) pede um adaptador novo em `src/hermes.js`.

## Subir na EC2 (Ubuntu 22.04/24.04)

```bash
# 1. Node 22.13+ e Caddy
sudo apt update && sudo apt install -y nodejs npm caddy
node --version   # precisa ser 22.13 ou maior; se não for, instale pelo NodeSource

# 2. Código
sudo useradd --system --home /opt/personal-ia --shell /usr/sbin/nologin iapersonal
sudo mkdir -p /opt/personal-ia && sudo cp -r src deploy test package.json .env.example /opt/personal-ia/
cd /opt/personal-ia && sudo cp .env.example .env && sudo nano .env   # token, modo, URL do Hermes
sudo chown -R iapersonal: /opt/personal-ia && sudo chmod 600 /opt/personal-ia/.env

# 3. Serviço
sudo cp deploy/ia-personal.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now ia-personal
sudo systemctl status ia-personal

# 4. HTTPS: edite o domínio no Caddyfile e instale
sudo cp Caddyfile /etc/caddy/Caddyfile && sudo systemctl reload caddy
curl https://ia.SEU-DOMINIO.com.br/saude
```

Security Group: abra só 80 e 443 (e 22 para você). A porta 8080 fica fechada: a API escuta em 127.0.0.1.

## O que o servidor garante

- **Autenticação:** `Authorization: Bearer <token>`; tokens guardados só como hash; 401 se errado.
- **Idempotência:** a mesma `Idempotency-Key` (= id da avaliação) devolve a resposta guardada, sem chamar o
  modelo de novo (cabeçalho `Idempotent-Replay: true`); em andamento → 409; chave reutilizada com outro
  pedido → 422. Falha não fica guardada (o app pode tentar de novo). Validade: 24 h, **em memória**:
  reiniciar o serviço esquece (só uma instância; para várias instâncias troque o `Map` por Redis/DynamoDB).
- **Limite de uso:** `LIMITE_POR_HORA` e `LIMITE_POR_DIA` por usuário (429 + `Retry-After`) e
  `MAX_SIMULTANEAS` (503). Repetir uma avaliação já respondida não gasta cota.
- **Limite de tokens e de gasto:** o servidor soma os tokens que o provedor informa (`usage`; se não
  informar, estima ~3 caracteres por token) por usuário/dia e usuário/mês, e opcionalmente no total do
  dia. Passou do limite → 429 (`limite_tokens_dia`, `limite_tokens_mes`, `limite_global_dia`,
  `limite_gasto_mes`) com `Retry-After`, **sem chamar o modelo**; o app mostra "Limite de uso atingido".
  Com `PRECO_*` e `LIMITE_GASTO_MES` há também um teto em dinheiro por mês. Pedido maior que
  `MAX_TOKENS_PEDIDO` → 413. Tokens de chamadas que falharam também contam. `GET /uso` (com token)
  mostra o consumo. Os contadores ficam em `ARQUIVO_USO` (só números, sobrevive a reinício).
  *Margem:* o limite é conferido antes da chamada, então a última avaliação pode passar dele em até uma
  chamada (no máximo `HERMES_MAX_TOKENS` de saída, x2 se houver reparo). Com 1 instância apenas.
  *Rede de segurança de verdade:* configure também o limite de gasto no painel do provedor
  (OpenAI/Anthropic/NVIDIA); o do servidor é a segunda camada.
- **Privacidade:** recusa (422) pedido com nome, nascimento, observações, fotos ou dados de sensor.
  O log guarda só metadados (usuário, id da avaliação, tipo, status, tempo, tamanhos); nunca o conteúdo.
  O Caddyfile também não registra corpo.
- **Resposta validada:** o servidor confere a resposta do modelo com as mesmas regras do app (IDs de
  exercício e sessão existem no pedido, limites, evidência obrigatória, aumento de carga ≤ 25%...) e
  descarta campos desconhecidos. Resposta inválida: 1 tentativa de reparo (`HERMES_REPARO=1`) e depois 502.
- **Códigos que o app entende:** 200, 401/403, 409, 429, 5xx (o app mostra uma mensagem para cada um).
- **O modelo não tem acesso a banco nem a ferramentas:** recebe só o JSON do pedido e devolve JSON.

## Limites desta versão

- Estado (idempotência e cota) em memória: reinício zera.
- Não há painel nem cadastro de usuários: os tokens ficam no `.env`.
- Teste com o Hermes real ainda precisa ser feito por você (URL/modelo/chave são seus).

---

# Avaliação semanal automática

Com o app **fechado**, uma vez por semana o servidor calcula os números a partir do histórico por treino
que o app sincronizou, roda o Hermes sobre eles, guarda o relatório na caixa de entrada e avisa por Telegram. O app busca a caixa quando abre e
mostra "Ver avaliação" na Home. A IA só sugere (até 3 ações); nada muda sem o toque do usuário.

## Fluxo

1. O usuário liga "Analisar sozinha toda semana" em Personal → Ajustes (precisa do provedor Hermes ligado).
2. O app envia o histórico com `PUT /historico`, **só o que mudou** (cada treino com séries e esforço, versões
   da ficha, planos, medidas autorizadas, perfil sem dado pessoal), quando abre e quando um treino chega do
   relógio. O servidor grava por ID (upsert): reenviar nunca duplica, e um treino sincronizado com atraso fica
   na data dele. Sem internet: o envio fica pendente no SQLite do celular e continua de onde parou.
3. Domingo 18h (configurável) o servidor calcula o pedido da semana **nesse momento** (com o que já chegou) e
   gera **um** relatório por usuário e semana.
4. `GET /caixa` entrega o relatório ao app (`POST /caixa/lido` confirma). O Telegram só avisa.

## Onde ficam os dados (banco de histórico)

O SQLite do celular continua sendo a fonte principal. No servidor há uma cópia do que o usuário autorizou, em
`ARQUIVO_HISTORICO` (SQLite, `node:sqlite`, **Node 22.13 ou mais novo**): sessões, séries, esforço, **versões da
ficha (a ficha como estava no dia de cada treino)**, planos, medidas (só se "Incluir medidas corporais" estiver
ligado; desligar apaga), perfil só com idade, e os relatórios gerados. O Hermes **não** acessa esse banco nem tem
credencial dele: só recebe o pedido já calculado. Nunca chegam nome, nascimento, observações de saúde, fotos nem
gravações do sensor (o servidor devolve 422 se aparecerem). `DELETE /historico` (com o token) apaga tudo do
usuário. **Faça backup do arquivo** (`historico.sqlite*`; com WAL, copie com o serviço parado ou use
`sqlite3 historico.sqlite ".backup destino"`).

## O que o código calcula (o Hermes só interpreta)

Planejado × realizado por sessão; reps e carga por série; comparação série a série entre as duas últimas
sessões (inclusive de exercícios **equivalentes** em fichas diferentes, agrupados por nome, com aviso de
que o equipamento pode ser outro); RIR da última série; volume direto/indireto por músculo (4 semanas);
frequência por músculo; tendência das medidas; e se a revisão da divisão (a cada 6 semanas) está devida.
Dado ausente vai como `"desconhecido"`. O cálculo roda no servidor (`src/resumo.js`), idêntico ao do app
(teste de paridade com dados reais do app). "Planejado" de cada treino vem da ficha vigente no dia; antes de
existir registro de versões, fica `desconhecido`; a faixa de reps do plano é a de hoje. Janela: 4 semanas de calendário, então treino sincronizado com
atraso cai na semana certa (pela data do treino, não pela chegada).

## Regras da resposta (validadas no servidor e de novo no app)

- No máximo **3** ações; `manter` é válido.
- Cada ação precisa de evidência real: sessão e exercício que existem no pedido, ou um dado agregado
  (`volumeSemanalPorMusculo`, `frequenciaPorMusculo`, `tendenciaMedidas`, `revisaoDivisao`, `equivalentes`).
- Números citados numa evidência (decimais ou maiores que 12) precisam existir no pedido. A IA não inventa cifras.
- Se a revisão da divisão está devida, a resposta **precisa** trazer `revisar_divisao`; fora do prazo, é recusada.
- Limites de carga/séries e dados privados: as mesmas regras de sempre.

## Uma vez por semana, sem duplicar

A "vaga" da semana (`relatorios[usuario][AAAA-MM-DD]`, em `ARQUIVO_SNAPSHOTS`) é reservada e gravada em disco
**antes** de chamar o modelo. Por isso:

- timer interno + cron + EventBridge + vários disparos simultâneos = 1 chamada;
- reiniciar o serviço não repete; abrir a Home ou buscar a caixa nunca chama o modelo;
- falha do Hermes: tenta de novo depois de 30 min, no máximo 3 vezes por semana;
- sem nenhum envio do app há mais de 14 dias: não gera e avisa uma vez para abrir o app;
- sem treino nas últimas 4 semanas: não chama o modelo;
- limite de tokens estourado: não chama o modelo e avisa;
- o primeiro envio **não** dispara análise; vale a partir da próxima agenda.

Se o treino chegar depois do relatório da semana, o relatório não é refeito; o da semana seguinte já o inclui
e diz "dados até o treino de AAAA-MM-DD".

## Agendamento na AWS

O agendador interno (timer a cada minuto dentro do serviço) basta, desde que a EC2 fique ligada. Para
reforçar ou usar o serviço de agenda da AWS, chame o endpoint idempotente com o segredo:

```
POST http://127.0.0.1:8080/interno/agendar     (header X-Agenda-Segredo: <AGENDA_SEGREDO>)
```

- **systemd timer** (na própria EC2): `deploy/agendar.service` + `deploy/agendar.timer`.
- **EventBridge Scheduler**: regra `cron(0 21 ? * SUN *)` (domingo 18h de Brasília) chamando, por exemplo,
  uma Lambda ou um comando SSM Run Command que faz o `curl` acima na instância. O endpoint **não** é exposto
  pela internet (o `Caddyfile` devolve 404 para `/interno`).
- Qualquer combinação é segura: duplicar disparo não duplica chamada.

## Testar na EC2 sem esperar uma semana

```bash
# 1) .env: um usuário de teste, para não mexer nos dados reais
#    API_TOKENS=guilherme:SEU_TOKEN,teste:OUTRO_TOKEN_COM_24_OU_MAIS_CARACTERES
#    AGENDA_SEGREDO=$(openssl rand -hex 24)
sudo systemctl restart ia-personal

# 2) roda o roteiro (usa dois "treinos" de exemplo com duas fichas)
cd /opt/ia-personal
TOKEN_TESTE=OUTRO_TOKEN AGENDA_SEGREDO=... ./deploy/testar-ec2.sh
```

O roteiro envia o histórico de exemplo, dispara a avaliação de uma "semana de teste" (a data de hoje), repete o
disparo 3 vezes (a contagem de chamadas ao modelo precisa ficar em **1**) e mostra a caixa. Se aparecer
`demonstracao:true`, o servidor está em `HERMES_MODO=mock` (sem IA). Com `HERMES_MODO=openai` e a chave do
Nemotron, é o modelo de verdade que responde.

Para testar o **celular** de ponta a ponta: com o servidor no ar, no app ligue Hermes + a análise automática,
abra o app (ele envia o resumo), toque em "Analisar agora (teste)" em Ajustes, feche o app, espere alguns
minutos e abra de novo: o cartão "Avaliação semanal" na Home mostra "Ver avaliação".

## Limites conhecidos

- O servidor guarda o histórico autorizado (ver "Onde ficam os dados") em `dados/historico.sqlite` e a caixa de
  relatórios dos últimos 60 dias em JSON. Faça backup do disco/arquivo.
- Uma instância só (os arquivos não são compartilhados entre instâncias).
- O celular só envia quando o app abre ou recebe treino do relógio; sem isso o servidor usa o último histórico.
- O fuso (`FUSO_HORAS`) precisa ser o do celular: define semanas e datas. O fixo do plano de hipertrofia (faixa de reps) não é versionado.
- Equivalência entre exercícios é por **nome** (o app não sabe o equipamento).

# Sincronização, ferramentas e Hermes Agent

## Sincronização celular → PC
- O app envia só o que mudou (`PUT /historico`): sessões com carga e reps por série, fichas e suas versões,
  planos, medidas (se autorizadas) e as decisões sobre sugestões. Na primeira conexão vai o histórico inteiro.
- Cada registro tem ID estável e o servidor devolve `confirmados` por registro. O app só marca como enviado o
  que foi confirmado; o resto fica pendente (PC desligado = pendência guardada no SQLite do celular).
- Reenviar um treino não duplica (upsert pelo ID). Se o servidor for trocado/restaurado, `servidorId` muda e o
  app reenvia tudo.
- O relógio não depende disso: o treino é salvo no celular assim que o relógio termina.

## Ferramentas do Hermes (`POST /mcp`, MCP sobre HTTP, só leitura)
`resumo_do_periodo`, `historico_do_exercicio`, `historico_de_medidas`, `consultar_recomendacoes`.
Devolvem datas, valores e IDs de sessão; o usuário vem do token (o agente não escolhe de quem são os dados).
Medidas só saem se o usuário autorizou. Nada de nome, nascimento, observações de saúde ou fotos existe no servidor.

Configuração no Hermes (`config.yaml`):
```yaml
mcp_servers:
  ficha:
    url: http://127.0.0.1:8080/mcp
    headers:
      Authorization: Bearer <AGENTE_TOKENS do .env>
    tools:
      include: [resumo_do_periodo, historico_do_exercicio, historico_de_medidas, consultar_recomendacoes]
```
No `.env` do servidor: `HERMES_MODO=agente`, `AGENTE_URL=http://127.0.0.1:8642`, `AGENTE_CHAVE=<API_SERVER_KEY>`.

## Chat e as duas memórias
`POST /chat` (o app consulta `GET /chat` até a resposta) usa a conversa `ficha-<usuario>`: o chat guarda POR QUE
decidiram algo; as ferramentas mostram o que foi feito nos treinos. Sem `AGENTE_URL` responde em modo demonstração (marcado).

## Ciclo da sugestão
Guardado: o que foi sugerido, motivo, sessões de evidência, aceita/ignorada (com data). Estados em
`consultar_recomendacoes`: `pendente`, `ignorada`, `aceita_sem_treino`, `aceita_treinou_sem_seguir`,
`aceita_e_treinou`. Só treino com data DEPOIS da decisão é vinculado.

## Revisão semanal pelo agente
O servidor mantém o agendamento. O Hermes recebe o resumo e as recomendações pendentes, consulta detalhes e entrega
o relatório (validado: sessões citadas precisam existir, vindas do pedido ou das consultas feitas). O relatório traz
`dadosAte`. "Manter"/"ainda faltam dados" são conclusões válidas. Desligar no celular chama `PUT /automatico/config`
(pendência retentada ao abrir o app) e a semana perdida não roda depois. PC desligado no horário: roda uma vez ao
voltar, olhando só até o horário agendado.

## Limites desta versão
Testado com um agente falso que fala o protocolo `/v1/responses` e chama o `/mcp` de verdade; o Hermes Agent real,
um Android real e a EC2 não foram testados. Texto digitado no chat vai ao agente como foi escrito. O fuso (`FUSO_HORAS`) deve ser o do celular.
