#!/usr/bin/env bash
# Testa a avaliação semanal na EC2 SEM esperar uma semana.
# Usa um usuário de TESTE (não toca nos seus dados reais).
#
# Antes:
#   1) no .env:  API_TOKENS=guilherme:SEU_TOKEN,teste:OUTRO_TOKEN_COM_24+_CARACTERES
#                AGENDA_SEGREDO=$(openssl rand -hex 24)
#   2) sudo systemctl restart ia-personal
# Uso:
#   TOKEN_TESTE=OUTRO_TOKEN AGENDA_SEGREDO=... ./deploy/testar-ec2.sh [http://127.0.0.1:8080]
set -euo pipefail
BASE="${1:-http://127.0.0.1:8080}"
: "${TOKEN_TESTE:?defina TOKEN_TESTE}"
: "${AGENDA_SEGREDO:?defina AGENDA_SEGREDO}"
cd "$(dirname "$0")/.."
SEMANA="${SEMANA:-$(date +%Y-%m-%d)}"        # uma "semana de teste" própria (hoje)

json() { node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log($1)"; }
H=(-H "Authorization: Bearer $TOKEN_TESTE" -H "Content-Type: application/json")
I=(-H "X-Agenda-Segredo: $AGENDA_SEGREDO" -H "Content-Type: application/json")

echo "== 0. saúde"; curl -fsS "$BASE/saude"; echo
echo "== 1. envia o histórico de exemplo (duas fichas, esforço por série, treino atrasado) como o app faria"
node deploy/historico-exemplo.js | while IFS= read -r LOTE; do
  printf '%s' "$LOTE" | curl -fsS -X PUT "${H[@]}" --data-binary @- "$BASE/historico"; echo
done
echo "== 2. dispara a avaliação da semana de teste $SEMANA (app fechado: ninguém chama /avaliar)"
R1=$(curl -fsS -X POST "${I[@]}" -d "{\"usuario\":\"teste\",\"semana\":\"$SEMANA\"}" "$BASE/interno/agendar?esperar=1")
echo "$R1"
echo "$R1" | json "d.resultado.teste.estado" | grep -qx pronto || { echo "FALHOU: esperava 'pronto' (a semana de teste já foi usada? use SEMANA=AAAA-MM-DD diferente)"; exit 1; }
echo "$R1" | json "d.resultado.teste.chamouModelo" | grep -qx true
echo "== 3. repete 3 vezes: NÃO pode chamar o modelo de novo"
for i in 1 2 3; do
  R=$(curl -fsS -X POST "${I[@]}" -d "{\"usuario\":\"teste\",\"semana\":\"$SEMANA\"}" "$BASE/interno/agendar?esperar=1")
  echo "$R" | json "d.resultado.teste.chamouModelo" | grep -qx false || { echo "FALHOU: chamou o modelo de novo"; exit 1; }
done
echo "== 4. contagem de chamadas (deve ser 1) e tokens"
curl -fsS "${H[@]}" "$BASE/uso" | json "JSON.stringify({chamadasHoje:d.hoje.chamadas,tokensHoje:d.hoje.tokens})"
echo "== 5. a caixa de entrada (o que o app busca ao abrir)"
curl -fsS "${H[@]}" "$BASE/caixa" | json "d.itens.map(i=>({id:i.id,dadosAte:i.dadosAte,demonstracao:i.resposta.demonstracao===true,resumo:i.resposta.resumo,acoes:i.resposta.sugestoes.map(s=>s.acao+': '+s.titulo)}))"
echo "== 6. estado do agendador"
curl -fsS -H "X-Agenda-Segredo: $AGENDA_SEGREDO" "$BASE/interno/estado" | json "JSON.stringify(d,null,1)"
echo
echo "OK. 'demonstracao:true' = modo mock (sem IA). Com HERMES_MODO=openai e a chave do Nemotron, esse campo some e o texto vem do modelo."
echo "Para repetir o teste inteiro: SEMANA=2026-01-05 ./deploy/testar-ec2.sh   (outra data)."
