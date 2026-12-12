// Disposable stdio server for the package's runtime integration test.
import { writeFileSync } from "node:fs";

if (process.argv[2] !== "--stdio") process.exit(2);
const exitMode = process.argv[3];
if (exitMode === "ignore") process.on("SIGTERM", () => {});
let input = Buffer.alloc(0);
function send(message) {
  const body = JSON.stringify(message);
  process.stdout.write(
    `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}
process.stdin.on("data", (chunk) => {
  input = Buffer.concat([input, chunk]);
  for (;;) {
    const headerEnd = input.indexOf("\r\n\r\n");
    if (headerEnd < 0) return;
    const length = Number(
      /Content-Length:\s*(\d+)/i.exec(
        input.subarray(0, headerEnd).toString(),
      )?.[1],
    );
    if (!Number.isFinite(length) || length > 1024 * 1024) process.exit(3);
    if (input.length < headerEnd + 4 + length) return;
    const message = JSON.parse(
      input.subarray(headerEnd + 4, headerEnd + 4 + length),
    );
    input = input.subarray(headerEnd + 4 + length);
    if (message.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          capabilities: {},
          serverInfo: { name: "fixture", version: "9.8.7" },
        },
      });
    } else if (message.method === "shutdown") {
      if (exitMode !== "ignore-shutdown")
        send({ jsonrpc: "2.0", id: message.id, result: null });
    } else if (message.method === "exit") {
      if (exitMode !== "ignore") {
        setTimeout(() => {
          if (process.argv[4])
            writeFileSync(process.argv[4], "gracefully exited");
          process.exit(0);
        }, Number(exitMode) || 0);
      }
    }
  }
});
