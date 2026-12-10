const { read, save, DIR } = require("../server");
const fs = require("node:fs"),
  path = require("node:path"),
  crypto = require("node:crypto");
const db = read(),
  admin = db.users.find((u) => u.role === "admin");
if (!admin) throw new Error("Run npm run setup first");
const source = path.join(__dirname, "../data/sales/leads.json");
const old = JSON.parse(fs.readFileSync(source, "utf8"));
let count = 0;
fs.copyFileSync(
  path.join(DIR, "database.json"),
  path.join(DIR, "before-import-" + Date.now() + ".json"),
);
for (const row of old) {
  if (db.leads.some((l) => l.legacyId === row.id)) continue;
  const now = new Date().toISOString();
  db.leads.push({
    id: crypto.randomUUID(),
    legacyId: row.id,
    name: row.candidateName || row.clientName || "Imported lead",
    company: row.company || "",
    email: row.email || "",
    phone: row.phone || "",
    source: row.channel || "Legacy import",
    priority: "Medium",
    stage: "New",
    value: 0,
    ownerId: (
      db.users.find(
        (u) =>
          u.name.toLowerCase() === String(row.recruiter || "").toLowerCase(),
      ) || admin
    ).id,
    notes: row.recruiterNotes || "",
    nextAction: "Review imported lead and assign owner",
    followUpAt:
      row.followUpDate && Number.isFinite(Date.parse(row.followUpDate))
        ? new Date(row.followUpDate).toISOString()
        : "",
    createdAt: now,
    updatedAt: now,
    archived: false,
    activities: [
      {
        id: crypto.randomUUID(),
        type: "import",
        text:
          "Imported legacy lead. Previous owner: " +
          (row.recruiter || "Unknown") +
          ". Previous status: " +
          (row.status || "Unknown"),
        actor: admin.name,
        time: now,
      },
    ],
  });
  count++;
}
save(db);
console.log(
  "Imported " + count + " leads. Original records retained in data/sales.",
);
