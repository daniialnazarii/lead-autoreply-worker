// Warns about duplicate keys in .dev.vars (only the LAST one is used, which is easy to miss —
// a duplicate TELEGRAM_WEBHOOK_SECRET once caused a confusing 401).
// Prints key NAMES and line numbers only — never values.
// Usage: node scripts/check-dev-vars.mjs [--strict]   (--strict = exit 1 on problems)
import { existsSync, readFileSync } from "node:fs";

const FILE = ".dev.vars";
const strict = process.argv.includes("--strict");

if (!existsSync(FILE)) process.exit(0); // fresh clone / CI: nothing to check

const seen = new Map(); // key -> [line numbers]
const merged = []; // [key, line] where the value looks like it swallowed another "NAME=" line
readFileSync(FILE, "utf8")
  .split(/\r?\n/)
  .forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const eq = line.indexOf("=");
    if (eq <= 0) return;
    const key = line.slice(0, eq).trim();
    seen.set(key, [...(seen.get(key) ?? []), i + 1]);
    // e.g. "TELEGRAM_WEBHOOK_SECRET=abc123SHEET_WEBHOOK_URL=" (a missing newline before an appended key)
    if (/[A-Z][A-Z0-9]*_[A-Z0-9_]+=/.test(line.slice(eq + 1))) merged.push([key, i + 1]);
  });

const dupes = [...seen].filter(([, lines]) => lines.length > 1);
if (dupes.length === 0 && merged.length === 0) process.exit(0);

if (dupes.length) {
  console.warn(`\n⚠️  ${FILE} has duplicate keys (only the LAST one is used):`);
  for (const [key, lines] of dupes) console.warn(`   ${key}  (lines ${lines.join(", ")})`);
  console.warn(`   Delete the extra lines so each key appears once.`);
}
if (merged.length) {
  console.warn(`\n⚠️  ${FILE}: these values look like two lines merged into one (missing line break?):`);
  for (const [key, line] of merged) console.warn(`   ${key}  (line ${line})`);
}
console.warn("");
process.exit(strict ? 1 : 0);
