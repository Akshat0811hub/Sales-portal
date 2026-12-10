const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-e2e-"));
Object.assign(process.env, {
  CRM_DATA_DIR: directory,
  CRM_LEGACY_DIR: path.join(directory, "legacy"),
  CRM_STORAGE: "file",
  NODE_ENV: "test",
  VERCEL: "0",
  APP_ORIGIN: "",
  COOKIE_SECURE: "false",
  SESSION_SECRET: "isolated-browser-test-secret-0123456789",
  TRUST_PROXY: "false",
});
const { server, save, hash } = require("../server");
save({
  users: [
    {
      id: "admin",
      name: "Test Admin",
      email: "admin@example.test",
      role: "admin",
      active: true,
      passwordHash: hash("browser-test-password"),
    },
    {
      id: "sales",
      name: "Test Sales",
      email: "sales@example.test",
      role: "sales",
      active: true,
      passwordHash: hash("browser-test-password"),
      permissions: {
        createLeads: false,
        editLeads: false,
        archiveLeads: false,
        logActivities: false,
      },
    },
  ],
  leads: [],
  audit: [],
});
server.listen(Number(process.env.CRM_E2E_PORT || 3197), "127.0.0.1");
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () =>
    server.close(() => {
      if (
        path.dirname(directory) !== path.resolve(os.tmpdir()) ||
        !path.basename(directory).startsWith("orbit-e2e-")
      )
        throw new Error("Unexpected test cleanup path");
      fs.rmSync(directory, { recursive: true, force: true });
      process.exit(0);
    }),
  );
