---
name: habblaud-open-pr
description: Preparar, abrir ou atualizar um pull request do Habblaud e relatar como a mudança foi verificada.
---

Leia o [guia de contribuição](../../CONTRIBUTING.md). Identifique pelo pedido e pela issue o repositório e a branch de destino. Confira a branch local, os remotos com `git remote -v` e o diff completo em relação à base. Em contribuições por fork, envie a branch de trabalho para o fork do colaborador e abra o PR contra a base escolhida. Para colaboradores com permissão de escrita no próprio repositório de destino, prefira publicar uma branch de trabalho nele (sem fork pessoal). Neste projeto, se o destino for `caioxcezar/habblaud`, confira que `origin` aponta para ele; `upstream` continua reservado a `marmottajr/habblaud`. Não presuma a existência de um remoto `fork`. Esclareça qualquer dúvida sobre o destino antes de publicar.

Revise os commits e arquivos que entrarão no PR. Inclua apenas o trabalho solicitado. Para mudanças visíveis, confira a entrada em **Não lançado** no `CHANGELOG.md`. Para textos alterados, confira as traduções com `npm run i18n:check`.

Com Node.js 22.12 ou superior, rode as verificações do guia de contribuição e da [CI](../../.github/workflows/ci.yml): `npm run typecheck`, `npm test` e `npm run build`. Para cada plugin do Claude Code afetado, rode também os comandos de validação e teste indicados no guia. Registre os resultados e identifique as verificações que falharam ou ficaram pendentes.

Use um título claro. No corpo do PR, explique o problema, o que muda para quem usa o Habblaud e como você verificou o resultado. Referencie a issue relacionada, se houver. Use uma referência de fechamento automático apenas quando a mudança resolver a issue. Quando uma captura ou um GIF ajudar a entender a mudança, use o modo demonstração (`?mock=1` ou `npm run demo`) para preservar a privacidade das sessões reais.

Se o PR derivar do upstream, inclua a seção **Contribuição de origem** do modelo das [regras de rastreabilidade](../../docs/upstream/README.md) e rode `npx tsx scripts/upstream-catalog.ts check` depois de atualizar o catálogo.

Se o pedido for pelo texto do PR, entregue o rascunho. Se for para abrir o PR, confira antes se já existe um entre as mesmas branches de origem e destino. Indique explicitamente o repositório e as branches ao publicar. Para colaboradores com escrita direta, publique com `git push -u origin HEAD:refs/heads/BRANCH` (depois de confirmar que `origin` é o destino e que BRANCH é a branch de trabalho, nunca a base). Abra com `gh pr create --repo DONO/REPO --base BASE --head BRANCH --body-file ARQUIVO`. Para atualizar um PR existente, consulte `gh pr view NUMERO --repo DONO/REPO --json headRefName,headRepository,baseRefName` e use o nome da branch de origem retornado, inclusive se for diferente da branch local (por exemplo, `recovery/pr-72`). Nunca crie outro PR só por causa dessa diferença; não faça push direto à base ou force push sem autorização. Para um PR a partir de um fork, use `gh pr create --repo DONO/REPO --base BASE --head DONO_DO_FORK:BRANCH --body-file ARQUIVO`. Entregue o link do PR e o resultado das verificações. Se a criação tiver resultado incerto, consulte o repositório antes de tentar novamente.

## AVISO — Habblaud World: dados verdadeiros

Para um PR que altere `shared/world/` ou `server/world/`, leia o [guia do World](../../shared/world/README.md). Confira os campos enviados com a [lista de privacidade](../../docs/world/privacidade.md) e explique no PR o que muda nos dados que saem da máquina. Esses dados devem refletir o escritório real.

## NOTICE — Habblaud World: truthful data

For a PR that changes `shared/world/` or `server/world/`, read the [World guide](../../shared/world/README.md). Check the outgoing fields against the [privacy list](../../docs/world/privacidade.md) and explain in the PR how the change affects data leaving the machine. That data must reflect the real office.
