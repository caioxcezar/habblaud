---
name: habblaud-port-upstream-pr
description: Portar (importar ou adaptar) um PR aberto ou não aprovado do repositório original (marmottajr/habblaud) para este fork, preservando a atribuição do autor e garantindo conformidade com a skill de desenvolvimento e testes.
---

Use esta skill quando o pedido for para aproveitar, portar ou adaptar um pull request (aberto, fechado ou não integrado) do repositório original `https://github.com/marmottajr/habblaud` neste fork.

## 1. Triagem e análise do PR upstream

1. Identifique o PR pelo número ou URL em `marmottajr/habblaud` e leia descrição, comentários, revisões e commits (por exemplo com `gh pr view <numero> --repo marmottajr/habblaud --comments` e `gh pr diff <numero> --repo marmottajr/habblaud`).
2. Verifique **por que** o PR não foi integrado no upstream: pode estar apenas aguardando revisão, mas também pode ter bugs, testes quebrados, conflitos, decisões de design em aberto ou problemas apontados na discussão. Leve todo esse contexto em consideração antes de aplicar o código.
3. Confirme que o projeto segue a licença MIT ([LICENSE](../../LICENSE)) e que não há código de terceiros incompatível no PR. Mantenha o arquivo `LICENSE` original intacto.
4. Confira se o PR não viola as regras do projeto — em especial o aviso **Habblaud World: dados verdadeiros** em [AGENTS.md](../../AGENTS.md) e [shared/world/README.md](../../shared/world/README.md). Se violar, recuse a importação e explique o motivo ao usuário.
5. Verifique se o problema já foi corrigido neste fork ou se conflita com customizações locais. Se houver dúvida de comportamento esperado, esclareça com o usuário antes de implementar.
6. Consulte o registro do PR em [`docs/upstream/catalog.json`](../../docs/upstream/catalog.json): classificação, microtarefa e issue do fork. Trabalhe na issue do fork indicada e siga as [regras de rastreabilidade](../../docs/upstream/README.md). Um PR pode ser portado só em parte; registre o que ficou de fora.

## 2. Worktree isolada e obtenção do PR

1. Siga as regras de isolamento da [skill de desenvolvimento](../habblaud-develop-issue/SKILL.md): confira `git worktree list`, atualize o remoto do fork (`git fetch origin`) e crie uma worktree própria fora do checkout principal, por exemplo:
   `git worktree add -b upstream-pr/<numero>-<slug> ../habblaud-upstream-pr-<numero> origin/<base>`.
2. Execute todas as edições, instalações, testes e commits dentro dessa worktree, preservando branches, arquivos e processos de outros agentes.
3. Garanta que o remoto `upstream` aponte para o repositório original:
   - Confira com `git remote -v`.
   - Se não existir, adicione: `git remote add upstream https://github.com/marmottajr/habblaud.git`.
4. Baixe o PR para uma branch temporária de inspeção:
   `git fetch upstream pull/<numero>/head:upstream-pr-<numero>-raw`.
5. Revise o histórico, os autores e o diff completo antes de aplicar:
   `git log --format="%H %an <%ae> %s" HEAD..upstream-pr-<numero>-raw`.

## 3. Aplicação e atribuição correta do(s) desenvolvedor(es)

Preserve sempre o crédito de quem escreveu o código original:

- **Quando os commits se aplicam limpos (`cherry-pick` ou `merge`):**
  - Use `git cherry-pick -x <sha>` (para commits específicos) ou `git merge upstream-pr-<numero>-raw`.
  - O Git preserva automaticamente o `Author` original e registra você como `Committer`.
  - Referencie o PR upstream na mensagem (ex.: `Baseado em https://github.com/marmottajr/habblaud/pull/<numero>`).
- **Quando precisar adaptar, resolver conflitos relevantes, fazer squash ou complementar o PR:**
  - Obtenha o nome e o e-mail exatos de cada autor original nos commits do PR (`git log --format="%an <%ae>" HEAD..upstream-pr-<numero>-raw`).
  - Adicione um trailer `Co-authored-by:` para cada autor original ao final da mensagem do commit (com uma linha em branco antes dos trailers) e referencie o PR original no corpo:
    ```text
    fix: descrição objetiva da mudança

    Adaptado de https://github.com/marmottajr/habblaud/pull/<numero>.

    Co-authored-by: Nome do Dev <email-ou-noreply@users.noreply.github.com>
    ```
  - Se o commit for integralmente do autor original mas precisou ser recriado manualmente, use `git commit --author="Nome <email>"`.

