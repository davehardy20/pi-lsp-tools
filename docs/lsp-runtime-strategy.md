# LSP Runtime Strategy for @davehardy20/pi-lsp-tools

## Overview

This document captures the explicit LSP runtime strategy for the
`@davehardy20/pi-lsp-tools` package. It defines how language servers are
discovered, started, managed, and shut down, and how the package interacts
with the Pi extension runtime.

## Architecture

```text
┌─────────────┐     ┌──────────────┐     ┌──────────────────┐
│  Pi tools   │────▶│  lsp-service  │────▶│  lsp-server-     │
│  (index.ts) │     │  (cache mgr)  │     │  resolver.ts     │
└─────────────┘     └──────┬───────┘     └──────────────────┘
                           │
                    ┌──────▼───────┐
                    │  lsp-client   │
                    │  (JSON-RPC)   │
                    └──────┬───────┘
                           │
                    ┌──────▼───────┐
                    │  Language     │
                    │  server proc  │
                    └──────────────┘
```

### Module responsibilities

| Module | Responsibility |
| --- | --- |
| `index.ts` | Extension entrypoint. Registers tools, commands, and lifecycle hooks. |
| `lsp-client.ts` | Manages JSON-RPC communication with a single language server process via `vscode-jsonrpc`. |
| `lsp-service.ts` | Owns the client cache; deduplicates startup and orchestrates shutdown. |
| `lsp-server-resolver.ts` | Maps file extensions to server commands. Reads `~/.pi/lsp-config.yaml` for overrides. |
| `lsp-auto-installer.ts` | Resolves executable paths and installs known servers only within an explicit installation scope and deadline. |
| `lsp-utils.ts` | File filtering and grouping by server/workspace. Used by post-turn-linter too. |
| `path-utils.ts` | Path normalization, URI conversion, and comparison utilities. |

## Deferred tool activation

The extension registers all six operational LSP tools but initially leaves them
inactive. Only `lsp_tool_search` is exposed to the model at session start. A
search query activates the smallest matching set while preserving Pi built-ins
and tools owned by other extensions.

Examples:

- `references` activates `lsp_find_references`.
- `diagnostics` activates `lsp_diagnostics`.
- `rename` activates both `lsp_prepare_rename` and `lsp_rename`.

Deferred tools intentionally have no `promptSnippet` or `promptGuidelines`.
Adding one therefore changes only the provider tool list, not the system prompt.
On providers supporting deferred tools, Pi records the newly active names on the
loader result and supplies their schemas through the provider's deferred-tool
protocol without invalidating the cached prompt prefix. Older Pi runtimes that
lack active-tool APIs retain eager availability as a compatibility fallback.

Tool activation does not start a language server. Server startup remains lazy
and occurs only when an activated operational tool is executed.

## Server discovery and resolution

1. **File → server mapping**: `lsp-server-resolver.ts` maps file extensions
   to language server configurations using built-in defaults:
   - TypeScript/JavaScript → `typescript-language-server --stdio`
   - Python → `pyright-langserver --stdio`
   - Rust → `rust-analyzer`
   - Go → `gopls`
   - Bash → `bash-language-server start`
   - YAML → `yaml-language-server --stdio`
   - JSON → `vscode-json-language-server --stdio`

2. **Configuration overrides**: Users can override server commands, add custom
   servers, or disable servers via `~/.pi/lsp-config.yaml`:

   ```yaml
   autoInstall: true
   servers:
     typescript:
       command: ["custom-ts-server", "--stdio"]
       extensions: [".ts", ".tsx"]
     custom:
       command: ["my-lang-server"]
       extensions: [".xyz"]
   ```

3. **Workspace root discovery**: The resolver walks up from the file path
   looking for project markers (`.git`, `package.json`, `Cargo.toml`,
   `go.mod`, etc.) to determine the workspace root for the language server.

## Client lifecycle

### Startup flow

1. Tool calls `getLspClient(filePath, ctx)` in `lsp-service.ts`.
2. Service resolves the file to a server via `lsp-server-resolver.ts`.
3. Service computes the cache key: `serverId:workspaceRoot`.
4. If a cached client exists and is alive → return it immediately.
5. If a pending start exists for the same key → return the existing promise
   (prevents concurrent starts for the same server+root).
6. Service resolves an absolute configured executable or searches absolute
   `PATH` entries; executable files are required.
7. If not found and `autoInstall: true` is explicit → attempt installation
   using the configured scope and total deadline. Otherwise return null with
   manual installation instructions.
8. Service creates an `LSPClient` with the **resolved or installer-returned
   executable**, retaining the configured arguments, then calls `start()`.
   Pending ownership covers installation as well as client startup.
