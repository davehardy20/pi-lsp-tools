/** Explicit, bounded installation of built-in language server packages. */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";

export type InstallationScope = "global" | "project";
export interface InstallDiagnostic {
  reason: "timeout" | "cancelled" | "output-limit" | "spawn-error";
  cleanup: "unverified";
}
export interface InstallOptions {
  scope: InstallationScope;
  timeoutMs: number;
  signal?: AbortSignal;
  onDiagnostic?: (diagnostic: InstallDiagnostic) => void;
}
interface CommandOptions {
  cwd?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  onDiagnostic?: (diagnostic: InstallDiagnostic) => void;
}
type CommandRunner = (
  command: string,
  args: string[],
  options: CommandOptions,
) => Promise<string | undefined>;
interface InstallerDependencies {
  run?: CommandRunner;
  env?: NodeJS.ProcessEnv;
}
const NPM_PACKAGES: Record<string, string[]> = {
  "typescript-language-server": ["typescript-language-server", "typescript"],
  "pyright-langserver": ["pyright"],
  "bash-language-server": ["bash-language-server"],
  "yaml-language-server": ["yaml-language-server"],
  "vscode-json-language-server": ["vscode-langservers-extracted"],
};

function executable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Absolute commands or absolute PATH entries only; never implicit cwd lookup. */
export function resolveServerExecutable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!command || command.includes("\0")) return undefined;
  if (path.isAbsolute(command))
    return executable(command) ? command : undefined;
  if (command.includes("/") || command.includes("\\")) return undefined;
  for (const directory of (env.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(directory)) continue;
    const suffixes = process.platform === "win32" ? ["", ".exe", ".cmd"] : [""];
    for (const suffix of suffixes) {
      const candidate = path.join(directory, `${command}${suffix}`);
      if (executable(candidate)) return candidate;
    }
  }
  return undefined;
}

/** No shell, bounded output, timeout/cancellation for the owned process group. */
export const runInstallCommand: CommandRunner = (command, args, options) => {
  if (options.signal?.aborted || options.timeoutMs <= 0)
    return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let stdout = "";
    let finished = false;
    const child = spawn(command, args, {
      cwd: options.cwd,
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const finish = (
      output: string | undefined,
      diagnostic?: InstallDiagnostic,
    ) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", cancel);
      // A descendant may have escaped the process group and retained this pipe.
      // Its close event is not a prerequisite for settling the owned operation.
      child.stdout?.destroy();
      child.unref();
      try {
        if (diagnostic) options.onDiagnostic?.(diagnostic);
      } catch {
        /* diagnostics must not block settlement */
      }
      resolve(output);
    };
    const fail = (reason: InstallDiagnostic["reason"]) => {
      if (finished) return;
      try {
        if (process.platform !== "win32" && child.pid)
          process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        /* already exited */
      }
      finish(undefined, { reason, cleanup: "unverified" });
    };
    const cancel = () => fail("cancelled");
    const timer = setTimeout(() => fail("timeout"), options.timeoutMs);
    options.signal?.addEventListener("abort", cancel, { once: true });
    if (options.signal?.aborted) cancel();
    child.stdout?.on("data", (chunk: Buffer) => {
      if (finished) return;
      stdout += chunk.toString("utf8");
      if (Buffer.byteLength(stdout) > 64 * 1024) fail("output-limit");
    });
    child.once("error", () => fail("spawn-error"));
    child.once("close", (code) => finish(code === 0 ? stdout : undefined));
  });
};

function localInstall(cwd: string, packages: string[]): [string, string[]] {
  if (fs.existsSync(path.join(cwd, "pnpm-lock.yaml")))
    return ["pnpm", ["add", "-D", ...packages]];
  if (fs.existsSync(path.join(cwd, "yarn.lock")))
    return ["yarn", ["add", "-D", ...packages]];
  if (
    fs.existsSync(path.join(cwd, "bun.lock")) ||
    fs.existsSync(path.join(cwd, "bun.lockb"))
  )
    return ["bun", ["add", "-d", ...packages]];
  return ["npm", ["install", "-D", ...packages]];
}
function binaryIn(directory: string, name: string): string | undefined {
  const suffixes = process.platform === "win32" ? ["", ".exe", ".cmd"] : [""];
  return suffixes
    .map((suffix) => path.join(directory, `${name}${suffix}`))
    .find(executable);
}

