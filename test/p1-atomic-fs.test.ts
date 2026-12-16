import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeFileExclusive } from "../src/util/fs.js";

test("writeFileExclusive publishes complete content atomically and does not overwrite", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-identity-excl-"));
  try {
    const p = path.join(dir, "lock.json");
    assert.equal(writeFileExclusive(p, "first-content\n"), true);
    assert.equal(fs.readFileSync(p, "utf8"), "first-content\n");
    assert.equal(writeFileExclusive(p, "second-content\n"), false);
    assert.equal(fs.readFileSync(p, "utf8"), "first-content\n");
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")),
      [],
      "exclusive write must clean its staging file"
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
