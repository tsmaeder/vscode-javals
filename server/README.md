# server/

This directory ships the shaded JARs (and native libs) used in `bundled` mode:

- `java-ls.jar` — language server
- `maven-extractor.jar` — Maven → mbt.json importer (must sit next to `java-ls.jar`)
- `gradle-extractor.jar` — Gradle → mbt.json importer (must sit next to `java-ls.jar`)
- `windows-x64/` / `linux-x64/` / `macos-arm64/` — tree-sitter + tree-sitter-kotlin
  natives for the Kotlin indexer (`{os}-{arch}/` layout; the server picks the host)

The jars/natives are NOT checked in. They are produced by the sibling
`ch.castleridge:java-ls` Maven project and copied here via `npm run sync-server`
(invoked automatically by `vscode:prepublish`). See the repository root
`README.md` for details.
