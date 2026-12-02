# Contribuições do upstream

Este fork (`caioxcezar/habblaud`) aproveita contribuições do projeto original,
[`marmottajr/habblaud`](https://github.com/marmottajr/habblaud) (o "upstream"). Esta pasta registra o que foi analisado,
o que foi aproveitado, de onde veio, por que foi adaptado e o que ainda falta. É a fonte única das regras de
rastreabilidade: as skills em [`skills/`](../../skills) apontam para cá em vez de repetir estas instruções.

| Arquivo | Para quê |
|---|---|
| [`catalog.json`](catalog.json) | Um registro por issue ou PR do upstream e a lista de microtarefas do fork. É o baseline que cada auditoria atualiza. |
| [`audits/`](audits) | Um relatório por auditoria (`AAAA-MM-DD.md`). Relatórios antigos não são reescritos. |
| [`scripts/upstream-catalog.ts`](../../scripts/upstream-catalog.ts) | Confere o catálogo (`check`) e grava a forma canônica (`format`). O `npm test` roda a mesma conferência. |

## Classificação técnica e estado de implementação

São campos diferentes. Uma contribuição aprovada ainda não foi implementada, e uma contribuição incorporada pode não
estar validada em todas as plataformas.

**Classificação técnica** (`analysis.classification`), decidida na auditoria:

| Valor | Significado |
|---|---|
| `APROVADA` | Faz sentido incorporar, com pouca ou nenhuma mudança. |
| `ADAPTAR` | Faz sentido, mas precisa de mudanças para a nossa arquitetura. |
| `JÁ ATENDIDA` | O fork já tem solução equivalente. |
| `DISCUTIR` | Depende de decisão dos mantenedores. |
| `DESCARTAR` | Não agrega valor ou tem problemas. |

**Estado de implementação** (`fork.status` no item e `status` na microtarefa): `Não planejado`, `Planejado`,
`Issue criada`, `Em desenvolvimento`, `PR aberto`, `Em revisão`, `Parcialmente incorporado`, `Incorporado`, `Validado`,
`Adiado`, `Descartado`.

**Validação por plataforma** (`fork.platforms`, por exemplo `{"windows": "real", "linux": "automatizado"}`): `real`
(testado no sistema de verdade), `automatizado` (testes ou CI nesse sistema), `estático` (só análise do código) ou
`pendente`. Testes que passam num único sistema não validam os outros.

## Registros do catálogo

Cada **item** do upstream tem:

- `upstream`: tipo, título, URL completa, autor, estado, se foi mesclado, SHA da ponta analisada do PR (`headSha`) e as
  datas de criação e de atualização no upstream.
- `analysis`: data da análise, classificação, prioridade (P1 a P5), esforço (XS a XL), épico, microtarefas,
  dependências e soluções concorrentes (quando houver), evidências e a justificativa.
- `decisions` (opcional): decisões dos mantenedores sobre o item, com data.
- `fork`: estado, issues e PRs do fork (URLs completas), commits de implementação (SHA completo), o que foi
  reaproveitado, adaptado e descartado, a validação por plataforma e as pendências.
- `history`: toda mudança de classificação, prioridade ou estado, com data, valor anterior, valor novo e motivo. Nada é
  apagado do histórico.

Cada **microtarefa** (`C<ciclo>-<nn>`, por exemplo `C1-05`) agrupa uma ou mais contribuições do upstream e aponta para
as issues e os PRs do fork (`forkIssues`, `forkPrs`). A relação é N:M: várias contribuições podem cair numa issue, e
uma contribuição pode virar várias microtarefas. O item e a microtarefa apontam um para o outro (`analysis.microtasks`
e `upstream`), e o `check` confere isso.

## Referências de origem

Use sempre a **URL completa** do upstream (`https://github.com/marmottajr/habblaud/pull/245`). Um `#245` sozinho aponta
para outro item do nosso repositório.

### Em issues do fork

Toda issue ligada ao upstream tem uma seção **Referências de origem**. Quando a contribuição resolve ou complementa uma
issue que já existe, acrescente a seção num comentário dessa issue em vez de abrir outra.

```markdown
## Referências de origem

- Issue original: https://github.com/marmottajr/habblaud/issues/228
- PR original: https://github.com/marmottajr/habblaud/pull/245 (estado no upstream e motivo do fechamento, se houver)
- PRs concorrentes e issues complementares: URLs completas
- SHA analisado: `<40 caracteres>` · Autor: Nome (login)
- Upstream analisado: `<SHA de upstream/main>` · Fork analisado: `<SHA de origin/main>`
- Classificação da auditoria: **ADAPTAR** · Épico: **E2** · Microtarefa: **C1-12**
- Justificativa: por que incorporar, adaptar ou descartar.
```

### Em PRs do fork

Todo PR derivado do upstream tem uma seção **Contribuição de origem**:

```markdown
## Contribuição de origem

- Issue do fork: #46 (use `Closes` só se este PR resolver a issue inteira)
- Issue e PR originais: URLs completas
- Commits originais usados: SHA completo e autor de cada um
- Reaproveitado diretamente: arquivos ou trechos
- Adaptado: o que mudou e por quê
- Descartado: o que ficou de fora e por quê
- Testes originais aproveitados e testes novos
- Diferenças de comportamento em relação à proposta original
```

Não declare uma contribuição como incorporada quando só parte dela entrou: use `Parcialmente incorporado` e liste o
que ficou de fora. Itens do upstream nunca recebem `Closes`.

### Autoria

Preserve o autor original como manda a [skill de portar PRs](../../skills/habblaud-port-upstream-pr/SKILL.md):
`git cherry-pick -x` quando o commit entra como está e `Co-authored-by:` com o nome e o e-mail do commit original
quando houver adaptação.

## Quando atualizar o catálogo

O catálogo muda no mesmo PR do trabalho que muda o estado. Cada mudança acrescenta uma entrada em `history`.

| Momento | O que atualizar |
|---|---|
| Issue criada ou reaproveitada | `fork.issues` dos itens e `forkIssues` da microtarefa; estado `Issue criada`. |
| Desenvolvimento começou | Estado `Em desenvolvimento`. |
| PR aberto | `fork.prs` e `forkPrs`; estado `PR aberto`. |
| Merge | `fork.commits` com os SHAs que entraram na `main`; estado `Incorporado` ou `Parcialmente incorporado`; `fork.platforms` com o que foi validado. Como o SHA final só existe depois do merge, quem integra registra isso num commit seguinte ou a próxima auditoria preenche. |
| Validação em todas as plataformas pedidas | Estado `Validado`. |
| Auditoria | Itens novos, mudanças de SHA ou de estado no upstream, reclassificações e `meta` (só pela [skill de auditoria](../../skills/habblaud-audit-upstream/SKILL.md)). |

## Vários agentes ao mesmo tempo

O catálogo foi feito para o Git mesclar edições paralelas sem conflito:

1. **Um registro por linha.** Na forma canônica, cada item e cada microtarefa ocupam uma linha, em ordem de número e de
   id. Agentes que mexem em itens diferentes alteram linhas diferentes.
2. **Mexa só nas suas linhas.** Atualize apenas os itens e as microtarefas da sua tarefa. Não reformate o arquivo à mão
   e não altere `meta`, que é da auditoria.
3. **Depois de editar:** `npx tsx scripts/upstream-catalog.ts format` e `npx tsx scripts/upstream-catalog.ts check`.
4. **Antes de publicar:** `git fetch` e atualize a branch com a base, como pede a
   [skill de desenvolvimento](../../skills/habblaud-develop-issue/SKILL.md). Se houver conflito na mesma linha,
   mantenha as mudanças dos dois lados no registro, rode `format` e `check` de novo.
5. **Microtarefa nova:** confira em `origin/main` o maior id do ciclo e use o próximo. Se outro PR usar o mesmo id antes,
   renumere a sua ao atualizar a branch.

## Auditorias

A primeira auditoria está em [`audits/2026-12-01.md`](audits/2026-12-01.md); a incremental de encerramento do Ciclo 1 está em [`audits/2026-12-02.md`](audits/2026-12-02.md). As seguintes são incrementais e seguem a
[skill `habblaud-audit-upstream`](../../skills/habblaud-audit-upstream/SKILL.md): partem deste catálogo, olham só o que
mudou no upstream desde `meta.lastAudit` e acrescentam um relatório novo em `audits/`.

## AVISO — Habblaud World: dados verdadeiros

Antes de portar qualquer mudança em `shared/world/` ou `server/world/`, leia o [guia do World](../../shared/world/README.md)
e confira os campos enviados com a [lista de privacidade](../world/privacidade.md). Os dados publicados devem refletir o
escritório real desta máquina.
