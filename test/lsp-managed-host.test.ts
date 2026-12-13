import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getLspClient, getLspRuntimeStatus, stopAllLspClients } from "../src/lsp-service.js";
import { resetCache } from "../src/lsp-server-resolver.js";
import { resolveManagedLspCommand } from "../src/lsp-host-tools.js";
import { resolveOfficialNodeHostTool } from "../src/official-node-host-tool.js";
const roots: string[] = [];
const ctx = { hasUI: true, ui: { notify: vi.fn(), setStatus: vi.fn() } };
const serverSource = readFileSync(
  new URL("./fixtures/managed-lsp-server.mjs", import.meta.url),
  "utf8",
);
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lsp-managed-")));
  roots.push(root);
  const project = join(root, "project"),
    home = join(root, "home"),
    host = join(root, "host"),
    bin = join(project, "bin");
  for (const directory of [join(project, ".git"), join(home, ".pi"), host, bin])
    mkdirSync(directory, { recursive: true });
  const marker = join(root, "unexpected"),
    evidence = join(root, "evidence");
  for (const command of ["node", "npm"]) {
    const path = join(bin, command);
    writeFileSync(path, `#!/bin/sh\nprintf called > '${marker}'\nexit 2\n`);
    chmodSync(path, 0o755);
  }
  vi.stubEnv("HOME", home);
  vi.stubEnv("PATH", bin);
  resetCache();
  ctx.ui.notify.mockClear();
  return {
    root,
    project,
    home,
    host,
    bin,
    marker,
    evidence,
    registryPath: join(home, ".pi/host-tools.json"),
  };
}
function config(f: ReturnType<typeof fixture>, value: object) {
  writeFileSync(join(f.home, ".pi/lsp-config.yaml"), JSON.stringify(value));
  resetCache();
}
function packageFixture(
  f: ReturnType<typeof fixture>,
  name = "typescript-language-server",
  version = "5.1.3",
  parent = f.host,
) {
  const root = join(parent, "node_modules", name);
  const bins =
    name === "pyright"
      ? { pyright: "index.js", "pyright-langserver": "langserver.index.js" }
      : { "typescript-language-server": "lib/cli.mjs" };
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name, version, type: "module", bin: bins }),
  );
  const entries: Record<string, string> = {};
  for (const [id, relative] of Object.entries(bins)) {
    const path = join(root, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, serverSource);
    entries[id] = path;
  }
  return {
    root,
    entries,
    tools: Object.fromEntries(
      Object.entries(entries).map(([id, sharedCommand]) => [
        id,
        { sharedCommand, baselineVersion: version },
      ]),
    ),
  };
}
function register(f: ReturnType<typeof fixture>, tools: object) {
  writeFileSync(f.registryPath, JSON.stringify({ schemaVersion: 1, tools }), { mode: 0o600 });
}
afterEach(async () => {
  await stopAllLspClients(ctx);
  resetCache();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
describe.skipIf(process.platform === "win32")(
  "managed canonical language servers over real stdio",
  () => {
    it("keeps absent and valid-missing owner entries on the legacy route and custom commands never read registry", () => {
      const f = fixture();
      expect(
        resolveManagedLspCommand(["typescript-language-server", "--stdio"], f.project),
      ).toBeUndefined();
      register(f, { "future-tool": { sharedCommand: "/never/run", baselineVersion: "1.2.3" } });
      expect(
        resolveManagedLspCommand(["pyright-langserver", "--stdio"], f.project),
      ).toBeUndefined();
      writeFileSync(f.registryPath, "invalid", { mode: 0o600 });
      for (const command of [
        ["custom-server", "--stdio"],
        [process.execPath, "custom.js"],
      ])
        expect(resolveManagedLspCommand(command, f.project)).toBeUndefined();
    });
    const knownEntries: { id: string; packageName: string; entry: string; version: string }[] =
      JSON.parse(
        readFileSync(new URL("./fixtures/host-node-tool-cases.json", import.meta.url), "utf8"),
      );
    it.each(knownEntries)(
      "preserves frozen known-entry contract: $id / $entry",
      ({ id, packageName, entry, version }) => {
        const f = fixture(),
          pkg = packageFixture(f, packageName, version);
        if (packageName === "typescript-language-server" && entry !== "lib/cli.mjs") {
          const path = join(pkg.root, entry);
          writeFileSync(path, serverSource);
          pkg.entries[id] = path;
          writeFileSync(
            join(pkg.root, "package.json"),
            JSON.stringify({ name: packageName, version, bin: { [id]: entry } }),
          );
          pkg.tools[id] = { sharedCommand: path, baselineVersion: version };
        }
        const selected = resolveOfficialNodeHostTool(
          id,
          { schemaVersion: 1, tools: pkg.tools },
          { cwd: f.project },
        );
        expect(selected.command).toBe(process.execPath);
        expect(selected.args).toEqual([join(pkg.root, entry)]);
        expect(selected.packageVersion).toBe(version);
      },
    );
    it("uses the verified TSLS entry and trusted Node, preserving args and unknown protocol version", async () => {
      const f = fixture(),
        pkg = packageFixture(f);
      pkg.tools["typescript-language-server"].baselineVersion = "5.1.2";
      register(f, pkg.tools);
      const args = ["--stdio", "--evidence", f.evidence, "--no-server-version"];
      config(f, {
        autoInstall: false,
        servers: { typescript: { command: ["typescript-language-server", ...args] } },
      });
      vi.stubEnv("NODE_OPTIONS", `--require=${join(f.root, "poison.cjs")}`);
      vi.stubEnv("PYTHONPATH", f.project);
      vi.stubEnv("TEST_SECRET", "never forward");
      const client = await getLspClient(join(f.project, "file.ts"), ctx);
      expect(client?.isAlive()).toBe(true);
      expect(getLspRuntimeStatus()).toEqual([
        expect.objectContaining({
          source: "shared",
          entryPath: pkg.entries["typescript-language-server"],
          packageVersion: "5.1.3",
          baselineVersion: "5.1.2",
          baselineDrift: true,
          version: undefined,
        }),
      ]);
      const observed = JSON.parse(readFileSync(f.evidence, "utf8"));
      expect(observed.args).toEqual(args);
      expect(observed.node).toBe(process.execPath);
      for (const key of ["NODE_OPTIONS", "PYTHONPATH", "TEST_SECRET"])
        expect(observed.env).not.toContain(key);
      expect(existsSync(f.marker)).toBe(false);
    });
    it("validates the Pyright pair while keeping package and reported protocol versions distinct", async () => {
      const f = fixture(),
        pkg = packageFixture(f, "pyright", "1.1.409");
      register(f, pkg.tools);
      config(f, { servers: { python: { command: ["pyright-langserver", "--stdio"] } } });
      expect((await getLspClient(join(f.project, "file.py"), ctx))?.isAlive()).toBe(true);
      expect(getLspRuntimeStatus()).toEqual([
        expect.objectContaining({
          source: "shared",
          entryPath: pkg.entries["pyright-langserver"],
          packageVersion: "1.1.409",
          version: "9.8.7",
          baselineDrift: false,
        }),
      ]);
    });
    it("fails invalid managed selections before any discovery/install fallback", async () => {
      const f = fixture();
      config(f, { autoInstall: true });
      for (const registry of [
        "invalid private metadata",
        JSON.stringify({
          schemaVersion: 1,
          tools: {
            "typescript-language-server": {
              sharedCommand: join(f.host, "missing"),
              baselineVersion: "5.1.3",
            },
          },
        }),
      ]) {
        writeFileSync(f.registryPath, registry, { mode: 0o600 });
        expect(await getLspClient(join(f.project, "file.ts"), ctx)).toBeNull();
        expect(existsSync(f.marker)).toBe(false);
      }
      expect(getLspRuntimeStatus()).toEqual([]);
    });
    it("keeps custom absolute commands and disabled servers authoritative with invalid registry", async () => {
      const f = fixture();
      writeFileSync(f.registryPath, "malformed", { mode: 0o600 });
      const entry = join(f.host, "custom.mjs");
      writeFileSync(entry, serverSource);
      config(f, { servers: { typescript: { command: [process.execPath, entry, "--stdio"] } } });
      expect((await getLspClient(join(f.project, "file.ts"), ctx))?.isAlive()).toBe(true);
      expect(getLspRuntimeStatus()[0]).toMatchObject({ source: "configured", version: "9.8.7" });
      expect(getLspRuntimeStatus()[0]).not.toHaveProperty("packageVersion");
      await stopAllLspClients(ctx);
      config(f, { autoInstall: true, servers: { typescript: { disabled: true } } });
      expect(await getLspClient(join(f.project, "file.ts"), ctx)).toBeNull();
      expect(existsSync(f.marker)).toBe(false);
    });
    it("rejects mismatched physical Pyright packages before starting either entry", async () => {
      const f = fixture(),
        a = packageFixture(f, "pyright", "1.1.409"),
        b = packageFixture(f, "pyright", "1.1.409", join(f.root, "other"));
      register(f, { ...a.tools, "pyright-langserver": b.tools["pyright-langserver"] });
      config(f, {
        autoInstall: true,
        servers: {
          python: { command: ["pyright-langserver", "--stdio", "--evidence", f.evidence] },
        },
      });
      expect(await getLspClient(join(f.project, "file.py"), ctx)).toBeNull();
      expect(existsSync(f.evidence)).toBe(false);
      expect(existsSync(f.marker)).toBe(false);
    });
    it("rejects unrelated npm-bin aliases despite valid official package targets", async () => {
      const f = fixture(),
        pkg = packageFixture(f),
        bin = join(f.host, "node_modules/.bin");
      mkdirSync(bin, { recursive: true });
      const alias = join(bin, "typescript-language-server");
      symlinkSync(pkg.entries["typescript-language-server"], alias);
      register(f, {
        "typescript-language-server": { sharedCommand: alias, baselineVersion: "5.1.3" },
      });
      config(f, { autoInstall: true });
      expect(await getLspClient(join(f.project, "file.ts"), ctx)).toBeNull();
      expect(existsSync(f.marker)).toBe(false);
    });
  },
);
