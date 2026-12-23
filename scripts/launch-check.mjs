// Used by "Start Article to PDF.cmd" to decide what an update needs.
//
//   node scripts/launch-check.mjs install    exit 1 when packages must be installed
//   node scripts/launch-check.mjs installed  remember that this package list is installed
//   node scripts/launch-check.mjs build      exit 1 when the app must be rebuilt
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const STAMP = join("node_modules", ".article-to-pdf-lock");
const BUILD_INPUTS = ["src", "next.config.ts", "tailwind.config.ts", "postcss.config.mjs", "tsconfig.json", "package.json", "package-lock.json"];

const lockHash = (root) => createHash("sha256").update(readFileSync(join(root, "package-lock.json"))).digest("hex");

export function needsInstall(root) {
  const stamp = join(root, STAMP);
  return !existsSync(stamp) || readFileSync(stamp, "utf8") !== lockHash(root);
}

export function markInstalled(root) {
  writeFileSync(join(root, STAMP), lockHash(root));
}

function newestChange(path) {
  if (!existsSync(path)) return 0;
  const info = statSync(path);
  if (!info.isDirectory()) return info.mtimeMs;
  // A folder's own time changes when a file in it is added or removed.
  return Math.max(info.mtimeMs, ...readdirSync(path).map((name) => newestChange(join(path, name))));
}

export function needsBuild(root) {
  const built = join(root, ".next", "BUILD_ID");
  if (!existsSync(built)) return true;
  const builtAt = statSync(built).mtimeMs;
  return BUILD_INPUTS.some((path) => newestChange(join(root, path)) > builtAt);
}

// Node resolves links in the script's path (a moved Documents folder, say), so compare real paths.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.cwd();
  const command = process.argv[2];
  if (command === "installed") markInstalled(root);
  else if (command === "install") process.exit(needsInstall(root) ? 1 : 0);
  else if (command === "build") process.exit(needsBuild(root) ? 1 : 0);
  else {
    console.error("Use: install, installed or build");
    process.exit(2);
  }
}
