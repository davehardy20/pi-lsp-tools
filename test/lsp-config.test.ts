import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ home: "" }));
vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  homedir: () => state.home,
}));

import {
  getAutoInstallEnabled,
  getInstallationScope,
  getInstallationTimeoutMs,
  resetCache,
} from "../src/lsp-server-resolver.js";

beforeEach(() => {
  state.home = mkdtempSync(join(tmpdir(), "pi-lsp-config-"));
  resetCache();
});
afterEach(() => {
  rmSync(state.home, { recursive: true, force: true });
  resetCache();
});
function config(contents: string) {
  mkdirSync(join(state.home, ".pi"));
  writeFileSync(join(state.home, ".pi", "lsp-config.yaml"), contents);
}

describe("installation configuration", () => {
  it("requires explicit auto-install opt-in and defaults to global-only", () => {
    expect(getAutoInstallEnabled()).toBe(false);
    expect(getInstallationScope()).toBe("global");
    expect(getInstallationTimeoutMs()).toBe(60000);
  });
  it("preserves an explicit global install opt-in", () => {
    config("autoInstall: true\ninstallationTimeoutMs: 3210\n");
    expect(getAutoInstallEnabled()).toBe(true);
    expect(getInstallationScope()).toBe("global");
    expect(getInstallationTimeoutMs()).toBe(3210);
  });
  it("requires a separate explicit project-install scope", () => {
    config("autoInstall: true\ninstallationScope: project\n");
    expect(getInstallationScope()).toBe("project");
  });
  it.each(["0", "600001", "1.5", "'5000'"])(
    "rejects an invalid installation deadline: %s",
    (timeout) => {
      config(`autoInstall: true\ninstallationTimeoutMs: ${timeout}\n`);
      expect(() => getInstallationTimeoutMs()).toThrow("installationTimeoutMs");
    },
  );
  it("does not treat a string as installation permission", () => {
    config("autoInstall: 'true'\n");
    expect(getAutoInstallEnabled()).toBe(false);
  });
  it("rejects an unknown installation scope", () => {
    config("autoInstall: true\ninstallationScope: anywhere\n");
    expect(() => getInstallationScope()).toThrow("installationScope");
  });
});
