---
name: habblaud-release
description: Preparar e publicar uma versão (release) do Habblaud seguindo SemVer, atualizando versões em TS, plugins e Rust/Tauri, e anexando o AppImage (Linux) e o instalador Windows junto à release padrão do repositório.
---

Prepare e publique a release a partir da branch `main` limpa e sincronizada com o remoto (`git fetch --tags origin`). Antes de alterar qualquer arquivo, identifique o repositório de destino (`git remote -v` e `gh repo set-default` / `--repo`), a última tag publicada (`git tag --sort=-v:refname`) e tudo o que entrou em `## [Não lançado]` no `CHANGELOG.md` e nos commits desde a última tag (`git log <ultima-tag>..HEAD`).

## 1. Definir a versão (SemVer)

Siga o [versionamento semântico](https://semver.org/lang/pt-BR/) (`X.Y.Z`):

- **patch** (`X.Y.Z+1`): apenas correções compatíveis.
- **minor** (`X.Y+1.0`): novos recursos compatíveis.
- **major** (`X+1.0.0`): mudanças incompatíveis.

Se o pedido não informar a versão exata e houver dúvida entre `patch`, `minor` ou `major`, confirme com o usuário antes de atualizar os arquivos.

## 2. Atualizar a versão em TypeScript, plugins e Rust/Tauri

Mantenha a mesma versão `X.Y.Z` em todos os manifestos e lockfiles do projeto:

- **Node / TypeScript:** atualize `package.json` e `package-lock.json` com `npm version <X.Y.Z> --no-git-tag-version`.
- **Plugins e marketplace do Claude Code:** atualize o campo `"version"` em `.claude-plugin/marketplace.json`, `mod/habblaud/.claude-plugin/plugin.json`, `mod/habblaud-permissoes/.claude-plugin/plugin.json` e `mod/habblaud-mensagens/.claude-plugin/plugin.json`.
- **Desktop Rust / Tauri:** nada a fazer. O `src-tauri/tauri.conf.json` lê a versão do `package.json` (`"version": "../package.json"`) e o `src-tauri/Cargo.toml` fica em `0.0.0` de propósito; o teste `scripts/desktop-version.test.ts` impede que voltem a ter um número escrito à mão.

Confira com `git grep "<versao-anterior>"` se ficou algum manifesto de versão para trás (ignore referências históricas no `CHANGELOG.md` e em testes).

## 3. Atualizar o `CHANGELOG.md`

Siga o [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/):

- Mova as entradas de `## [Não lançado]` para uma nova seção `## [X.Y.Z] - AAAA-MM-DD`, mantendo `## [Não lançado]` vazia no topo.
- Atualize os links de comparação no final do `CHANGELOG.md` (`[Não lançado]` apontando para `vX.Y.Z...HEAD` e `[X.Y.Z]` apontando para `v<anterior>...vX.Y.Z` no repositório de destino).

Nas entradas de contribuições vindas do upstream, mantenha o crédito aos autores originais. Depois da release, os itens incorporados podem ser conferidos na próxima auditoria (`docs/upstream/catalog.json`).

## 4. Verificar antes de publicar

Com Node.js 22.12 ou superior, rode as verificações completas:

- `npm run i18n:check`
- `npm run typecheck`
- `npm test`
- `npm run build`
- `npm run desktop:check` e `npm run desktop:test`
- Se o `claude` CLI estiver disponível, valide os plugins em `mod/habblaud`, `mod/habblaud-permissoes` e `mod/habblaud-mensagens` com `claude plugin validate <caminho>`.

Faça o commit do bump de versão e do `CHANGELOG.md` na `main` (por exemplo: `Versão X.Y.Z: <resumo curto>`), envie para `origin/main` e confira as notas geradas com `npm run release -- --dry-run`.

## 5. Publicar a release (`npm` + Tauri Linux AppImage e Windows)

Toda release do Habblaud deve entregar **três frentes juntas** na mesma GitHub Release `vX.Y.Z`:

1. **Release padrão do repositório (`npm install` / `npm run update`):**
   - Rode `npm run release` (`scripts/release.ts`). Ele valida `package.json`, `CHANGELOG.md`, `main === origin/main`, cria a tag anotada `vX.Y.Z`, faz push da tag para `origin` e cria a GitHub Release com as notas do `CHANGELOG.md` e os arquivos de código-fonte automáticos da tag (usados por quem instala via `git clone` + `npm install` ou atualiza via `npm run update`).
2. **Aplicativo desktop Linux (AppImage):**
   - Gere o AppImage com `npx tauri build --bundles appimage` (saída em `src-tauri/target/release/bundle/appimage/*.AppImage`).
   - Envie o `.AppImage` para a release com `gh release upload vX.Y.Z <caminho-do-AppImage> --clobber`.
3. **Aplicativo desktop Windows (Tauri):**
   - Gere o instalador Windows via Tauri v2 (`npx tauri build --bundles nsis` para `.exe` e, se desejado, `msi` com `--bundles nsis,msi`; saída em `src-tauri/target/release/bundle/nsis/*-setup.exe` e `msi/*.msi`). Como `src-tauri/tauri.conf.json` define `targets` de Linux por padrão, informe `--bundles nsis` (ou `--bundles nsis,msi`) explicitamente no build do Windows.
   - Se o build do Windows rodar via GitHub Actions (`windows-latest`) ou em uma máquina Windows dedicada, aguarde o artefato e anexe-o à mesma release `vX.Y.Z` com `gh release upload vX.Y.Z <instalador-windows> --clobber`.
   - Se o ambiente atual for Linux e não houver workflow de build Windows nem máquina Windows disponível, construa e envie o AppImage, informe claramente ao usuário que o artefato Windows ficou pendente e indique como gerá-lo (por exemplo, via workflow em `windows-latest` ou build local no Windows) antes de considerar a release concluída.

## 6. Conferência final

Verifique a release publicada com `gh release view vX.Y.Z` confirmando:

- tag `vX.Y.Z` apontando para o commit de versão na `main`;
- notas correspondentes ao `CHANGELOG.md`;
- arquivos de código-fonte da tag (fluxo `npm install` / `npm run update`);
- binário Linux `.AppImage` anexado;
- instalador Windows Tauri (`.exe` / `.msi`) anexado.

Entregue o link da release, a lista de arquivos de versão atualizados, os artefatos publicados e qualquer pendência.
