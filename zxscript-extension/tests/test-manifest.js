// Manifest integrity test.
// Run: node zxscript-extension/tests/test-manifest.js
// Not shipped. Guards the whole manifest instead of a few fields: a content
// script that points at a deleted/renamed file, a core file nobody loads, a
// provider page missing from host_permissions, or a version that drifted from
// version.json all fail here instead of at runtime in one browser profile.
"use strict";

const fs = require("fs");
const path = require("path");

const EXT = path.join(__dirname, "..");
const REPO = path.join(EXT, "..");

let failures = 0;
function ok(name, cond, extra) {
  if (!cond) failures++;
  console.log((cond ? "PASS" : "FAIL") + "  " + name + (!cond && extra ? "  <<< " + extra : ""));
}

const manifest = JSON.parse(fs.readFileSync(path.join(EXT, "manifest.json"), "utf8"));
const blocks = manifest.content_scripts || [];

// 1. Every file the manifest names must exist.
const missing = [];
const listed = new Set();
for (const block of blocks) {
  for (const file of [...(block.js || []), ...(block.css || [])]) {
    listed.add(file);
    if (!fs.existsSync(path.join(EXT, file))) missing.push(file);
  }
}
ok("every content_scripts file exists", missing.length === 0, missing.join(", "));
ok("content_scripts is not empty", blocks.length > 0);

// 2. No orphan module: a core/provider file that nothing loads is either dead
//    weight or a missing manifest entry (both have shipped before).
const orphans = [];
for (const dir of ["core", "providers"]) {
  for (const file of fs.readdirSync(path.join(EXT, dir))) {
    if (!file.endsWith(".js")) continue;
    const rel = `${dir}/${file}`;
    // The two MAIN-world shims are loaded too, so there is no exception list.
    if (!listed.has(rel)) orphans.push(rel);
  }
}
ok("every core/ and providers/ file is loaded by the manifest", orphans.length === 0, orphans.join(", "));

// 3. A content script only runs where the extension has host permission.
const hosts = new Set(manifest.host_permissions || []);
const unpermitted = [];
for (const block of blocks) {
  for (const match of block.matches || []) {
    if (!hosts.has(match)) unpermitted.push(match);
  }
}
ok("every content_scripts match is in host_permissions", unpermitted.length === 0, [...new Set(unpermitted)].join(", "));

// 4. background.js pushes status to every page a provider runs on. A match
//    pattern missing there means that site's bar never updates on its own.
const bgSrc = fs.readFileSync(path.join(EXT, "background.js"), "utf8");
const providerUrls = (bgSrc.match(/const PROVIDER_URLS = \[([\s\S]*?)\];/) || [, ""])[1]
  .split(",")
  .map((s) => s.trim().replace(/^["']|["']$/g, ""))
  .filter(Boolean);
const unwatched = [];
for (const block of blocks) {
  for (const match of block.matches || []) {
    if (!providerUrls.includes(match)) unwatched.push(match);
  }
}
ok("background.js broadcasts to every provider origin", unwatched.length === 0, [...new Set(unwatched)].join(", "));

// 5. Icons referenced from code must exist and be web-accessible (the action bar
//    injects icons/dragon-wing.png into the page DOM).
const iconRefs = [
  ...Object.values(manifest.icons || {}),
  ...Object.values((manifest.action && manifest.action.default_icon) || {}),
];
const bgIcons = [...bgSrc.matchAll(/iconUrl:\s*"([^"]+)"/g)].map((m) => m[1]);
const badgeIcons = [...fs.readFileSync(path.join(EXT, "core", "ui-bar.js"), "utf8").matchAll(/"icons\/([\w-]+\.png)"/g)].map(
  (m) => `icons/${m[1]}`
);
const badIcons = [...iconRefs, ...bgIcons, ...badgeIcons].filter((p) => !fs.existsSync(path.join(EXT, p)));
ok("every declared/referenced icon exists", badIcons.length === 0, [...new Set(badIcons)].join(", "));
const war = (manifest.web_accessible_resources || []).flatMap((r) => r.resources || []);
ok(
  "page-injected icons are web_accessible_resources",
  badgeIcons.every((p) => war.some((w) => w === p || (w.endsWith("/*") && p.startsWith(w.slice(0, -1))))),
  badgeIcons.join(", ")
);

// 6. Version SSOT: manifest, version.json and VERSION must agree.
let ssot = null;
try {
  ssot = JSON.parse(fs.readFileSync(path.join(REPO, "version.json"), "utf8")).version;
} catch {}
const versionFile = (() => {
  try {
    return fs.readFileSync(path.join(REPO, "VERSION"), "utf8").trim();
  } catch {
    return null;
  }
})();
ok("manifest version matches version.json", !ssot || manifest.version === ssot, `manifest=${manifest.version} version.json=${ssot}`);
ok("manifest version matches VERSION file", !versionFile || manifest.version === versionFile, `manifest=${manifest.version} VERSION=${versionFile}`);

// 7. The provider contract test can only cover what is registered here.
const providerFiles = blocks.flatMap((b) => (b.js || []).filter((f) => f.startsWith("providers/")));
ok("at least one provider is registered", providerFiles.length >= 9, JSON.stringify(providerFiles));

console.log(failures ? "\n" + failures + " check(s) failed" : "\nall manifest checks passed");
process.exitCode = failures ? 1 : 0;
