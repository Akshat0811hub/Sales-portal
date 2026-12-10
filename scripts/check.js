const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const root = path.join(__dirname, "..");
const routes = require("../public/routes");
const config = JSON.parse(
  fs.readFileSync(path.join(root, "vercel.json"), "utf8"),
);
if (
  !config.rewrites.some(
    (rule) =>
      rule.source === "/api/:path*" &&
      rule.destination === "/api/index?p=:path*",
  )
)
  throw new Error("Missing Vercel API rewrite");
const files = ["server.js", "playwright.config.js"];
for (const directory of ["api", "lib", "public", "scripts", "test", "e2e"]) {
  if (!fs.existsSync(path.join(root, directory))) continue;
  for (const name of fs.readdirSync(path.join(root, directory)))
    if (name.endsWith(".js")) files.push(path.join(directory, name));
}
for (const file of files) {
  if (!fs.existsSync(path.join(root, file)))
    throw new Error("Missing file: " + file);
  execFileSync(process.execPath, ["--check", path.join(root, file)], {
    stdio: "pipe",
  });
}
for (const pathname of [
  ...Object.values(routes.pages),
  ...Object.keys(routes.aliases),
]) {
  if (["/", "/index.html"].includes(pathname)) continue;
  if (
    !config.rewrites.some(
      (rule) => rule.source === pathname && rule.destination === "/index.html",
    )
  )
    throw new Error("Missing Vercel page rewrite: " + pathname);
}
const html = fs.readFileSync(path.join(root, "public/index.html"), "utf8");
for (const [, asset] of html.matchAll(/(?:src|href)="\/([^"]+)"/g))
  if (!fs.existsSync(path.join(root, "public", asset)))
    throw new Error("Missing browser asset: " + asset);
console.log(
  `Build checks passed: ${files.length} JavaScript files, all page rewrites and browser assets.`,
);
console.log(
  "Vanilla Node/JavaScript: no generated bundle required. Node entry: server.js; static assets: public/.",
);
