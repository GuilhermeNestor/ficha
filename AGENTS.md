# FP — instruções para continuar o desenvolvimento

Leia [o guia do projeto](docs/PROJETO.md) antes de editar. Confira a branch com
`git branch --show-current`, o commit com `git log -1 --oneline` e mudanças
locais com `git status --short`. O guia descreve uma versão identificada;
se o código avançou, confira o diff e atualize as conclusões.

- Relógio em uso: **app-relogio/** na raiz. Não implante a cópia de teste por engano.
- Android oficial (com Personal IA): **app-celular/** na raiz. `teste-backup/` não é base.
- Servidor oficial (EC2): **servidor/**. Segurança: [SEGURANCA.md](SEGURANCA.md).
  Estado e pendências: [PROGRESSO.md](PROGRESSO.md). Agentes: `.claude/agents/`.
- Preserve treinos sem internet, IDs estáveis, confirmações por registro e
  migrações SQLite incrementais. Nunca apague o banco para corrigir uma migração.
- O Hermes consulta o histórico e propõe ações. Alterar a ficha exige aceite do usuário.
- A atualização de lista, pausa e retomada do relógio foi adiada pelo responsável.
  Não a aplique como parte de outra tarefa.
- Não versione dados pessoais, banco real, arquivos de ambiente, tokens ou chaves SSH.
- Ao entregar: informe pasta alvo, comportamento, testes executados e o que
  ainda depende de dispositivo ou serviço real. Quando solicitado, forneça o
  código completo no chat. Registre no guia somente o que foi verificado.
