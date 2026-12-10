const { load, persist } = require("../lib/storage");
const { hash } = require("../server");
const { legacyDir } = require("../lib/config");
const fs = require("node:fs"),
  path = require("node:path"),
  crypto = require("node:crypto");
(async () => {
  const db = await load();
  if (db.users.length) throw new Error("Accounts already initialized");
  const users = JSON.parse(
    fs.readFileSync(path.join(legacyDir, "users.json"), "utf8"),
  );
  if (!Array.isArray(users)) throw new Error("Legacy users must be an array");
  for (const u of users) {
    if (
      typeof u.email !== "string" ||
      typeof u.password !== "string" ||
      !u.password
    )
      continue;
    const email = u.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      throw new Error(
        "Invalid legacy account email; correct the source before migrating",
      );
    if (db.users.some((account) => account.email === email))
      throw new Error(
        "Duplicate legacy account email; correct the source before migrating",
      );
    db.users.push({
      id: crypto.randomUUID(),
      name: String(u.name || email.split("@")[0]).trim(),
      email,
      role: u.role === "admin" ? "admin" : "sales",
      active: u.active !== false,
      passwordHash: hash(u.password),
    });
  }
  if (!db.users.some((u) => u.role === "admin" && u.active))
    throw new Error("No active legacy administrator to import");
  await persist(db);
  console.log(
    "Migrated " +
      db.users.length +
      " accounts. Sign in with your existing email and password.",
  );
})().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
