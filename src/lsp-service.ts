/**
 * Shared LSP service for Pi
 *
 * Owns the LSP client cache and provides helpers used by both
 * lsp-tools and post-turn-linter.
 *
 * Package-local copy for pi-lsp-tools.
 * Original: ~/.pi/agent/extensions/shared/lsp-service.ts
 */

import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { resolveManagedLspCommand } from "./lsp-host-tools.js";
import {
  getInstallInstructions,
  type InstallDiagnostic,
  installLanguageServer,
  resolveServerExecutable,
} from "./lsp-auto-installer.js";
import { LSPClient, type LSPDiagnostic } from "./lsp-client.js";
import {
  findServerForFile,
  findWorkspaceRoot,
  getAutoInstallEnabled,
  getInstallationScope,
  getInstallationTimeoutMs,
} from "./lsp-server-resolver.js";

// ── Client cache ───────────────────────────────────────────────────────

const clients = new Map<string, LSPClient>(); // key: "serverId:root"
const pendingStarts = new Map<string, Promise<LSPClient | null>>();
const startupControllers = new Map<string, AbortController>();
export interface LspRuntimeStatus {
  serverId: string;
  workspaceRoot: string;
  executable: string;
  realPath: string;
  source:
    | "configured"
    | "path"
    | "installed-global"
    | "installed-project"
    | "shared";
  entryPath?: string;
  requestedCommand?: string;
  interpreter?: string;
  packageName?: string;
  packageVersion?: string;
  packageVersionEvidence?: "package-manifest";
  baselineVersion?: string;
  baselineDrift?: boolean;
  /** Optional actual initialize.serverInfo.version; never the package or Node version. */
  version?: string;
}
const runtimeStatuses = new Map<string, LspRuntimeStatus>();
export interface LspInstallationFailure extends InstallDiagnostic {
  serverId: string;
  workspaceRoot: string;
}
const installationFailures = new Map<string, LspInstallationFailure>();
let stoppingAllPromise: Promise<void> | null = null;
let shuttingDown = false;

/** Minimal context subset required by the LSP service. */
export interface LspServiceContext {
  ui: {
    notify: (message: string, type?: "info" | "warning" | "error") => void;
    setStatus: (key: string, text: string | undefined) => void;
  };
  hasUI: boolean;
}

export function getAliveLspClientKeys(): string[] {
  return Array.from(clients.entries())
    .filter(([, c]) => c.isAlive())
    .map(([k]) => k);
}

export function getLspRuntimeStatus(): LspRuntimeStatus[] {
  return getAliveLspClientKeys().flatMap((key) => {
    const status = runtimeStatuses.get(key);
    return status ? [{ ...status }] : [];
  });
}

/** Retain bounded failure evidence even after shutdown cancels an installation. */
export function getLspInstallationFailures(): LspInstallationFailure[] {
  return [...installationFailures.values()].map((failure) => ({ ...failure }));
}

export function updateLspStatus(ctx: LspServiceContext): void {
  if (!ctx.hasUI) return;
  const alive = getAliveLspClientKeys();
  if (alive.length === 0) {
    ctx.ui.setStatus("lsp", undefined);
    return;
  }
  const names = alive.map((k) => k.split(":")[0]);
  const unique = [...new Set(names)];
  ctx.ui.setStatus("lsp", `🌐 LSP: ${unique.join(", ")}`);
}

