# @davehardy20/pi-lsp-tools

Pi package for LSP-powered code navigation: goto definition, find references, diagnostics, symbols, and rename.

## What it adds

On Pi runtimes that provide active-tool APIs, startup exposes one lightweight loader tool:

- `lsp_tool_search` — activates only the LSP operation needed for the task

The loader can activate these six tools on demand:

| Tool | Description |
| --- | --- |
| `lsp_goto_definition` | Jump to where a symbol is defined |
| `lsp_find_references` | Find all references to a symbol across the workspace |
| `lsp_diagnostics` | Get errors and warnings for a file |
| `lsp_symbols` | List all symbols (functions, classes, variables) in a file |
| `lsp_prepare_rename` | Check if a symbol can be renamed at a position |
| `lsp_rename` | Rename a symbol across the workspace (applies changes) |

For example, `lsp_tool_search({ "query": "references" })` activates only
`lsp_find_references`. A general rename request activates both
`lsp_prepare_rename` and `lsp_rename` so validation remains available before
mutation. Existing active tools from Pi and other extensions are preserved.
Deferred tools omit system-prompt snippets and guidelines, so activation does
not change the system prompt. Providers with native deferred-tool support can
also preserve the cached prompt prefix when adding schemas. Runtimes without
active-tool APIs retain eager availability of all tools as a compatibility fallback.

One command:

- `/lsp-status` — show package name, version, and loaded source path

## Supported languages

The package ships built-in support for these language servers:

| Language | Server binary | File extensions |
| --- | --- | --- |
| TypeScript/JavaScript | `typescript-language-server` | `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.mts`, `.cts` |
| Python | `pyright-langserver` | `.py`, `.pyi` |
| Rust | `rust-analyzer` | `.rs` |
| Go | `gopls` | `.go` |
| Bash | `bash-language-server` | `.sh`, `.bash`, `.zsh` |
| YAML | `yaml-language-server` | `.yaml`, `.yml` |
| JSON | `vscode-json-language-server` | `.json`, `.jsonc` |

## LSP runtime requirements

Language servers are external processes; this package does not bundle them.
Use commands available through absolute `PATH` entries, or configure an
absolute executable path in `~/.pi/lsp-config.yaml`. Relative command paths
and relative `PATH` entries are not used for discovery.

### Auto-install

Canonical bare `pyright-langserver` and `typescript-language-server` commands
can use the separate owner registry `~/.pi/host-tools.json`:

```json
{"schemaVersion":1,"tools":{"typescript-language-server":{"sharedCommand":"/opt/homebrew/bin/typescript-language-server","baselineVersion":"5.1.3"}}}
```

The registry is optional and independent of the existing Biome `toolchain.json`.
Use a regular, non-symlink POSIX file owned by your UID without group/other write
access (mode0600). Its closed schema allows at most32 typed entries/64KiB;
unknown well-typed IDs remain inert. A present file on platforms without supported
ownership verification fails explicitly; absence preserves legacy Windows behavior.
Manage Pyright as a pair: `pyright` and `pyright-langserver` entries require equal
baselines and must resolve to the same physical official package/version.

Only recognised bare server commands consult this registry, preserving all their
arguments. Disabled servers and custom/absolute commands keep authority. Missing
registry/entry keeps existing discovery/install policy; an invalid registry or
broken managed tool fails without installation or fallback. Shared tools must be
external to the workspace and outside package-manager `.bin` paths at every hop.
Known package names, exact manifest bins, bounded regular metadata and contained
physical JavaScript entries are verified before launching them with the current
Node interpreter and a restricted environment. Generic wrappers are unsupported.
Installed official host packages remain trusted executable code.

`/lsp-status` distinguishes package-manifest version/baseline evidence from the
optional version actually reported by LSP initialization. Missing protocol
versions remain "not reported". No tool or baseline is upgraded automatically.
Reload Pi after updating the installed checkout. Test coverage includes the shared
wire/entry fixtures and real inert stdio launches; existing project TypeScript
versions and the installation lifecycle remain unchanged.

Automatic installation is **disabled by default**. Installed servers keep
working without enabling it. To opt into global installations using
`npm install -g`, `rustup`, or `go install`, configure
`~/.pi/lsp-config.yaml`:

```yaml
autoInstall: true
installationScope: global
installationTimeoutMs: 60000
```

