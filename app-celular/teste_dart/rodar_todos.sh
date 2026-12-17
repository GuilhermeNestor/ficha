#!/bin/sh
# Roda todas as verificações Dart do banco, cada uma num banco vazio novo.
# Uso (precisa do Dart SDK no PATH): sh teste_dart/rodar_todos.sh
AQUI=$(cd "$(dirname "$0")" && pwd)
export FIXTURES=${FIXTURES:-$AQUI/fixtures}
falhas=0
for t in verificar_pausas verificar_estabilidade verificar_evidencias verificar_gravacoes \
         verificar_fichas_relogio verificar_backup verificar_importacao_ia; do
  echo "== $t"
  DBDIR=$(mktemp -d) sh "$AQUI/rodar.sh" "$AQUI/tool/$t.dart" || falhas=$((falhas + 1))
done
echo "$falhas arquivo(s) com falha"
[ "$falhas" -eq 0 ]
