import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const testRoot = resolve("dist/test");

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (entry.endsWith(".test.js")) out.push(full);
  }
  return out;
}

if (!existsSync(testRoot)) {
  console.error("No compiled test directory: dist/test");
  process.exit(1);
}

const files = walk(testRoot);
if (files.length === 0) {
  console.error("No test files found in dist/test");
  process.exit(1);
}

const result = spawnSync(process.execPath, ["--test", ...files], {
  stdio: "inherit"
});
process.exit(result.status ?? 1);