export async function getLspClient(
  filePath: string,
  ctx: LspServiceContext,
): Promise<LSPClient | null> {
  if (shuttingDown || stoppingAllPromise) return null;

  const server = findServerForFile(filePath);
  if (!server) return null;

  const root = findWorkspaceRoot(filePath);
  const key = `${server.id}:${root}`;

  const existingClient = clients.get(key);
  if (existingClient?.isAlive()) return existingClient;

  const pendingStart = pendingStarts.get(key);
  if (pendingStart) return pendingStart;

  const controller = new AbortController();
  startupControllers.set(key, controller);
  installationFailures.delete(key);
  // Register before any asynchronous installation/start work can yield.
  const startupPromise = Promise.resolve().then(async () => {
    let client: LSPClient | undefined;
    try {
      if (controller.signal.aborted) return null;
      const binaryName = server.command[0];
      const managed = resolveManagedLspCommand(server.command, root);
      let executable = managed?.command ?? resolveServerExecutable(binaryName);
      let source: LspRuntimeStatus["source"] = managed
        ? "shared"
        : isAbsolute(binaryName)
          ? "configured"
          : "path";
      if (!executable) {
        if (!getAutoInstallEnabled()) {
          safeNotify(
            ctx,
            `LSP: ${server.id} is unavailable; automatic installation is disabled.\nInstall manually:\n  ${getInstallInstructions(binaryName)}`,
            "warning",
          );
          return null;
        }
        const scope = getInstallationScope();
        safeNotify(
          ctx,
          `🔧 LSP: ${server.id} not found. Attempting ${scope} installation...`,
          "info",
        );
        executable = await installLanguageServer(server.id, binaryName, root, {
          scope,
          timeoutMs: getInstallationTimeoutMs(),
          signal: controller.signal,
          onDiagnostic: (diagnostic) => {
            installationFailures.set(key, {
              ...diagnostic,
              serverId: server.id,
              workspaceRoot: root,
            });
            if (installationFailures.size > 32) {
              const oldest = installationFailures.keys().next().value;
              if (oldest) installationFailures.delete(oldest);
            }
            safeNotify(
              ctx,
              `LSP: ${server.id} installation ${diagnostic.reason}; descendant cleanup is unverified.`,
              "warning",
            );
          },
        });
        if (controller.signal.aborted || shuttingDown || stoppingAllPromise)
          return null;
        if (!executable) {
          safeNotify(
            ctx,
            `❌ LSP: Failed to install ${server.id}.\nInstall manually:\n  ${getInstallInstructions(binaryName)}`,
            "error",
          );
          return null;
        }
        source = scope === "global" ? "installed-global" : "installed-project";
      }
      if (controller.signal.aborted || shuttingDown || stoppingAllPromise)
        return null;
      client = new LSPClient(
        root,
        managed
          ? [managed.command, ...managed.args]
          : [executable, ...server.command.slice(1)],
        undefined,
        managed?.env,
      );
      await client.start();
      if (controller.signal.aborted || shuttingDown || stoppingAllPromise) {
        await stopClientForShutdown(client);
        return null;
      }
      clients.set(key, client);
      let realPath = executable;
      try {
        realPath = realpathSync(executable);
      } catch {
        /* diagnostic only */
      }
      runtimeStatuses.set(key, {
        serverId: server.id,
        workspaceRoot: root,
        executable,
        realPath,
        source,
        version: client.getServerVersion?.(),
        ...(managed
          ? {
              entryPath: managed.entryPath,
              requestedCommand: managed.requestedCommand,
              interpreter: managed.interpreter,
              packageName: managed.packageName,
              packageVersion: managed.packageVersion,
              packageVersionEvidence: managed.versionEvidence,
              baselineVersion: managed.baselineVersion,
              baselineDrift: managed.baselineDrift,
            }
          : {}),
      });
      updateLspStatus(ctx);
      return client;
    } catch (err) {
      if (client) await stopClientForShutdown(client);
      if (!(shuttingDown || stoppingAllPromise)) {
        safeNotify(
          ctx,
          `❌ LSP: Failed to start ${server.id}: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
      }
      return null;
    } finally {
      pendingStarts.delete(key);
      startupControllers.delete(key);
    }
  });

  pendingStarts.set(key, startupPromise);
  return startupPromise;
}

export async function getCachedDiagnostics(
  filePath: string,
  ctx: LspServiceContext,
): Promise<LSPDiagnostic[]> {
  const client = await getLspClient(filePath, ctx);
  if (!client) return [];
  return client.getCachedDiagnostics(filePath);
}

export async function stopAllLspClients(ctx: LspServiceContext): Promise<void> {
  if (stoppingAllPromise) return stoppingAllPromise;

  shuttingDown = true;
  for (const controller of startupControllers.values()) controller.abort();
  stoppingAllPromise = (async () => {
    await Promise.allSettled(
      Array.from(clients.values(), (client) => stopClientForShutdown(client)),
    );
    await Promise.allSettled(Array.from(pendingStarts.values()));
    clients.clear();
    runtimeStatuses.clear();
    updateLspStatus(ctx);
  })().finally(() => {
    clients.clear();
    stoppingAllPromise = null;
    shuttingDown = false;
  });

  return stoppingAllPromise;
}

async function stopClientForShutdown(client: LSPClient): Promise<void> {
  try {
    await client.stop();
  } catch (error) {
    // Only ignore stream/connection races during shutdown;
    // unexpected errors should still be logged.
    if (isIgnorableShutdownStopError(error)) {
      return;
    }
    console.error("[LSP] unexpected error stopping client:", error);
  }
}

function isIgnorableShutdownStopError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as Error & { code?: string }).code;
  return (
    code === "ERR_STREAM_DESTROYED" ||
    code === "EPIPE" ||
    error.message.includes("Connection is closed") ||
    error.message.includes("write after a stream was destroyed") ||
    error.message.includes("write EPIPE") ||
    error.message.includes("broken pipe")
  );
}

function safeNotify(
  ctx: LspServiceContext,
  message: string,
  level: "info" | "warning" | "error",
): void {
  if (ctx.hasUI) {
    ctx.ui.notify(message, level);
  }
}
