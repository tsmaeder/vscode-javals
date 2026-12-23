# Change Log

All notable changes to the "vscode-javals" extension will be documented in this file.

Check [Keep a Changelog](http://keepachangelog.com/) for recommendations on how to structure this file.

## [Unreleased]
- Contributed the JavaLS MCP skill to VS Code Copilot Chat, and registered the MCP server with the VS Code MCP provider API

## [0.2.5]
- Added `javals.workspaceSymbolCap` to cap workspace symbol results (hot-reloaded)
- Added Gradle project importing with the bundled Gradle extractor
- Updated Maven project importing to use the separately maintained Maven extractor
- Added Kotlin source indexing so `.kt` files are watched and indexed for Java type resolution
- Indexed compile-time constant fields with folded values so constant references resolve correctly
- Indexed private nested types as stubs so they remain resolvable from the index
- Preserved existing `mbt.json` when an importer run finds no fragments
- Fixed source-jar lookup for self-attached dependencies
- Changed indexing order to JDK, then project sources, then dependency jars for faster navigation in source

## [0.2.4]
- Added document symbol support (outline / breadcrumbs)
- Added call hierarchy support (prepare / incoming / outgoing)
- Added Javadoc hover (signature plus Markdown-rendered Javadoc)
- Added build-system importer scripts via `initializationOptions.importers` (Maven jar is the default)
- Added Maven generated-source roots with configurable `maven.generatedSourceRules`
- Changed metadata folder to `.javals`
- Aligned `mbt.json` with the Metals V2 spec
- Added `mbt.json` reload and input delta re-indexing
- Stopped publishing diagnostics for attached sources
- Added ECJ JPMS module support

## [0.2.0] 2026-10-01
- Added support for importing maven projects

## [0.1.1]
- Added suppport for searching references in JDK and jar attached sources
- Improved "references" performance for "String" to 18 seconds in Trino source
- Cancellable progress for references, yielding results up to cancellation
- Progress for indexing
- Improved indexing performance for Trino Workspace to ~22 seconds
- Switched to a common format for the AST and unified algorightms for implementing LSP features base on that
- Bugfixes

## [0.1.0]

- Initial release