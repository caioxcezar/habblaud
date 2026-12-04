---
name: habblaud-review-pr
description: Revisar um PR do Habblaud, fazer o merge quando estiver pronto e remover as worktrees e branches usadas pelo PR.
---

Identifique o PR pela URL ou pelo número no repositório indicado. Antes de começar a revisão, verifique se o PR já tem a label `reviewing`. Se já estiver marcado com `reviewing`, não inicie outra revisão e avise o usuário, salvo se o pedido for explicitamente para retomar essa revisão. Se estiver livre, reivindique a revisão adicionando a label `reviewing` ao PR (criando a label no repositório se ainda não existir), por exemplo com `gh pr edit <numero> --repo DONO/REPO --add-label reviewing`.

Registre a base, o repositório e a branch de origem e o SHA da ponta do PR (`headRefOid`). Leia a issue, a discussão e o diff completo. Para testar localmente, use uma worktree de revisão separada no SHA exato, com `git worktree add --detach <caminho-livre> <sha>`.

Verifique se a mudança resolve a issue, se preserva o comportamento dos demais casos e se os testes cobrem o risco da alteração. Confira se o título, a descrição do PR e o diff estão alinhados — sem alterações fora do escopo ou não descritas, e sem promessas no título ou corpo que o código não cumpre. Confira as verificações do [guia de contribuição](../../CONTRIBUTING.md) e os resultados da CI para a revisão atual. Para mudanças no Habblaud World, confira os dados enviados conforme o [aviso do projeto](../../AGENTS.md) e a [lista de privacidade](../../docs/world/privacidade.md).

Num PR derivado do upstream, confira também a seção **Contribuição de origem**, a autoria original (`cherry-pick -x` ou `Co-authored-by`) e a atualização de [`docs/upstream/catalog.json`](../../docs/upstream/catalog.json): `fork.platforms` só registra o que foi validado de fato. As regras estão em [`docs/upstream/README.md`](../../docs/upstream/README.md).

Quanto ao [`CHANGELOG.md`](../../CHANGELOG.md), o agente revisor pode resolver conflitos de merge exclusivamente nesse arquivo (preservando as entradas já escritas de ambos os lados, sem alterar o restante do PR), pois ele não impacta o desenvolvimento; depois de resolver o conflito, acompanhe os checks e atualize o SHA revisado antes do merge. O revisor **não** pode, porém, adicionar novas entradas nem redigir o que foi feito no `CHANGELOG.md`: se o desenvolvedor deixou de registrar a mudança quando ela exige entrada, trate isso como um problema de revisão, registre no PR e devolva para correção.

Se encontrar um problema, registre no PR onde ele ocorre, o efeito e como verificá-lo. Remova a label `reviewing` com `gh pr edit <numero> --repo DONO/REPO --remove-label reviewing` e deixe o PR aberto para correção. Quando houver novos commits, reveja o que mudou e confira os testes da nova versão.

Se a revisão passar, acompanhe os checks pendentes e faça o merge pelo método aceito no repositório, respeitando aprovações obrigatórias, conflitos, rascunhos e filas de merge. Use `gh pr merge <URL> --match-head-commit <sha-revisado>` com a opção do método escolhido quando necessário. Se a ponta mudar, revise a nova versão. Se houver bloqueio que dependa de outra pessoa, informe qual é. Confirme o estado `MERGED` no GitHub antes da limpeza, inclusive quando o PR entrar em fila.

## Limpeza após o merge

1. A partir de fora das worktrees a remover, use `git worktree list --porcelain` e os dados da entrega para identificar as worktrees de desenvolvimento e revisão deste PR. Inclua branches auxiliares criadas para ele. Preserve o checkout principal, a base e recursos compartilhados com outro agente ou PR.
2. Para cada worktree liberada, confira o SHA, o estado com `git -C <caminho> status --short --untracked-files=all` e se há arquivos locais ignorados que precisem ser preservados. Remova a worktree com `git worktree remove <caminho>`. Se houver trabalho novo, uso ativo, bloqueio ou dúvida sobre a origem, preserve o recurso e indique a pendência.
3. Remova as branches locais dedicadas ao PR depois de liberar suas worktrees. Confira o SHA antes de excluir. Após squash ou rebase, o Git pode recusar `git branch -d` por falta de ancestralidade. Para uma branch exclusiva cuja ponta corresponda exatamente ao SHA revisado e integrado, use `git update-ref -d refs/heads/<branch> <sha-confirmado>` após verificar que nenhuma worktree ainda a utiliza.
4. Confira se o GitHub já apagou a branch de origem. Se ela ainda existir, for exclusiva do PR e você tiver permissão, remova-a no remoto de origem com `git push --force-with-lease=refs/heads/<branch>:<sha-revisado> <remoto> :refs/heads/<branch>`. A condição de SHA protege commits enviados depois da revisão. Se o remoto recusar a condição, preserve a nova ponta.
5. Se você tiver permissão no repositório, remova a label `reviewing` do PR (`gh pr edit <numero> --repo DONO/REPO --remove-label reviewing`) e, se houver issue associada com a label `working`, remova-a também (`gh issue edit <numero> --repo DONO/REPO --remove-label working`).

Confira novamente as worktrees e branches locais e a referência no remoto de origem. Entregue o link do PR, o resultado do merge e qualquer recurso que precisou ser preservado, com o motivo.