/** No installation without an explicit scope and finite bounded deadline. */
export async function installLanguageServer(
  _serverId: string,
  binaryName: string,
  cwd: string,
  options?: InstallOptions,
  dependencies: InstallerDependencies = {},
): Promise<string | undefined> {
  if (
    !options ||
    !["global", "project"].includes(options.scope) ||
    !Number.isInteger(options.timeoutMs) ||
    options.timeoutMs < 1 ||
    options.timeoutMs > 600_000
  )
    return undefined;
  const env = dependencies.env ?? process.env;
  const existing = resolveServerExecutable(binaryName, env);
  if (existing) return existing;
  if (
    !Object.hasOwn(NPM_PACKAGES, binaryName) &&
    binaryName !== "rust-analyzer" &&
    binaryName !== "gopls"
  )
    return undefined;
  const deadline = Date.now() + options.timeoutMs;
  const run = async (command: string, args: string[]) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0 || options.signal?.aborted) return undefined;
    return (dependencies.run ?? runInstallCommand)(command, args, {
      cwd,
      timeoutMs: remaining,
      signal: options.signal,
      onDiagnostic: options.onDiagnostic,
    });
  };
  const active = () => !options.signal?.aborted && Date.now() < deadline;
  const installedOnPath = () =>
    active() ? resolveServerExecutable(binaryName, env) : undefined;

  if (options.scope === "project") {
    const packages = NPM_PACKAGES[binaryName];
    if (!packages || !fs.existsSync(path.join(cwd, "package.json")))
      return undefined;
    const binDir = path.join(cwd, "node_modules", ".bin");
    const existingLocal = binaryIn(binDir, binaryName);
    if (existingLocal) return existingLocal;
    const [manager, args] = localInstall(cwd, packages);
    if ((await run(manager, args)) === undefined || !active()) return undefined;
    return binaryIn(binDir, binaryName);
  }
  if (binaryName === "rust-analyzer") {
    if (
      (await run("rustup", ["component", "add", "rust-analyzer"])) ===
        undefined ||
      !active()
    )
      return undefined;
    return (
      installedOnPath() ??
      binaryIn(
        path.join(
          env.CARGO_HOME ?? path.join(env.HOME ?? homedir(), ".cargo"),
          "bin",
        ),
        binaryName,
      )
    );
  }
  if (binaryName === "gopls") {
    if (
      (await run("go", ["install", "golang.org/x/tools/gopls@latest"])) ===
        undefined ||
      !active()
    )
      return undefined;
    const onPath = installedOnPath();
    if (onPath) return onPath;
    const goBin = (await run("go", ["env", "GOBIN"]))?.trim();
    if (goBin && path.isAbsolute(goBin) && active())
      return binaryIn(goBin, binaryName);
    const goPath = (await run("go", ["env", "GOPATH"]))
      ?.trim()
      .split(path.delimiter)[0];
    return goPath && path.isAbsolute(goPath) && active()
      ? binaryIn(path.join(goPath, "bin"), binaryName)
      : undefined;
  }
  const prefix = (await run("npm", ["prefix", "-g"]))?.trim();
  const globalBin =
    prefix && path.isAbsolute(prefix)
      ? process.platform === "win32"
        ? prefix
        : path.join(prefix, "bin")
      : undefined;
  if (globalBin && active()) {
    const existingGlobal = binaryIn(globalBin, binaryName);
    if (existingGlobal) return existingGlobal;
  }
  if (
    (await run("npm", ["install", "-g", ...NPM_PACKAGES[binaryName]])) ===
      undefined ||
    !active()
  )
    return undefined;
  const onPath = installedOnPath();
  if (onPath) return onPath;
  const finalPrefix = globalBin
    ? undefined
    : (await run("npm", ["prefix", "-g"]))?.trim();
  const finalBin =
    globalBin ??
    (finalPrefix && path.isAbsolute(finalPrefix)
      ? process.platform === "win32"
        ? finalPrefix
        : path.join(finalPrefix, "bin")
      : undefined);
  return finalBin && active() ? binaryIn(finalBin, binaryName) : undefined;
}

export function getInstallInstructions(binaryName: string): string {
  if (Object.hasOwn(NPM_PACKAGES, binaryName))
    return `npm install -g ${NPM_PACKAGES[binaryName].join(" ")}`;
  if (binaryName === "rust-analyzer")
    return "rustup component add rust-analyzer";
  if (binaryName === "gopls")
    return "go install golang.org/x/tools/gopls@latest";
  return `Install '${binaryName}' and ensure it's in your PATH`;
}
