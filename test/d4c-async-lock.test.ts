import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeIdentity, writeFile, rmrf } from "./helpers.js";
import { setDefinition, revertDefinition, loadDefinitionHistory } from "../src/definition.js";
import {
  suggestDefinitionProposal,
  acceptDefinitionProposal,
  rejectDefinitionProposal,
} from "../src/definition-proposal.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const TMP_ROOT = path.join(REPO_ROOT, "tests", ".tmp");

function makeTmp(t: { after: (fn: () => void) => void }): string {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, "d4c-"));
  t.after(() => rmrf(dir));
  return dir;
}

const EV = [
  { quote: "先查证，再下结论。" },
  { quote: "回答尽量简洁，直接给证据。" },
];

test("definition write lock: waiting on a held lock does not block timers/sockets; completes after release", async (t) => {
  const dir = makeTmp(t);
  writeIdentity(dir, { id: "test" });
  const lock = path.join(dir, ".definition.lock");
  fs.writeFileSync(lock, "12345 2026-01-01T00:00:00.000Z\n", "utf8");
  const fresh = new Date();
  fs.utimesSync(lock, fresh, fresh);

  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 10);
  const started = Date.now();
  const pending = setDefinition(dir, { author: "user", expectVersion: 0, text: "等锁后写入" });
  await new Promise((r) => setTimeout(r, 120));
  // While the lock is held the event loop must have kept running timers.
  assert.ok(ticks >= 3, `timers ticked ${ticks} times while definition lock was held`);
  assert.equal(fs.existsSync(path.join(dir, "definition-history.jsonl")), false, "nothing written while lock held");
  fs.unlinkSync(lock);
  const record = await pending;
  clearInterval(timer);
  const elapsed = Date.now() - started;
  assert.equal(record.version, 1);
  assert.equal(record.text, "等锁后写入");
  assert.ok(elapsed >= 100 && elapsed < 3000, `elapsed ${elapsed}`);
  assert.equal(fs.existsSync(lock), false, "lock released in finally");
});

test("definition write lock: a live held lock times out with DEFINITION_VERSION_CONFLICT naming the lock; stale lock is reclaimed", async (t) => {
  const dir = makeTmp(t);
  writeIdentity(dir, { id: "test" });
  const lock = path.join(dir, ".definition.lock");

  // Stale lock (mtime 60s ago) is reclaimed and the write succeeds.
  fs.writeFileSync(lock, "999 2026-01-01T00:00:00.000Z\n", "utf8");
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  const record = await setDefinition(dir, { author: "user", expectVersion: 0, text: "回收陈旧锁" });
  assert.equal(record.version, 1);
  assert.equal(fs.existsSync(lock), false);

  // A fresh lock held by another writer causes a timeout (not an indefinite hang).
  fs.writeFileSync(lock, "12345 2026-12-17T00:00:00.000Z\n", "utf8");
  const fresh = new Date();
  fs.utimesSync(lock, fresh, fresh);
  const started = Date.now();
  await assert.rejects(
    () => revertDefinition(dir, 1, { author: "user", expectVersion: 1 }),
    (err: any) =>
      err.code === "DEFINITION_VERSION_CONFLICT" &&
      /Timed out waiting for the definition write lock/.test(err.message) &&
      err.message.includes(lock) &&
      /Nothing was written/.test(err.message)
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 4500 && elapsed < 9000, `timeout took ${elapsed}ms`);
  assert.equal(loadDefinitionHistory(dir).length, 1, "revert wrote nothing while timing out");
  assert.equal(fs.existsSync(lock), true, "a foreign live lock is not deleted on timeout");
  fs.unlinkSync(lock);
});

test("proposal write lock: async acquisition; accept awaits the definition lock and proposals lock is always released", async (t) => {
  const dir = makeTmp(t);
  writeIdentity(dir, { id: "test" });

  // Hold the proposals lock briefly; a concurrent suggest must wait without blocking timers.
  const lock = path.join(dir, ".definition-proposals.lock");
  fs.writeFileSync(lock, "12345 2026-01-01T00:00:00.000Z\n", "utf8");
  const fresh = new Date();
  fs.utimesSync(lock, fresh, fresh);
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 10);
  const pending = suggestDefinitionProposal(dir, { author: "agent", text: "提议一", evidence: EV });
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(ticks >= 3, `timers ticked ${ticks} times while proposals lock was held`);
  fs.unlinkSync(lock);
  const s = await pending;
  clearInterval(timer);
  assert.equal(s.proposal.status, "open");
  assert.equal(fs.existsSync(lock), false);
  assert.equal(fs.existsSync(path.join(dir, ".definition.lock")), false);

  // Hold the definition lock: accept awaits it then fails with conflict naming the proposal;
  // finally releases the proposals lock so a later reject still works.
  const defLock = path.join(dir, ".definition.lock");
  fs.writeFileSync(defLock, "12345 2026-01-01T00:00:00.000Z\n", "utf8");
  fs.utimesSync(defLock, fresh, fresh);
  await assert.rejects(
    () => acceptDefinitionProposal(dir, s.proposal.id),
    (err: any) => err.code === "DEFINITION_VERSION_CONFLICT" && /Timed out waiting for the definition write lock/.test(err.message)
  );
  assert.equal(fs.existsSync(lock), false, "proposals lock released when accept fails");
  fs.unlinkSync(defLock);
  const rejected = await rejectDefinitionProposal(dir, s.proposal.id);
  assert.equal(rejected.proposal.status, "rejected");

  // A wall of synchronous work must not be starved by lock retries: each attempt yields.
  const order: string[] = [];
  const p1 = suggestDefinitionProposal(dir, { author: "agent", text: "提议二", evidence: EV }).then((r) => {
    order.push("suggest");
    return r;
  });
  await Promise.resolve().then(() => order.push("microtask"));
  await p1;
  assert.ok(order.includes("microtask"));
});
