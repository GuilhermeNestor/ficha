# FP • Atualização do relógio e conferência da v4

Base de 13/12/2026: GuilhermeNestor/ficha, branch v4-estabilizacao, ead3c1e.
Este pacote contém arquivos completos alterados e novos. Não é um APK nem um
pacote Zepp instalado. Use a raiz da v4, não a v3, a main ou o teste-backup.

## Aplicar no Windows

1. Termine e sincronize qualquer treino pendente antes de instalar. Não desinstale
   o aplicativo para atualizar. Faça uma cópia de segurança dos seus dados.
2. Em uma cópia limpa da v4, confira `git log -1 --oneline` e `git status --short`.
   Se precisar de uma cópia nova:
   `git clone -b v4-estabilizacao --single-branch https://github.com/GuilhermeNestor/ficha.git fp-v4`.
3. Extraia o ZIP e copie as pastas app-relogio, app-celular e docs para a raiz que
   já contém essas pastas. Mescle e substitua apenas os arquivos correspondentes.
   Não apague o restante. Se a branch tiver avançado, compare primeiro.
4. Atualize o celular para descontar pausas no histórico e no Personal. Use a
   mesma assinatura do app já instalado. O banco continua na versão 6.
   O relógio também funciona sozinho; o Android antigo inclui pausas no total.

PowerShell, a partir da raiz, com o Android conectado:

~~~powershell
cd app-celular
flutter pub get
flutter analyze
flutter run
~~~

Em outro terminal, a partir da raiz, para o relógio:

~~~powershell
cd app-relogio
npm install
npm test
zeus.cmd build
zeus.cmd preview
~~~

Para os testes Node use Node 22.13+ ou 24. Para instalação pelo QR use a prévia do
Zeus e o modo desenvolvedor no Zepp. A compilação não instala o app sozinha.

## Ensaio no Amazfit Balance

1. Inicie uma ficha com voador, supino e corda. Complete o voador.
2. No supino, ajuste a carga e registre duas reps. Deslize à esquerda ou toque
   LISTA. Gire a coroa ou deslize verticalmente; toque em corda. A lista não pausa
   o relógio, mas não há detector ativo nela. Para voltar sem trocar, deslize à direita.
3. Termine a corda. O supino deve voltar com a mesma série, carga e duas reps.
   Uma linha concluída não deve abrir outra série. A coroa encerra a série com
   pelo menos uma rep; −1 corrige contagens acima do real.
4. No descanso, ajuste com a coroa. Pause faltando 45 s, espere dois minutos,
   apague a tela e retome: ainda devem faltar 45 s. PULAR encerra só o descanso.
   Um descanso adiado segue pelo horário, sem alerta enquanto outro exercício está ativo.
5. Deixe a tela apagar sem pausar por mais de 15 s. Confira a retomada, a vibração
   no fim do descanso e o tempo ativo. Se a tela acordar após o prazo, deve ir
   à próxima série. Verifique também uma série aberta antes da quinta rep.
   O serviço de alarme não tem acesso ao acelerômetro: confira e corrija as reps
   se o sistema suspender a interface. Use o toque no contador para somar uma.
6. Na lista, toque ENCERRAR e cancele. Depois confirme. Somente séries concluídas
   devem entrar no resumo parcial; sem séries, a confirmação descarta o treino.
7. Sem internet, conclua um treino, saia e volte. Não deve permitir outro antes da
   confirmação do celular. Sincronize, reenvie se a comunicação cair e confira um
   único treino, os pesos reais, a ordem e o tempo descontando as pausas.

## Conferência dos 16 itens anteriores, antes desta atualização local

Comparação entre dd66209 e ead3c1e. Os commits 1968f2e, 8a13183 e ead3c1e
alteraram relógio, Android e validação da IA no cliente, respectivamente.
A EC2 e o servidor não estão nesta branch; não há comprovação de correções remotas.

| Nº | Situação no Git | Evidência ou pendência |
|---|---|---|
| 01 | Corrigido | Importação de multi-detectores.js funciona. |
| 02 | Corrigido no fluxo normal | Home e sessão recusam outra ficha; mais de seis horas não apagam a sessão. |
| 03 | Corrigido para novos registros do relógio | Zero reps não gera série, treino vazio não gera resultado, exercícios pulados sem série não enviam carga. A v4 ainda avançava a zero; este pacote mantém a tela. |
| 04 | Parcial | −1 e carga ligada à base nova. Formato legado não informa a base; detector ainda infere lacunas. Lista e pausa vêm neste pacote. |
| 05 | Corrigido no esquema | Banco v6 cria gravacoes e gravacao_partes na instalação e atualização. SQL isolado repetido com dados preservados. |
| 06 | Parcial | Projeto principal unificado na raiz. Legado ainda usa o mesmo ID e release recorre à assinatura debug sem key.properties. |
| 07 | Pendente | Ponte ainda bloqueia revisão superior sem importação assistida. |
| 08 | Parcial | Deduplicação por origem; perfil usa compensação em caso de erro, não transação única. Há filtro SQL mas main.dart ainda chama listarResultados sem filtro. |
| 09 | Pendente | Preferências de medidas ainda não cobrem todos os envios manuais. |
| 10 | Sem correção comprovada | Separação de contas nas filas e identidade MCP precisam de teste conjunto. |
| 11 | Sem correção comprovada | Exclusão da caixa e da memória depende do servidor. |
| 12 | Parcial | allowBackup=false. Credencial fixa, transporte HTTP e guarda do token ainda exigem trabalho. |
| 13 | Parcial | Validação Dart do par sessão/exercício e carga de referência. Reps e cargas ainda ficam em conjuntos distintos e inclui carga planejada. Exemplo: 8×50 e 12×40 podem sustentar indevidamente 12×50. |
| 14 | Sem correção comprovada | Separar teste e revisão automática; verificar data de corte no servidor. |
| 15 | Pendente no cliente | ia_chat.dart não mudou: paginação e aviso de dados antigos. |
| 16 | Pendente no cliente | ia_auto.dart não mudou: importação interrompida e limite de lote em bytes. |

## Limites da verificação

14 testes Node passaram, oito existentes e seis adicionais com interfaces Zepp
simuladas. O novo teste Android está em app-celular/teste_dart/tool/verificar_pausas.dart.
Pode ser executado em ambiente de testes isolado com SDK Dart e shell POSIX,
dentro de app-celular/teste_dart: `sh rodar.sh tool/verificar_pausas.dart`.
Não foram executados aqui Dart, Flutter, Zeus, o Balance físico ou o Hermes real.

Referências Zepp OS:
[retomar a página](https://docs.zepp.com/docs/reference/device-app-api/newAPI/display/setWakeUpRelaunch/),
[alarme](https://docs.zepp.com/docs/reference/device-app-api/newAPI/alarm/set/) e
[restrições do serviço](https://docs.zepp.com/docs/guides/framework/device/app-service/).