9. `LSPClient.start()`:
   - Spawns the language server process with `stdio: ['pipe', 'pipe', 'pipe']`.
   - Creates a JSON-RPC `MessageConnection` over stdin/stdout.
   - Sends `initialize` request with workspace root URI and capabilities.
   - Sends `initialized` notification.
   - Waits 300ms for server readiness.
10. Client is cached and returned.

### Shutdown flow

1. Pi fires `session_shutdown` event.
2. Extension calls `stopAllLspClients(ctx)`.
   Pending installation controllers are aborted before waiting for startup
   promises, and no client may start after its startup has been cancelled.
3. For each cached client:
   - Closes all open documents via `textDocument/didClose`.
   - Sends `shutdown` request.
   - Sends `exit` notification.
   - Disposes the connection after a bounded protocol attempt.
   - Allows graceful exit, then requests `SIGTERM` and `SIGKILL` if needed.
   - Waits for the owned process's actual `close` event, including stdio closure,
     before reporting successful cleanup. A sent signal is not exit evidence.
   - Uses one shutdown budget capped at 5 seconds (or the smaller client request
     timeout), including protocol, graceful exit and escalation. If closure
     cannot be confirmed, destroys owned streams and reports unverified cleanup
     rather than waiting forever or claiming the process tree terminated.
4. Client cache is cleared.
5. Shutdown errors from already-destroyed streams are suppressed to allow
   downstream handlers (e.g., orchestrator recovery) to run cleanly.

### Client caching strategy

- **Key**: `serverId:workspaceRoot` — one client per language server per project root.
- **Concurrency safety**: Pending start promises are deduplicated. Only one
  startup attempt runs at a time per key.
- **Alive check**: Cached clients are validated with `isAlive()` before reuse.
  Dead clients are transparently replaced.

## Auto-install strategy

Automatic installation is off unless `autoInstall: true` is explicitly present
in the user-owned `~/.pi/lsp-config.yaml`. No project configuration enables it.

`installationScope: global` is the default scope for an opted-in install:
Rust uses `rustup component add rust-analyzer`, Go uses
`go install golang.org/x/tools/gopls@latest`, and npm servers use
`npm install -g` with a fixed known package list. Discovery includes npm's
global prefix, Cargo's bin directory, and Go's configured GOBIN/GOPATH, so a
successful installation need not already be reachable through PATH.

`installationScope: project` is a separate explicit authorization to change
project development dependencies. It requires `package.json` and uses pnpm,
Yarn, Bun, or npm according to the project's lockfile (npm when absent).
TypeScript always installs both `typescript-language-server` and `typescript`.
This scope only supports npm-based servers. Neither scope falls back to the
other on failure; absolute/custom server commands are never auto-installed.

Every installation and discovery subprocess shares one total
`installationTimeoutMs` deadline (1–600000 ms, default 60000). Commands use
executable-and-argument arrays with `shell: false`, capped captured output, and asynchronous
timeout/cancellation. On POSIX termination of the owned process group is
requested on timeout or abort; Windows uses direct-child termination. The
operation settles independently of the child `close` event and destroys its
owned output stream, because an escaped descendant may retain that pipe.
Escaped descendants are not signalled through unverified child-reported PIDs.
Cleanup remains unverified, and bounded recent failure evidence is retained for
`/lsp-status`, including cancellation during shutdown. Failure returns no client and
manual installation instructions. There is no automatic `npx` download path.

Both installation and language-server startup use exact-pinned `cross-spawn`
for Windows command shims. Native executables still receive argument arrays;
when Windows requires `cmd.exe` for a `.cmd` shim, the dependency handles
command resolution and quoting rather than this package assembling a shell
command or implementing its own escaping. Fixed install package names remain
unchanged.

## Document synchronization

The `LSPClient` manages document synchronization:

- **Open**: `textDocument/didOpen` with language ID inferred from file extension.
- **Change**: `textDocument/didChange` with full content (incremental sync is
  not used for simplicity).
- **Close**: `textDocument/didClose` during shutdown.
- **Version tracking**: Each document gets an incrementing version number.

Before each LSP request (definition, references, etc.), the client:

1. Reads the current file content.
2. Syncs the document to the language server.
3. Waits 300ms for diagnostics to settle.
4. Sends the actual request.

## Runtime dependencies

### npm dependencies (bundled with the package)

| Package | Purpose |
| --- | --- |
| `vscode-jsonrpc` | JSON-RPC protocol over stdio for LSP communication |
| `yaml` | Parsing `~/.pi/lsp-config.yaml` |
| `cross-spawn` | Cross-platform executable/shim spawning with maintained Windows argument handling |

### Peer dependencies (provided by Pi runtime)

| Package | Purpose |
| --- | --- |
| `@earendil-works/pi-coding-agent` | Extension API types (`ExtensionAPI`, `ExtensionContext`) |
| `typebox` | Tool parameter schema definitions |

