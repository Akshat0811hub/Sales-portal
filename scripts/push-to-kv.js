// One-time: copies your local data/crm/database.json into the cloud database.
// Usage:  node --env-file=.env.local scripts/push-to-kv.js
const fs = require("node:fs");
const path = require("node:path");

const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const token =
  process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const file = path.join(__dirname, "..", "data", "crm", "database.json");

if (!url || !token) {
  console.error("KV_REST_API_URL / KV_REST_API_TOKEN not found in environment.");
  process.exit(1);
}
if (!fs.existsSync(file)) {
  console.error("Local database not found: " + file + "\nRun `npm run setup` first.");
  process.exit(1);
}

(async () => {
  const r = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(["SET", "orbit-sales-db", fs.readFileSync(file, "utf8")]),
  });
  console.log(r.status, await r.text());
})();