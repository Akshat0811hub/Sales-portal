const { load, persist } = require("../lib/storage");
const { hash } = require("../server");
const crypto = require("node:crypto");

(async () => {
  const db = await load();
  if (db.users.length)
    throw new Error("Workspace already initialized; no accounts were changed");
  const email = (process.env.CRM_ADMIN_EMAIL || "").trim().toLowerCase();
  const password = process.env.CRM_ADMIN_PASSWORD;
  if (
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    !password ||
    password.length < 12 ||
    password.length > 200
  )
    throw new Error(
      "Set a valid CRM_ADMIN_EMAIL and CRM_ADMIN_PASSWORD (12-200 characters)",
    );
  db.users.push({
    id: crypto.randomUUID(),
    name:
      (process.env.CRM_ADMIN_NAME || "Workspace Admin").trim() ||
      "Workspace Admin",
    email,
    passwordHash: hash(password),
    role: "admin",
    active: true,
  });
  await persist(db);
  console.log("Administrator created in the configured store. Run npm start.");
})().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
