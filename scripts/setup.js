const { read, save, hash } = require("../server");
const crypto = require("node:crypto");
const db = read();
if (db.users.length) throw new Error("Workspace already initialized");
const email = process.env.CRM_ADMIN_EMAIL,
  password = process.env.CRM_ADMIN_PASSWORD;
if (!email || !password || password.length < 12)
  throw new Error(
    "Set CRM_ADMIN_EMAIL and CRM_ADMIN_PASSWORD (at least 12 characters)",
  );
db.users.push({
  id: crypto.randomUUID(),
  name: process.env.CRM_ADMIN_NAME || "Workspace Admin",
  email: email.toLowerCase(),
  passwordHash: hash(password),
  role: "admin",
  active: true,
});
save(db);
console.log("Admin created. Run npm start.");
