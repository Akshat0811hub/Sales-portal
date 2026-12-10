const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const root = path.resolve(__dirname, "..");
function environment(extra = {}) {
  const env = { ...process.env };
  for (const name of Object.keys(env))
    if (
      /^(CRM_|KV_|UPSTASH_|TURSO_|LIBSQL_|VERCEL|SESSION_SECRET$|NODE_ENV$|PORT$|HOST$|APP_ORIGIN$|COOKIE_SECURE$|TRUST_PROXY$)/.test(
        name,
      )
    )
      delete env[name];
  return { ...env, NODE_ENV: "test", CRM_STORAGE: "file", ...extra };
}
function temporary() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "orbit-check-"));
}
function cleanup(directory) {
  if (
    path.dirname(path.resolve(directory)) !== path.resolve(os.tmpdir()) ||
    !path.basename(directory).startsWith("orbit-check-")
  )
    throw new Error("Refusing unexpected cleanup path");
  fs.rmSync(directory, { recursive: true, force: true });
}
async function startServer(env) {
  const child = spawn(process.execPath, ["server.js"], {
    cwd: root,
    env: environment({ HOST: "127.0.0.1", PORT: "0", ...env }),
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const stop = () =>
    new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null)
        return resolve();
      child.once("exit", resolve);
      child.kill();
    });
  const base = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("Test server startup timed out: " + output));
    }, 10000);
    child.stdout.on("data", (data) => {
      output += data;
      const match = output.match(/Orbit Sales listening on ([^:]+):(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve({ url: "http://127.0.0.1:" + match[2], host: match[1] });
      }
    });
    child.stderr.on("data", (data) => {
      output += data;
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", () => {
      clearTimeout(timer);
      reject(new Error("Test server exited: " + output));
    });
  });
  return { ...base, stop };
}
module.exports = { root, environment, temporary, cleanup, startServer };
