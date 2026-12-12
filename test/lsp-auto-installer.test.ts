import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { heldStdoutFixture } from "./helpers/held-stdout.js";

// The old implementation must never execute real package-manager commands in
// these regressions. The replacement receives a fake argv runner explicitly.
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execSync: () => {
    throw Error("Legacy shell command blocked by test");
  },
  spawnSync: () => ({ status: 1 }),
}));

import {
  installLanguageServer,
  resolveServerExecutable,
  runInstallCommand,
} from "../src/lsp-auto-installer.js";

const roots: string[] = [];
function temporary() {
  const root = mkdtempSync(join(tmpdir(), "pi-lsp-install-"));
  roots.push(root);
  return root;
}
function executable(file: string) {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, "#!/bin/sh\nexit 0\n");
  chmodSync(file, 0o755);
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("explicit LSP installation", () => {
  it("installs both TypeScript packages and discovers the global executable outside PATH", async () => {
    const root = temporary();
    const binary = join(root, "prefix", "bin", "typescript-language-server");
    const run = vi.fn<typeof runInstallCommand>(async (_command: string, args: string[]) => {
      if (args[0] === "prefix") return join(root, "prefix");
      executable(binary);
      return "";
    });
    const result = await installLanguageServer(
      "typescript",
      "typescript-language-server",
      root,
      { scope: "global", timeoutMs: 1234 },
      { run, env: { PATH: "" } },
    );
    expect(result).toBe(binary);
    expect(run).toHaveBeenCalledWith(
      "npm",
      ["install", "-g", "typescript-language-server", "typescript"],
      expect.objectContaining({ timeoutMs: expect.any(Number) }),
    );
    for (const [, , options] of run.mock.calls) expect(options.timeoutMs).toBeLessThanOrEqual(1234);
  });

  it("never falls back to project dependency changes after a failed global install", async () => {
    const root = temporary();
    writeFileSync(join(root, "package-lock.json"), "{}");
    const run = vi.fn<typeof runInstallCommand>(async () => undefined);
    expect(
      await installLanguageServer(
        "typescript",
        "typescript-language-server",
        root,
        { scope: "global", timeoutMs: 1000 },
        { run, env: { PATH: "" } },
      ),
    ).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(2); // prefix discovery, then the single admitted install
    expect(run.mock.calls.every(([, args]) => !args.includes("-D"))).toBe(true);
  });

  it("uses the full package set for explicitly opted-in project installation", async () => {
    const root = temporary();
    writeFileSync(join(root, "package.json"), "{}");
    writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
    const binary = join(root, "node_modules", ".bin", "typescript-language-server");
    const run = vi.fn<typeof runInstallCommand>(async () => {
      executable(binary);
      return "";
    });
    expect(
      await installLanguageServer(
        "typescript",
        "typescript-language-server",
        root,
        { scope: "project", timeoutMs: 1000 },
        { run, env: { PATH: "" } },
      ),
    ).toBe(binary);
    expect(run).toHaveBeenCalledWith(
      "pnpm",
      ["add", "-D", "typescript-language-server", "typescript"],
      expect.objectContaining({ cwd: root }),
    );
  });

  it("requires explicit install options and never installs absolute/custom commands", async () => {
    const run = vi.fn<typeof runInstallCommand>();
    const root = temporary();
    expect(
      await installLanguageServer("typescript", "typescript-language-server", root),
    ).toBeUndefined();
    expect(
      await installLanguageServer(
        "custom",
        "/missing/server",
        root,
        { scope: "global", timeoutMs: 1000 },
        { run },
      ),
    ).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });

  it("passes deadlines to Rust and Go installation and discovery", async () => {
    const root = temporary();
    const run = vi.fn<typeof runInstallCommand>(async () => undefined);
    for (const binary of ["rust-analyzer", "gopls"]) {
      await installLanguageServer(
        binary,
        binary,
        root,
        { scope: "global", timeoutMs: 750 },
        { run, env: { PATH: "", HOME: root } },
      );
    }
    expect(run).toHaveBeenCalledWith(
      "rustup",
      ["component", "add", "rust-analyzer"],
      expect.objectContaining({ timeoutMs: expect.any(Number) }),
    );
    expect(run).toHaveBeenCalledWith(
      "go",
      ["install", "golang.org/x/tools/gopls@latest"],
      expect.objectContaining({ timeoutMs: expect.any(Number) }),
    );
    for (const [, , options] of run.mock.calls) expect(options.timeoutMs).toBeLessThanOrEqual(750);
  });

  it("resolves absolute commands and ignores relative PATH entries", () => {
    const root = temporary();
    const binary = join(root, "server");
    executable(binary);
    expect(resolveServerExecutable(binary)).toBe(binary);
    expect(resolveServerExecutable("server", { PATH: root })).toBe(binary);
    expect(resolveServerExecutable("server", { PATH: "." })).toBeUndefined();
    chmodSync(binary, 0o644);
    expect(resolveServerExecutable(binary)).toBeUndefined();
  });

  it("bounds actual asynchronous installer processes and handles cancellation", async () => {
    const started = Date.now();
    expect(
      await runInstallCommand(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
        timeoutMs: 30,
      }),
    ).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2000);
    const controller = new AbortController();
    const pending = runInstallCommand(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
      timeoutMs: 5000,
      signal: controller.signal,
    });
    controller.abort();
    expect(await pending).toBeUndefined();
  });

  it.each(["timeout", "cancelled"] as const)(
    "settles on %s when an escaped descendant retains stdout",
    async (reason) => {
      const root = temporary();
      const fixture = heldStdoutFixture(root);
      const controller = new AbortController();
      const onDiagnostic = vi.fn();
      const pending = runInstallCommand(process.execPath, fixture.args, {
        timeoutMs: reason === "timeout" ? 1000 : 5000,
        signal: controller.signal,
        onDiagnostic,
      });
      try {
        await fixture.ready();
        if (reason === "cancelled") controller.abort();
        const settled = await Promise.race([
          pending.then(() => true),
          new Promise<false>((resolve) =>
            setTimeout(() => resolve(false), reason === "timeout" ? 1300 : 300),
          ),
        ]);
        expect(settled).toBe(true);
        expect(await pending).toBeUndefined();
        expect(onDiagnostic).toHaveBeenCalledWith({ reason, cleanup: "unverified" });
        expect(fixture.stopped()).toBe(false);
      } finally {
        await fixture.stop();
        await pending;
      }
    },
  );
});