### External runtime dependencies (not bundled, must be on PATH)

Language server binaries are external processes. The package does not bundle
them. Each must be installed separately and available on the system `PATH`.

## Configuration model

### `~/.pi/lsp-config.yaml`

```yaml
# Explicit permission for automatic installs (default: false)
autoInstall: false

# Where an explicitly enabled install may write (default: global)
# project is a separate opt-in to changing project development dependencies
installationScope: global

# Total install/discovery budget in ms (integer 1–600000, default: 60000)
installationTimeoutMs: 60000

# Server overrides and custom servers
servers:
  typescript:
    command: ["typescript-language-server", "--stdio"]
    extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"]
    disabled: false
  custom-language:
    command: ["my-lang-server", "--stdio"]
    extensions: [".xyz"]
```

### Config caching

The server resolver caches the parsed config and merged server list in memory.
The cache is reset when `resetCache()` is called (used in tests). Config is
read once per process lifetime unless explicitly reset.

## Error handling

| Scenario | Behavior |
| --- | --- |
| No server for file extension | Tool returns "No LSP server available" error |
| Server binary not found | No installation by default; explicit opt-in uses only the configured scope, otherwise manual instructions |
| Server fails to start | Error notification to user; tool returns null |
| Request timeout (15s default) | `LSPRequestTimeout` error thrown |
| Server crashes mid-session | Client marked as not alive; next request creates a new client |
| Shutdown stream errors | Suppressed (EPIPE, ERR_STREAM_DESTROYED, "Connection is closed") |

## Package boundary

### What is packaged

All LSP runtime code is package-local within `@davehardy20/pi-lsp-tools`:

```text
src/
├── index.ts              # Extension entrypoint + tool registrations
├── lsp-client.ts         # JSON-RPC LSP client
├── lsp-service.ts        # Client cache, startup, shutdown
├── lsp-server-resolver.ts # File→server mapping + config
├── lsp-auto-installer.ts # Auto-installs missing language servers
├── lsp-utils.ts          # File filtering and grouping helpers
└── path-utils.ts         # Path normalization utilities
```

### What is NOT packaged

- **Language server binaries**: External processes managed outside Pi.
- **LSP config file**: Lives at `~/.pi/lsp-config.yaml`, owned by the user.
- **Pi runtime**: Provided by peer dependencies.

### No imports from `~/.pi/agent/extensions/shared/*`

The package is fully self-contained. No runtime imports reach back into
the Pi local extension shared helpers directory.

## Cross-package coupling note

The `post-turn-linter` extension (part of the future `pi-quality-gates`
bundle) also uses LSP diagnostics via `lsp-service.ts` and `lsp-utils.ts`.
When `pi-quality-gates` is packaged:

1. It will receive its own package-local copies of `lsp-service.ts`,
   `lsp-utils.ts`, and `path-utils.ts`.
2. Each package will manage its own independent client cache.
3. Both packages listening to `session_shutdown` ensures cleanup during reload.
4. Having two LSP client caches is acceptable because:
   - Each cache is keyed by `serverId:root`, so duplicate keys are unlikely
     unless both packages process the same file.
   - If both packages serve the same file type, the worst case is two server
     processes for the same root, which is functionally correct.
5. If shared LSP state becomes a real problem (e.g., excessive memory from
     duplicate servers), a future `@davehardy20/pi-lsp-core` shared package
     could be extracted. This decision should be deferred until the coupling
     is measured in practice.

## Headless safety

The package does **not** depend on `@earendil-works/pi-tui`. All
notifications and status updates check `ctx.hasUI` before interacting
with the UI layer. This makes the package safe for headless Pi usage.

## Security considerations

1. **Workspace edit application**: The `lsp_rename` tool applies workspace
   edits directly to the filesystem (create, rename, delete files). This is
   by design — the rename tool is explicitly marked as "APPLIES changes."
2. **Auto-install**: Executes system commands (`npm install -g`, `rustup`,
   `go install`) when auto-install is enabled. This can be disabled via
   config.
3. **Process spawning**: Language servers are spawned with `shell: false`
   and communicate over stdio pipes only.

## Status/debug

Run `/lsp-status` in Pi to see:

- Package name/version and loaded source path
- Installation permission, scope and deadline
- Running server executable and resolved filesystem target, discovery source,
  workspace root and server-reported version when present
- Up to 32 recent installation failures with timeout/cancellation/output/spawn
  reason and explicit unverified descendant cleanup

Version evidence comes from the server's `initialize` response. An absent
version stays unknown; the Node interpreter version is not substituted for a
wrapped language server's version. The status command does not start servers
or probe generic `--version` commands.

This helps diagnose stale package copies or duplicate registrations.
