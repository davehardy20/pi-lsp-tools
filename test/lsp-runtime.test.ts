import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { heldStdoutFixture } from "./helpers/held-stdout.js";

const fixture = vi.hoisted(() => ({
  root: "",
  command: [] as string[],
  autoInstall: false,
  install: vi.fn(),
}));
vi.mock("../src/lsp-server-resolver.js", () => ({
  findServerForFile: () => ({ id: "fixture", command: fixture.command, extensions: [".ts"] }),
  findWorkspaceRoot: () => fixture.root,
  getAutoInstallEnabled: () => fixture.autoInstall,
  getInstallationScope: () => "global",
  getInstallationTimeoutMs: () => 1000,
}));
vi.mock("../src/lsp-auto-installer.js", async (original) => ({
  ...(await original<typeof import("../src/lsp-auto-installer.js")>()),
  installLanguageServer: fixture.install,
}));

import { runInstallCommand } from "../src/lsp-auto-installer.js";
import {
  getLspClient,
  getLspInstallationFailures,
  getLspRuntimeStatus,
  stopAllLspClients,
} from "../src/lsp-service.js";

const ctx = { hasUI: false, ui: { notify: vi.fn(), setStatus: vi.fn() } };
afterEach(async () => {
  await stopAllLspClients(ctx);
  fixture.autoInstall = false;
  fixture.install.mockReset();
  if (fixture.root) rmSync(fixture.root, { recursive: true, force: true });
});

it("starts a configured absolute executable over real stdio and reports the server's version", async () => {
  fixture.root = mkdtempSync(join(tmpdir(), "pi-lsp-runtime-"));
  fixture.command = [
    process.execPath,
    fileURLToPath(new URL("./fixtures/lsp-server.mjs", import.meta.url)),
    "--stdio",
  ];
  const client = await getLspClient(join(fixture.root, "file.ts"), ctx);
  expect(client?.isAlive()).toBe(true);
  expect(getLspRuntimeStatus()).toEqual([
    expect.objectContaining({
      serverId: "fixture",
      executable: process.execPath,
      source: "configured",
      version: "9.8.7",
    }),
  ]);
  await stopAllLspClients(ctx);
  expect(getLspRuntimeStatus()).toEqual([]);
});

it("bounds shutdown when a real installer's escaped descendant holds its stdout", async () => {
  fixture.root = mkdtempSync(join(tmpdir(), "pi-lsp-held-startup-"));
  const holder = heldStdoutFixture(fixture.root);
  fixture.command = [join(fixture.root, "not-installed"), "--stdio"];
  fixture.autoInstall = true;
  fixture.install.mockImplementation((_id, _name, _root, options) =>
    runInstallCommand(process.execPath, holder.args, { ...options, timeoutMs: 5000 }),
  );
  const startup = getLspClient(join(fixture.root, "file.ts"), ctx);
  try {
    await holder.ready();
    const shutdown = stopAllLspClients(ctx);
    const settled = await Promise.race([
      shutdown.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 300)),
    ]);
    expect(settled).toBe(true);
    expect(await startup).toBeNull();
    expect(getLspInstallationFailures()).toContainEqual({
      serverId: "fixture",
      workspaceRoot: fixture.root,
      reason: "cancelled",
      cleanup: "unverified",
    });
    expect(holder.stopped()).toBe(false);
  } finally {
    await holder.stop();
    await startup;
  }
});
