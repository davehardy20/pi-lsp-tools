import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mocks = vi.hoisted(() => ({
  install: vi.fn(),
  resolve: vi.fn(),
  autoInstall: vi.fn(),
  clients: [] as Array<{
    root: string;
    command: string[];
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
  }>,
}));

vi.mock("node:child_process", () => ({ spawnSync: () => ({ status: 1 }) }));
vi.mock("../src/lsp-auto-installer.js", () => ({
  installLanguageServer: mocks.install,
  resolveServerExecutable: mocks.resolve,
  getInstallInstructions: () => "install the test server",
}));
vi.mock("../src/lsp-server-resolver.js", () => ({
  findServerForFile: () => ({
    id: "typescript",
    command: ["typescript-language-server", "--stdio"],
    extensions: [".ts"],
  }),
  findWorkspaceRoot: () => "/project",
  getAutoInstallEnabled: mocks.autoInstall,
  getInstallationTimeoutMs: () => 1234,
  getInstallationScope: () => "global",
}));
vi.mock("../src/lsp-client.js", () => ({
  LSPClient: class {
    start = vi.fn(async () => {});
    stop = vi.fn(async () => {});
    isAlive = () => true;
    constructor(
      readonly root: string,
      readonly command: string[],
    ) {
      mocks.clients.push(this);
    }
  },
}));

import { getLspClient, stopAllLspClients } from "../src/lsp-service.js";

const ctx = { hasUI: true, ui: { notify: vi.fn(), setStatus: vi.fn() } };
let privateHome: string;

beforeEach(() => {
  privateHome = mkdtempSync(join(tmpdir(), "lsp-service-home-"));
  vi.stubEnv("HOME", privateHome);
  vi.clearAllMocks();
  mocks.clients.length = 0;
  mocks.autoInstall.mockReturnValue(true);
  mocks.resolve.mockReturnValue(undefined);
  mocks.install.mockResolvedValue("/managed/node/bin/typescript-language-server");
});
afterEach(async () => {
  await stopAllLspClients(ctx);
  vi.unstubAllEnvs();
  rmSync(privateHome, { recursive: true, force: true });
});

describe("LSP installation startup", () => {
  it("starts the installed executable outside PATH and preserves its arguments", async () => {
    await getLspClient("/project/file.ts", ctx);
    expect(mocks.clients[0]?.command).toEqual([
      "/managed/node/bin/typescript-language-server",
      "--stdio",
    ]);
    expect(mocks.install).toHaveBeenCalledWith(
      "typescript",
      "typescript-language-server",
      "/project",
      expect.objectContaining({ timeoutMs: 1234, scope: "global" }),
    );
  });

  it("coalesces installation as well as client startup", async () => {
    const releases: Array<(value: string) => void> = [];
    mocks.install.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          releases.push(resolve);
        }),
    );
    const first = getLspClient("/project/first.ts", ctx);
    const second = getLspClient("/project/second.ts", ctx);
    await Promise.resolve();
    const calls = mocks.install.mock.calls.length;
    for (const release of releases) release("/managed/server");
    const clients = await Promise.all([first, second]);
    expect(calls).toBe(1);
    expect(clients[0]).toBe(clients[1]);
    expect(mocks.clients).toHaveLength(1);
  });

  it("does not start a missing binary when installation is disabled", async () => {
    mocks.autoInstall.mockReturnValue(false);
    expect(await getLspClient("/project/file.ts", ctx)).toBeNull();
    expect(mocks.install).not.toHaveBeenCalled();
    expect(mocks.clients).toHaveLength(0);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("install the test server"),
      "warning",
    );
  });

  it("cancels an installation during shutdown without starting a late client", async () => {
    let installed = false;
    mocks.install.mockImplementation(
      (_id, _binary, _cwd, options) =>
        new Promise<undefined>((resolve) => {
          options?.signal?.addEventListener(
            "abort",
            () => {
              installed = true;
              resolve(undefined);
            },
            { once: true },
          );
        }),
    );
    const startup = getLspClient("/project/file.ts", ctx);
    await Promise.resolve();
    await stopAllLspClients(ctx);
    expect(installed).toBe(true);
    expect(await startup).toBeNull();
    expect(mocks.clients).toHaveLength(0);
  });
});
