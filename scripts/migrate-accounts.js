const { read, save, hash } = require("../server");
const fs = require("node:fs"),
  path = require("node:path"),
  crypto = require("node:crypto");
const db = read();
if (db.users.length) throw new Error("Accounts already initialized");
const users = JSON.parse(
  fs.readFileSync(path.join(__dirname, "../data/sales/users.json"), "utf8"),
);
for (const u of users) {
  if (!u.email || !u.password) continue;
  db.users.push({
    id: crypto.randomUUID(),
    name: u.name,
    email: u.email.toLowerCase(),
    role: u.role === "admin" ? "admin" : "sales",
    active: true,
    passwordHash: hash(u.password),
  });
}
if (!db.users.some((u) => u.role === "admin"))
  throw new Error("No legacy administrator to import");
save(db);
console.log(
  "Migrated " +
    db.users.length +
    " accounts. Sign in with your existing email and password.",
);
