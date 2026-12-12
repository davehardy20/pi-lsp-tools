import type { ChildProcess, SpawnOptions } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const observed = vi.hoisted(() => ({
  children: [] as ChildProcess[],
  closed: new WeakSet<ChildProcess>(),
}));
// Observe actual owned native processes; no fake close events or signal results.
vi.mock("cross-spawn", async () => {
  const { spawn } = await import("node:child_process");
  return {
    default: (command: string, args: string[], options: SpawnOptions) => {
      const child = spawn(command, args, options);
      observed.children.push(child);
      child.once("close", () => observed.closed.add(child));
      return child;
    },
  };
});

import { LSPClient } from "../src/lsp-client.js";

const roots: string[] = [];
function lastOwnedChild(): ChildProcess {
  const child = observed.children.at(-1);
  if (!child) throw new Error("Expected an owned fixture process");
  return child;
}
function createClient(mode: string, timeoutMs: number, marker?: string) {
  const root = mkdtempSync(join(tmpdir(), "pi-lsp-shutdown-"));
  roots.push(root);
  return new LSPClient(
    root,
    [
      process.execPath,
      fileURLToPath(new URL("./fixtures/lsp-server.mjs", import.meta.url)),
      "--stdio",
      mode,
      ...(marker ? [marker] : []),
    ],
    timeoutMs,
  );
}
afterEach(async () => {
  for (const child of observed.children.splice(0)) {
    if (!observed.closed.has(child)) {
      child.kill("SIGKILL");
      await new Promise<void>((resolve) => {
        child.once("close", () => resolve());
      });
    }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("owned LSP process shutdown", () => {
  it("waits for graceful exit and actual process close before resolving", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-lsp-exit-marker-"));
    roots.push(root);
    const marker = join(root, "exited");
    const client = createClient("100", 1000, marker);
    await client.start();
    const child = lastOwnedChild();
    await client.stop();
    expect(existsSync(marker)).toBe(true);
    expect(observed.closed.has(child)).toBe(true);
  });

  it.runIf(process.platform !== "win32")(
    "escalates after TERM was sent and still awaits actual close",
    async () => {
      const client = createClient("ignore", 500);
      await client.start();
      const child = lastOwnedChild();
      const kill = vi.spyOn(child, "kill");
      await client.stop();
      expect(kill).toHaveBeenCalledWith("SIGTERM");
      expect(kill).toHaveBeenCalledWith("SIGKILL");
      expect(observed.closed.has(child)).toBe(true);
    },
  );

  it("bounds an unresponsive shutdown request and completes process cleanup", async () => {
    const client = createClient("ignore-shutdown", 500);
    await client.start();
    const child = lastOwnedChild();
    const stop = client.stop().then(
      () => "stopped",
      () => "failed",
    );
    const result = await Promise.race([
      stop,
      new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 2000)),
    ]);
    expect(result).not.toBe("hung");
    expect(observed.closed.has(child)).toBe(true);
  });
});
