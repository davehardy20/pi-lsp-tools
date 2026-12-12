// Escaped descendant with a private stop-file handshake and finite lifetime.
// The launcher exits; the descendant retains the launcher's stdout pipe.
import { spawn } from "node:child_process";

const holder = `const fs = require('node:fs');
  fs.writeFileSync(process.argv[1], 'ready');
  setInterval(() => { if (fs.existsSync(process.argv[2])) {
    fs.writeFileSync(process.argv[3], 'stopped'); process.exit(0);
  } }, 10);
  setTimeout(() => process.exit(4), 5000).unref();`;
const child = spawn(
  process.execPath,
  ["-e", holder, ...process.argv.slice(2)],
  {
    detached: true,
    stdio: ["ignore", process.stdout, "ignore"],
  },
);
child.unref();
