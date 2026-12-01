---
name: habblaud-create-issue
description: Redigir ou abrir uma issue do Habblaud para relatar um bug ou discutir uma proposta de mudança.
---

Leia o [guia de contribuição](../../CONTRIBUTING.md). Identifique o repositório de destino pelo pedido, pelos links e pelos remotos configurados. O fork e o projeto de origem têm listas de issues separadas. Se houver dúvida sobre o destino, prepare o rascunho e confirme onde publicá-lo.

Procure issues abertas e fechadas usando termos que descrevam o recurso e o sintoma. Use `gh issue list --repo DONO/REPO --state all --search 'termos'` e leia os resultados relevantes. Se já houver uma issue sobre o mesmo problema, envie o link e explique o que ela já cobre.

Se o assunto vier do upstream (`marmottajr/habblaud`), procure também o item no [catálogo de contribuições do upstream](../../docs/upstream/catalog.json): se ele já tiver issue no fork, complemente essa issue em vez de abrir outra. Inclua a seção **Referências de origem**, com URLs completas, e registre a issue no catálogo, conforme as [regras de rastreabilidade](../../docs/upstream/README.md).

Escreva no idioma da discussão. No título, identifique o comportamento afetado de um jeito que facilite a busca.

- Para um bug, descreva os passos para reproduzir o problema, o resultado esperado e o observado. Inclua os dados do ambiente que façam diferença, como integração de agente, uso do aplicativo desktop ou do navegador, sistema operacional e versão. Deixe claro o que você conseguiu reproduzir e o que veio do relato original.
- Para uma proposta, descreva o comportamento atual, o que deve mudar para quem usa o Habblaud e como verificar o resultado. Registre as decisões em aberto. Mudanças maiores ou que alterem o comportamento do escritório devem ser discutidas antes da implementação.
- Use exemplos sem dados pessoais, credenciais ou conteúdo privado de sessões. Para capturas do escritório, use o modo demonstração (`?mock=1` na URL ou `npm run demo`).

Se o pedido for um rascunho, entregue o título e o corpo da issue. Se for para abri-la, publique no repositório identificado e retorne o link. Se a operação expirar, confira se a issue foi criada antes de tentar novamente.
