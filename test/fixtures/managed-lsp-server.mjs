// Inert stdio fixture in a temporary official-package layout; no real server imports.
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] !== "--stdio") process.exit(2);
const evidence = args.indexOf("--evidence");
if (evidence >= 0)
  writeFileSync(
    args[evidence + 1],
    JSON.stringify({
      args,
      node: process.execPath,
      env: Object.keys(process.env),
    }),
  );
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
    const end = input.indexOf("\r\n\r\n");
    if (end < 0) return;
    const length = Number(
      /Content-Length:\s*(\d+)/i.exec(input.subarray(0, end).toString())?.[1],
    );
    if (!Number.isFinite(length) || length > 1024 * 1024) process.exit(3);
    if (input.length < end + 4 + length) return;
    const message = JSON.parse(input.subarray(end + 4, end + 4 + length));
    input = input.subarray(end + 4 + length);
    if (message.method === "initialize")
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          capabilities: {},
          serverInfo: {
            name: "fixture",
            ...(args.includes("--no-server-version")
              ? {}
              : { version: "9.8.7" }),
          },
        },
      });
    else if (message.method === "shutdown")
      send({ jsonrpc: "2.0", id: message.id, result: null });
    else if (message.method === "exit") process.exit(0);
  }
});
