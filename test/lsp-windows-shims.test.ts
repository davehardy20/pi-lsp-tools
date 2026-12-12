import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runInstallCommand } from "../src/lsp-auto-installer.js";
import { LSPClient } from "../src/lsp-client.js";

const roots: string[] = [];
function temporary() {
  const root = mkdtempSync(join(tmpdir(), "pi lsp shim contract "));
  roots.push(root);
  return root;
}
function shim(root: string, name: string, entrypoint: string) {
  const command = join(root, `${name}.cmd`);
  // Standard npm-style forwarding shim. Production escaping is delegated to
  // cross-spawn; this fixture deliberately contains no custom argument parser.
  writeFileSync(command, `@ECHO off\r\n"${process.execPath}" "${entrypoint}" %*\r\n`);
  return command;
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("passes arguments literally to a native executable on every platform", async () => {
  const args = ["space value", 'quote"value', "(parentheses)", "ampersand&value", "pipe|value"];
  const output = await runInstallCommand(
    process.execPath,
    ["-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", ...args],
    { timeoutMs: 5000 },
  );
  expect(JSON.parse(output ?? "null")).toEqual(args);
});

describe.runIf(process.platform === "win32")("real Windows package-manager/server shims", () => {
  it.each(["npm", "pnpm", "yarn"])(
    "runs the bare %s command through its .cmd shim without interpreting arguments",
    async (manager) => {
      const root = temporary();
      const entry = join(root, "argv entry.mjs");
      writeFileSync(entry, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
      shim(root, manager, entry);
      vi.stubEnv("PATH", `${root}${delimiter}${process.env.PATH ?? ""}`);
      const marker = join(root, "unexpected-shell-output");
      const args = [
        "space value",
        'quote"value',
        "(parentheses)",
        `safe & echo injected > "${marker}"`,
        "pipe|value",
        "percent%PATH%",
        "^caret",
      ];
      const output = await runInstallCommand(manager, args, { timeoutMs: 5000 });
      expect(JSON.parse(output ?? "null")).toEqual(args);
      expect(existsSync(marker)).toBe(false);
    },
  );

  it("can probe the actual installed npm prefix without a shell command string", async () => {
    const output = await runInstallCommand("npm", ["prefix", "-g"], { timeoutMs: 15000 });
    expect(typeof output).toBe("string");
    expect(output?.trim().length).toBeGreaterThan(0);
  });

  it("starts an absolute language-server .cmd shim with its stdio arguments", async () => {
    const root = temporary();
    const command = shim(
      root,
      "test-language-server",
      fileURLToPath(new URL("./fixtures/lsp-server.mjs", import.meta.url)),
    );
    const exitMarker = join(root, "server-exited");
    const client = new LSPClient(root, [command, "--stdio", "100", exitMarker]);
    try {
      await client.start();
      expect(client.isAlive()).toBe(true);
      expect(client.getServerVersion()).toBe("9.8.7");
    } finally {
      await client.stop();
    }
    expect(existsSync(exitMarker)).toBe(true);
  });
});
