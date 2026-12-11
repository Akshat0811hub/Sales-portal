// Safely migrates CRM records between storage backends (file, redis, turso).
// Refuses to overwrite a destination that already has users unless --force is passed.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const args = process.argv.slice(2);
const flag = (name) => {
  const prefix = `--${name}=`;
  const hit = args.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : "";
};
const force = args.includes("--force");
const fromMode = flag("from");
const toMode = flag("to");

if (
  !["file", "redis", "turso"].includes(fromMode) ||
  !["file", "redis", "turso"].includes(toMode) ||
  fromMode === toMode
) {
  console.error(
    "Usage: node --env-file-if-exists=.env scripts/migrate-storage.js --from=<file|redis|turso> --to=<file|redis|turso> [--force]",
  );
  process.exit(1);
}

function runWorker(mode, action, payloadFile = "") {
  const code = `
    process.env.CRM_STORAGE = ${JSON.stringify(mode)};
    const fs = require("node:fs");
    const s = require("./lib/storage");
    (async () => {
      if (${JSON.stringify(action)} === "read") {
        const db = await s.load();
        fs.writeFileSync(${JSON.stringify(payloadFile)}, JSON.stringify(db, null, 2), { mode: 0o600 });
        console.log(JSON.stringify({ users: db.users.length, leads: db.leads.length, audit: db.audit.length }));
      } else {
        const source = JSON.parse(fs.readFileSync(${JSON.stringify(payloadFile)}, "utf8"));
        const dest = await s.load();
        if (!${force} && (dest.users.length || dest.leads.length)) {
          throw new Error("Destination (" + ${JSON.stringify(mode)} + ") already has data (" + dest.users.length + " users, " + dest.leads.length + " leads). Pass --force to overwrite.");
        }
        dest.users = source.users || [];
        dest.leads = source.leads || [];
        dest.audit = source.audit || [];
        if (source.revokedSessions) dest.revokedSessions = source.revokedSessions;
        else delete dest.revokedSessions;
        if (source.legacyHistory) dest.legacyHistory = source.legacyHistory;
        else delete dest.legacyHistory;
        if (source.customFields) dest.customFields = source.customFields;
        else delete dest.customFields;
        await s.persist(dest);
        console.log("Migrated " + dest.users.length + " users and " + dest.leads.length + " leads to " + ${JSON.stringify(mode)} + ".");
      }
    })().catch((err) => { console.error(err.message); process.exitCode = 1; });
  `;
  const res = spawnSync(process.execPath, ["-e", code], {
    cwd: path.join(__dirname, ".."),
    env: process.env,
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error((res.stderr || res.stdout || "Migration step failed").trim());
  }
  return res.stdout.trim();
}

try {
  const backupDir = path.resolve("backups");
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const backupFile = path.join(
    backupDir,
    `migrate-${fromMode}-to-${toMode}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
  );
  const summary = runWorker(fromMode, "read", backupFile);
  console.log(`Source (${fromMode}) backed up to ${backupFile}: ${summary}`);
  const out = runWorker(toMode, "write", backupFile);
  console.log(out);
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