The timeout is one total budget for installation and command discovery, accepts
integers from 1 to 600000 ms, and applies to npm, Rust and Go. Shutdown cancels
pending installations. Commands remain executable-and-argument arrays.
The pinned `cross-spawn` adapter handles Windows package-manager and language
server `.cmd` shims using its maintained quoting rules; no shell command
strings are assembled by this package.
Timeout and cancellation settle even if a descendant keeps an output pipe open.
Termination is best effort: an escaped descendant may survive, so uncertain
cleanup is retained in `/lsp-status` rather than reported as complete.

Global installation failure never falls back to changing project dependencies.
To allow npm-based servers to be added to a project's development dependencies,
explicitly set `installationScope: project` as well as `autoInstall: true`.
That scope uses the project's lockfile-selected package manager, requires a
`package.json`, and does not fall back to a global install. TypeScript installs
both `typescript-language-server` and `typescript`. Project scope does not
install Rust or Go components. Existing `autoInstall: true` configurations
continue to permit global installations only.

### Manual install

```bash
# TypeScript
npm install -g typescript-language-server typescript

# Python
npm install -g pyright

# Rust
rustup component add rust-analyzer

# Go
go install golang.org/x/tools/gopls@latest

# Bash
npm install -g bash-language-server

# YAML
npm install -g yaml-language-server

# JSON
npm install -g vscode-langservers-extracted
```

### Custom server configuration

You can override server commands or add custom servers in
`~/.pi/lsp-config.yaml`:

```yaml
servers:
  typescript:
    command: ["my-custom-ts-server", "--stdio"]
    extensions: [".ts", ".tsx"]
  custom:
    command: ["my-lang-server"]
    extensions: [".xyz"]
```

## Install

From npm:

```bash
pi install npm:@davehardy20/pi-lsp-tools
```

From git:

```bash
pi install git:github.com/davehardy20/pi-lsp-tools
```

From a local checkout during development:

```bash
pi install /Users/dave/tools/pi-lsp-tools
```

For one run only:

```bash
pi -e /Users/dave/tools/pi-lsp-tools
```

## Settings

No Pi-level settings required. Language server configuration lives in
`~/.pi/lsp-config.yaml`.

## Update flow

1. Update the package repo
2. Push to GitHub
3. Run `pi update --extensions` or reinstall the package
4. Run `/reload`

`/reload` alone does not fetch newer package commits.

## Troubleshooting

Run `/lsp-status` to confirm:

- Package name and version
- Loaded source path
- Installation policy and deadline
- Each running server's selected executable, discovery source and version
  when supplied in the LSP initialize response (otherwise `not reported`)
- Recent installation timeout/cancellation/output failures and unverified cleanup

If LSP tools appear twice, Pi may be loading both the package and the old
local extension. Disable or remove the old local auto-discovered extension
before reload verification.

If a language server fails to start, check:

1. The server binary is installed and on your `PATH`
2. `~/.pi/lsp-config.yaml` has correct server entries if customized
3. The workspace root contains a recognizable project marker (e.g.
   `package.json`, `Cargo.toml`, `go.mod`)

## LSP runtime strategy

See [docs/lsp-runtime-strategy.md](docs/lsp-runtime-strategy.md) for the
explicit LSP runtime strategy covering server discovery, client lifecycle,
auto-install, document synchronization, error handling, and cross-package
coupling notes.

## Build and test

```bash
npm run typecheck
npm run build
npm test
```

Development requires Node 22.19.0 or later. The development SDK is pinned to
Pi 1.10.0 with TypeBox 1.3.27; the host continues to supply the runtime peers.
The SDK-scoped minimatch override patches its dependency without selecting a
project compiler or a language server. Weekly grouped Dependabot proposals
require review, and CI audits the complete development/runtime dependency graph.

PR checks run locked installs, typecheck, build and the full suite on Ubuntu.
A Windows job also runs typecheck/build, bounded process-shutdown contracts,
and real `.cmd` contracts for npm, pnpm, Yarn and a language-server fixture,
including literal argument handling and confirmed graceful exit.
Those Windows contracts require Windows and are skipped on other platforms;
the existing full suite is not a claim of full Windows parity.

## Package-local source layout

```text
src/
├── index.ts              # Main extension entrypoint + tool registrations
├── lsp-client.ts         # JSON-RPC LSP client (vscode-jsonrpc)
├── lsp-service.ts        # Client cache, startup, shutdown
├── lsp-server-resolver.ts # File→server mapping + config from lsp-config.yaml
├── lsp-auto-installer.ts # Auto-installs missing language servers
├── lsp-utils.ts          # File filtering and grouping helpers
└── path-utils.ts         # Path normalization utilities
```

All helpers are package-local. This package does **not** import from
`~/.pi/agent/extensions/shared/*`.
