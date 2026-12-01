import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import "dotenv/config";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const devEnv = { ...process.env, NODE_ENV: "development" };
const children = [
  spawn(process.execPath, [path.join(root, "server", "index.js")], { cwd: root, stdio: "inherit", env: devEnv }),
  spawn(process.execPath, [path.join(root, "node_modules", "vite", "bin", "vite.js"), "--host", "0.0.0.0", "--port", "5180"], { cwd: root, stdio: "inherit", env: devEnv }),
];

let exiting = false;
function stop(code = 0) {
  if (exiting) return;
  exiting = true;
  for (const child of children) if (child.exitCode === null) child.kill("SIGTERM");
  setTimeout(() => process.exit(code), 250).unref();
}

for (const child of children) child.on("exit", (code) => { if (!exiting) stop(code || 0); });
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));
