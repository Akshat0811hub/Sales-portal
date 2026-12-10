const fs = require("node:fs");
const path = require("node:path");
const { load } = require("../lib/storage");

(async () => {
  const db = await load();
  const directory = path.resolve(process.argv[2] || "backups");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(
    directory,
    `crm-${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
  );
  fs.writeFileSync(file, JSON.stringify(db, null, 2), {
    flag: "wx",
    mode: 0o600,
  });
  console.log("Private database backup saved: " + file);
})().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
