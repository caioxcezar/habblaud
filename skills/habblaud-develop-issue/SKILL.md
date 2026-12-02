---
name: habblaud-develop-issue
description: Desenvolver uma issue do Habblaud em uma worktree e branch próprias, verificar a mudança e abrir o PR.
---

Leia a issue e os comentários no repositório indicado. Use os passos de reprodução e as decisões dos mantenedores para definir como verificar o resultado. Se uma decisão em aberto puder mudar o comportamento esperado, esclareça esse ponto antes de implementar.

Se a issue vier de uma contribuição do upstream, leia o registro dela em [`docs/upstream/catalog.json`](../../docs/upstream/catalog.json), siga a [skill de portar PRs](../habblaud-port-upstream-pr/SKILL.md) e atualize o catálogo no mesmo PR, conforme as [regras de rastreabilidade](../../docs/upstream/README.md).

Antes de começar, verifique se a issue já tem responsável (`assignees`) ou a label `working`. Se já estiver atribuída ou marcada com `working`, não inicie o trabalho e avise o usuário, salvo se o pedido for explicitamente para retomar essa tarefa. Se estiver livre, reivindique a issue atribuindo-a ao usuário atual e adicionando a label `working` (criando a label no repositório se ainda não existir), por exemplo com `gh issue edit <numero> --repo DONO/REPO --add-assignee @me --add-label working`.

Outros agentes podem estar usando o mesmo clone. Antes de editar, identifique o remoto e a branch de destino, atualize a referência com `git fetch <remoto>` e confira as branches e os caminhos ocupados com `git worktree list`. Crie uma worktree fora do checkout principal, com caminho livre e branch nova, por exemplo `git worktree add -b issue/42-status ../habblaud-42-status <remoto>/<base>`. Se o nome estiver ocupado por outra tarefa, escolha outro; se já existir branch ou worktree para a mesma issue, pare e avise o usuário. Ao retomar sua própria tarefa, use a worktree já criada para ela.

Execute todas as edições, instalações, verificações e commits dentro dessa worktree. Preserve as branches, arquivos e processos usados pelos demais agentes.

Siga o [AGENTS.md](../../AGENTS.md) e o [guia de contribuição](../../CONTRIBUTING.md). Investigue o comportamento pelo ponto de entrada afetado e pelos testes próximos. Para um status de agente incorreto, acompanhe o valor desde a integração em `server/sources/`, passando pelo modelo em `shared/`, até o navegador. Para um erro de renderização, comece em `client/src/ui/` ou `client/src/world/`. Os hooks das integrações ficam em `mod/`, os instaladores em `scripts/` e o aplicativo desktop em `src-tauri/`. Preserve o funcionamento do servidor Node sem dependências de runtime.

Escreva os textos visíveis, inclusive logs e erros dos instaladores, em português dentro de `tr()`. Use lacunas numeradas, como em `tr('Lendo {0}', [arquivo])`. Atualize as chaves correspondentes em `shared/locales/en.ts`, `es.ts` e `fr.ts` e rode `npm run i18n:check`. Descreva mudanças visíveis na seção **Não lançado** do `CHANGELOG.md`.

Verifique o resultado com um teste focado ou repetindo os passos da issue pelo ponto de entrada afetado. Com Node.js 22.12 ou superior, rode `npm run typecheck`, `npm test` e `npm run build`. Para um plugin do Claude Code alterado, rode também `claude plugin validate <caminho-do-plugin>` e `claude plugin test <caminho-do-plugin>`. Para mudanças em Rust no desktop, use `npm run desktop:check` ou `npm run desktop:test`, conforme a mudança.

Após concluir e commitar as alterações da issue, e antes de abrir ou atualizar o PR, atualize a referência da branch de destino com `git fetch <remoto>` e verifique se há conflitos de merge com `<remoto>/<base>`. Se a base tiver avançado ou houver conflitos, atualize a branch (com `git merge <remoto>/<base>` ou `git rebase <remoto>/<base>`), resolva todos os conflitos preservando as mudanças de ambos os lados e rode novamente as verificações (incluindo `npm run i18n:check` se textos tiverem sido tocados) antes de publicar.

Antes de publicar, confirme o repositório da branch de origem do PR (se já existir), o tracking e o remoto de push. Se o usuário tem escrita direta no destino, não use nem recrie um fork pessoal; use a branch remota do PR mesmo que o nome local seja diferente. Publique a branch e abra ou atualize o PR conforme a [skill de pull requests](../habblaud-open-pr/SKILL.md). Entregue o link do PR com a referência à issue, as verificações feitas e eventuais pendências. Informe ao revisor a branch e o caminho local da worktree e libere-a para limpeza após o merge.

## AVISO — Habblaud World: dados verdadeiros

Antes de editar `shared/world/` ou `server/world/`, leia o [guia do World](../../shared/world/README.md). Os dados publicados devem refletir o escritório real desta máquina. Confira os campos enviados com a [lista de privacidade](../../docs/world/privacidade.md).

## NOTICE — Habblaud World: truthful data

Before editing `shared/world/` or `server/world/`, read the [World guide](../../shared/world/README.md). Published data must reflect the real office on this machine. Check the outgoing fields against the [privacy list](../../docs/world/privacidade.md).
