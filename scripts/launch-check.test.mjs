import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { markInstalled, needsBuild, needsInstall } from "./launch-check.mjs";

function project(t) {
  const root = mkdtempSync(join(tmpdir(), "launch-check-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["src/lib", "node_modules", ".next"]) mkdirSync(join(root, dir), { recursive: true });
  const put = (path, seconds, text = path) => {
    writeFileSync(join(root, path), text);
    utimesSync(join(root, path), seconds, seconds);
  };
  put("package-lock.json", 1000);
  put("src/lib/a.ts", 1000);
  put(".next/BUILD_ID", 2000);
  for (const dir of ["src/lib", "src"]) utimesSync(join(root, dir), 1000, 1000);
  return { root, put };
}

test("installs once, then again only when the package list changes", (t) => {
  const { root, put } = project(t);
  assert.equal(needsInstall(root), true);
  markInstalled(root);
  assert.equal(needsInstall(root), false);
  put("package-lock.json", 3000);
  assert.equal(needsInstall(root), false);
  put("package-lock.json", 3000, "next 16.4.5");
  assert.equal(needsInstall(root), true);
});

test("rebuilds after a code or package change, and not otherwise", (t) => {
  const { root, put } = project(t);
  assert.equal(needsBuild(root), false);
  put("src/lib/a.ts", 3000);
  assert.equal(needsBuild(root), true);
  put(".next/BUILD_ID", 4000);
  assert.equal(needsBuild(root), false);
  put("package-lock.json", 5000);
  assert.equal(needsBuild(root), true);
  rmSync(join(root, ".next/BUILD_ID"));
  assert.equal(needsBuild(root), true);
});

test("still answers when the app's folder is reached through a link", (t) => {
  const { root } = project(t);
  const link = join(root, "linked");
  symlinkSync(fileURLToPath(new URL(".", import.meta.url)), link, "junction");
  const run = (command) => spawnSync(process.execPath, [join(link, "launch-check.mjs"), command], { cwd: root }).status;
  assert.equal(run("install"), 1);
  assert.equal(run("installed"), 0);
  assert.equal(run("install"), 0);
  assert.equal(run("build"), 0);
});