Após trazer as mudanças para sua branch de trabalho, remova a branch temporária de inspeção (`git branch -D upstream-pr-<numero>-raw`).

## 4. Conformidade com a skill de desenvolvimento e testes

Trate o código importado com o mesmo rigor de uma implementação nova, seguindo integralmente a [skill de desenvolvimento](../habblaud-develop-issue/SKILL.md), o [AGENTS.md](../../AGENTS.md) e o [CONTRIBUTING.md](../../CONTRIBUTING.md):

1. **Arquitetura e escopo:** verifique se a alteração segue a estrutura do projeto (`server/sources/`, `shared/`, `client/src/ui/`, `client/src/world/`, `mod/`, `scripts/`, `src-tauri/`), mantém o servidor Node sem dependências de runtime e não traz mudanças fora de escopo.
2. **Textos e traduções (`i18n`):** confira se todo texto visível introduzido ou alterado pelo PR (interface, logs e erros de instaladores) está em português dentro de `tr()` com lacunas numeradas (`tr('Lendo {0}', [arquivo])`), sem template strings dentro de `tr()`. Atualize `shared/locales/en.ts`, `es.ts` e `fr.ts` caso o PR upstream tenha omitido traduções e rode `npm run i18n:check`.
3. **Changelog:** registre mudanças visíveis na seção **Não lançado** do `CHANGELOG.md` (com a URL completa do PR original e o autor).
4. **Testes das novas features e correções (obrigatório):**
   - Verifique se o PR upstream inclui testes que realmente provam a correção do bug ou o comportamento da nova feature (incluindo casos de borda e proteção contra regressão).
   - **Se não houver testes ou se a cobertura for insuficiente, escreva os testes necessários** seguindo os padrões dos testes próximos no repositório.
   - Verifique o comportamento também pelo ponto de entrada afetado quando aplicável.
5. **Verificações completas (com Node.js 22.12 ou superior):**
   - `npm run i18n:check` (sempre que houver textos tocados)
   - `npm run typecheck`
   - `npm test`
   - `npm run build`
   - Para plugins do Claude Code alterados: `claude plugin validate <caminho-do-plugin>` e `claude plugin test <caminho-do-plugin>`.
   - Para mudanças em Rust no desktop (`src-tauri/`): `npm run desktop:check` ou `npm run desktop:test`, conforme a mudança.

Se precisar adicionar commits extras de ajuste (testes, traduções, correções de conflito ou adequação às regras do fork), mantenha os commits organizados e claros.

## 5. Sincronização final e entrega

1. Antes de publicar, atualize a referência da base no fork (`git fetch origin`), verifique se há conflitos com `origin/<base>`, sincronize se necessário e rode novamente as verificações.
2. Publique a branch no repositório de destino (`caioxcezar/habblaud` quando este for o projeto solicitado e houver permissão de escrita direta; não confundir o fork do projeto com um fork pessoal de contribuição) e abra ou atualize o PR conforme a [skill de pull requests](../habblaud-open-pr/SKILL.md).
3. Na descrição do PR, inclua a seção **Contribuição de origem** do modelo das [regras de rastreabilidade](../../docs/upstream/README.md) (PR e commits originais, autores, o que foi reaproveitado, adaptado e descartado, testes originais e novos), o resultado das verificações e a branch e o caminho local da worktree para limpeza após o merge.
4. No mesmo PR, atualize os itens e a microtarefa em `docs/upstream/catalog.json` (issue, PR, estado e uma entrada em `history`) e rode `npx tsx scripts/upstream-catalog.ts format` e `check`.

## AVISO — Habblaud World: dados verdadeiros

Antes de importar ou editar mudanças em `shared/world/` ou `server/world/`, leia o [guia do World](../../shared/world/README.md). Os dados publicados devem refletir o escritório real desta máquina. Confira os campos enviados com a [lista de privacidade](../../docs/world/privacidade.md).

## NOTICE — Habblaud World: truthful data

Before importing or editing changes in `shared/world/` or `server/world/`, read the [World guide](../../shared/world/README.md). Published data must reflect the real office on this machine. Check the outgoing fields against the [privacy list](../../docs/world/privacidade.md).
