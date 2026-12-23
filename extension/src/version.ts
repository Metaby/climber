import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The extension's version, from its package.json (set by scripts/release.mjs for the whole repo). */
export const VERSION: string = (() => {
  try { return String(JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")).version); } catch { return "0.0.0"; }
})();
