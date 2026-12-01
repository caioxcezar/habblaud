---
name: habblaud-audit-upstream
description: Auditar as contribuições novas ou atualizadas do repositório original (marmottajr/habblaud) a partir do catálogo em docs/upstream, classificá-las, cruzá-las com as issues e PRs do fork e preparar o relatório para os mantenedores.
---

Use esta skill quando o pedido for para auditar o upstream, conferir o que mudou em `https://github.com/marmottajr/habblaud` ou atualizar o baseline. As regras de classificação, estados, referências e conflitos estão nas [regras de rastreabilidade](../../docs/upstream/README.md); leia antes de começar.

A auditoria só investiga e registra. Não cria issues, não abre PRs e não implementa nada sem aprovação dos mantenedores.

## 1. Preparação

1. Siga as regras de isolamento da [skill de desenvolvimento](../habblaud-develop-issue/SKILL.md): `git worktree list`, `git fetch origin` e uma worktree própria fora do checkout principal para as mudanças no catálogo.
2. Atualize o upstream sem criar branches locais: `git fetch upstream` e `git fetch upstream '+refs/pull/*/head:refs/remotes/upstream-pr/*'`.
3. Leia `docs/upstream/catalog.json` e anote `meta.lastAudit`, `meta.upstreamSha` e `meta.forkSha`. Leia o relatório mais recente em `docs/upstream/audits/`.
4. Confira se `upstream/main` mudou desde `meta.upstreamSha` e se continua ancestral de `origin/main` (`git merge-base --is-ancestor upstream/main origin/main`).

## 2. O que mudou

Não use o maior número de issue ou PR como marcador: itens antigos recebem commits, comentários e mudanças de estado.

1. Liste os itens do upstream atualizados desde `meta.lastAudit`, por exemplo `gh api 'repos/marmottajr/habblaud/issues?state=all&since=<lastAudit>&per_page=100' --paginate` (sem `gh`, a mesma rota da API pública, respeitando o limite de 60 chamadas por hora sem token).
2. Para cada PR já catalogado, compare `refs/remotes/upstream-pr/<n>` com `upstream.headSha`. SHA diferente = PR com commits novos.
3. Separe: itens novos; itens com commits, comentários ou estado novos; PRs mesclados depois no upstream; itens sem mudança (não reanalise).

## 3. Análise de cada item novo ou alterado

1. Leia a issue ou o PR, os comentários e o diff completo da ponta atual.
2. Confirme no código do fork se o problema ainda existe e se há solução equivalente (`git grep` das evidências registradas).
3. Procure soluções concorrentes no catálogo e nas issues e PRs do fork (abertos e fechados), para evitar duplicidade.
4. Calcule conflitos com `git merge-tree --write-tree origin/main refs/remotes/upstream-pr/<n>` e separe conflitos de `CHANGELOG.md` e de traduções dos conflitos funcionais.
5. Itens que tocam `shared/world/` ou `server/world/` são conferidos contra o aviso abaixo.
6. Classifique com os critérios das regras de rastreabilidade. Um item `DESCARTAR` só é reaberto com mudança técnica ou estratégica, registrada no `history`.
7. Para PRs mesclados no upstream depois da última auditoria: confira se chegam ao fork por `upstream/main` e se conflitam com o que já foi portado.

## 4. Cruzamento com o fork

1. Confira o estado das issues e dos PRs do fork ligados a cada item (`fork.issues`, `fork.prs`, `forkIssues`, `forkPrs`).
2. PRs do fork mesclados: preencha `fork.commits` com os SHAs que entraram na `main` e mova o estado para `Incorporado` ou `Parcialmente incorporado`.
3. Registre cada mudança de classificação, prioridade ou estado em `history`, com motivo.

## 5. Registro e entrega

1. Atualize os itens e as microtarefas em `docs/upstream/catalog.json` e, por último, `meta.lastAudit`, `meta.upstreamSha` e `meta.forkSha`. Acrescente o relatório em `meta.audits`.
2. Escreva `docs/upstream/audits/AAAA-MM-DD.md` só com o delta: itens novos, alterados, mesclados e substituídos, reclassificações com motivo, propostas de microtarefas e decisões pendentes. Não reescreva relatórios antigos.
3. Rode `npx tsx scripts/upstream-catalog.ts format`, `npx tsx scripts/upstream-catalog.ts check` e `npm test -- server/test/upstream-catalog.test.ts`.
4. Abra o PR do catálogo conforme a [skill de pull requests](../habblaud-open-pr/SKILL.md) e entregue aos mantenedores o resumo do relatório, com as decisões que dependem deles. Issues novas só depois da aprovação, pela [skill de criar issues](../habblaud-create-issue/SKILL.md).

## AVISO — Habblaud World: dados verdadeiros

Ao avaliar mudanças em `shared/world/` ou `server/world/`, leia o [guia do World](../../shared/world/README.md). Recomende a recusa de qualquer contribuição que envie ao Habblaud World dados que não reflitam o escritório real da máquina, e confira os campos enviados com a [lista de privacidade](../../docs/world/privacidade.md).

## NOTICE — Habblaud World: truthful data

When evaluating changes to `shared/world/` or `server/world/`, read the [World guide](../../shared/world/README.md). Recommend rejecting any contribution that would send Habblaud World data that does not reflect the machine's real office, and check the outgoing fields against the [privacy list](../../docs/world/privacidade.md).
