import { readHostToolsRegistry } from "./host-tools-registry.js";
import { resolveOfficialNodeHostTool } from "./official-node-host-tool.js";

/** Owner selection only for canonical bare names; explicit custom commands stay legacy. */
export function resolveManagedLspCommand(
  command: string[],
  workspaceRoot: string,
) {
  const id = command[0];
  if (id !== "pyright-langserver" && id !== "typescript-language-server")
    return undefined;
  const registry = readHostToolsRegistry();
  if (!registry?.tools[id]) return undefined;
  const selected = resolveOfficialNodeHostTool(id, registry, {
    cwd: workspaceRoot,
    excludedRoots: [workspaceRoot],
  });
  return { ...selected, args: [...selected.args, ...command.slice(1)] };
}
