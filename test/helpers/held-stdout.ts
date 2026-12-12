import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Fixture cleanup uses private files, never a PID reported by a child. */
export function heldStdoutFixture(root: string) {
  const ready = join(root, "holder-ready");
  const stop = join(root, "holder-stop");
  const stopped = join(root, "holder-stopped");
  const waitFor = async (file: string) => {
    const deadline = Date.now() + 2000;
    while (!existsSync(file) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10));
    if (!existsSync(file)) throw new Error(`Fixture handshake did not complete: ${file}`);
  };
  return {
    args: [
      fileURLToPath(new URL("../fixtures/held-stdout.mjs", import.meta.url)),
      ready,
      stop,
      stopped,
    ],
    ready: () => waitFor(ready),
    stopped: () => existsSync(stopped),
    stop: async () => {
      writeFileSync(stop, "stop");
      await waitFor(stopped);
    },
  };
}
