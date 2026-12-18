import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  makeTempDir,
  rmrf,
  makeIdentityDir,
  writeIdentity,
  writeFile,
  wakeCfg,
} from "./helpers.js";
import { loadIdentity } from "../src/identity.js";
import { runWake, resolveWakeSettings } from "../src/wake.js";

const AT = "2026-12-18T00:00:00.000Z";

interface EntryLike {
  id: string;
  text: string;
}

/** Write a consistent soul: history snapshots in order, active = last. */
function writeSoul(
  dir: string,
  snapshots: Array<{ version: number; entries: EntryLike[] }>
): void {
  const ent = (e: EntryLike) => ({
    id: e.id,
    text: e.text,
    added_at: AT,
    source: "candidate",
  });
  const lines = snapshots.map((s) => {
    const entries = s.entries.map(ent);
    const rec =
      s.entries.length === 0
        ? { schema: 1, version: s.version, at: AT, entries, action: "revert", author: "user", reverted_from: 0 }
        : { schema: 1, version: s.version, at: AT, entries, action: "accept", author: "user" };
    return JSON.stringify(rec);
  });
  const last = snapshots[snapshots.length - 1]!;
  const active = { schema: 1, version: last.version, at: AT, entries: last.entries.map(ent) };
  writeFile(path.join(dir, "soul", "active.json"), JSON.stringify(active, null, 2) + "\n");
  writeFile(path.join(dir, "soul", "history.jsonl"), lines.join("\n") + "\n");
}

async function wake(
  dir: string,
  stateDir: string,
  opts: Record<string, unknown> = {}
) {
  const cfg = loadIdentity(dir);
  return runWake({
    identityDir: dir,
    cfg,
    wakeConfig: (opts.wakeConfig as never) ?? null,
    stateDir,
    sessionId: opts.sessionId as string | undefined,
    recallFn: opts.recallFn as never,
    strict: opts.strict as boolean | undefined,
  });
}

test("default include now contains soul, ordered after definition", () => {
  assert.deepEqual(resolveWakeSettings(null).include, [
    "persona",
    "definition",
    "soul",
    "handoff",
  ]);
});

test("no soul dir → wake output unchanged, no 灵魂 section", async () => {
  const root = makeTempDir();
  const dir = makeIdentityDir(root);
  writeIdentity(dir, { name: "Nova" });
  writeFile(path.join(dir, "persona", "00-base.md"), "You are Nova.");
  writeFile(path.join(dir, "handoff.md"), "Continuing work.");
  const r = await wake(dir, root);
  assert.ok(!r.text.includes("## 灵魂"));
  assert.deepEqual(
    r.sections.map((s) => s.kind),
    ["persona", "handoff"]
  );
  rmrf(root);
});

test("soul v2 renders heading, priority note, verbatim + multi-line entries, between definition and handoff", async () => {
  const root = makeTempDir();
  const dir = makeIdentityDir(root);
  writeIdentity(dir, { name: "Nova", definition: "我是 Nova。" });
  writeFile(path.join(dir, "persona", "00-base.md"), "You are Nova.");
  writeFile(path.join(dir, "handoff.md"), "Continuing work.");
  writeSoul(dir, [
    { version: 1, entries: [{ id: "c1", text: "回答先给结论，再给证据。" }] },
    {
      version: 2,
      entries: [
        { id: "c1", text: "回答先给结论，再给证据。" },
        { id: "c2", text: "多行文本\n第二行\n第三行" },
      ],
    },
  ]);
  const r = await wake(dir, root);
  assert.ok(r.text.includes("## 灵魂（v2）"));
  assert.ok(
    r.text.includes("> 优先级：身份定义 > 灵魂 > 人格包；灵魂不改变身份、会话锁或责任边界。")
  );
  assert.ok(r.text.includes("- 回答先给结论，再给证据。"));
  assert.ok(r.text.includes("- 多行文本\n  第二行\n  第三行"));
  // Order: persona → definition → soul → handoff.
  assert.deepEqual(
    r.sections.map((s) => s.kind),
    ["persona", "definition", "soul", "handoff"]
  );
  const soulIdx = r.text.indexOf("## 灵魂（v2）");
  assert.ok(soulIdx > r.text.indexOf("## 身份定义"));
  assert.ok(soulIdx < r.text.indexOf("## Handoff"));
  const soul = r.sections.find((s) => s.kind === "soul");
  assert.deepEqual(soul?.sources, ["soul/active.json"]);
  rmrf(root);
});

test("explicit include without soul skips the soul load (even when soul is corrupt)", async () => {
  const root = makeTempDir();
  const dir = makeIdentityDir(root);
  writeIdentity(dir, { name: "Nova" });
  writeFile(path.join(dir, "persona", "00-base.md"), "P");
  writeFile(path.join(dir, "handoff.md"), "handoff");
  // Corrupt soul (bad JSON) — must not be read when soul is not in include.
  writeFile(path.join(dir, "soul", "active.json"), "{ not json");
  const r = await wake(dir, root, {
    wakeConfig: wakeCfg({
      events: { session_start: { include: ["persona", "handoff"] } },
    }),
  });
  assert.ok(!r.text.includes("## 灵魂"));
  assert.deepEqual(
    r.sections.map((s) => s.kind),
    ["persona", "handoff"]
  );
  rmrf(root);
});

test("empty-entries soul emits no section", async () => {
  const root = makeTempDir();
  const dir = makeIdentityDir(root);
  writeIdentity(dir, { name: "Nova" });
  writeFile(path.join(dir, "persona", "00-base.md"), "P");
  writeFile(path.join(dir, "handoff.md"), "handoff");
  writeSoul(dir, [{ version: 1, entries: [] }]);
  const r = await wake(dir, root);
  assert.ok(!r.text.includes("## 灵魂"));
  assert.deepEqual(
    r.sections.map((s) => s.kind),
    ["persona", "handoff"]
  );
  rmrf(root);
});

test("over-budget soul keeps every entry whole and auto-raises", async () => {
  const root = makeTempDir();
  const dir = makeIdentityDir(root);
  writeIdentity(dir, { name: "Nova" });
  writeFile(path.join(dir, "persona", "00-base.md"), "P");
  const long = "长".repeat(300);
  writeSoul(dir, [
    {
      version: 1,
      entries: [
        { id: "c1", text: long },
        { id: "c2", text: "第二条\n换行" },
      ],
    },
  ]);
  const r = await wake(dir, root, {
    wakeConfig: wakeCfg({ defaults: { max_chars: 100 } }),
  });
  assert.ok(r.warnings.some((w) => w.startsWith("WAKE_OVER_BUDGET")));
  assert.ok(r.text.includes(`- ${long}`));
  assert.ok(r.text.includes("- 第二条\n  换行"));
  const soul = r.sections.find((s) => s.kind === "soul");
  assert.ok(soul && soul.truncated === false);
  rmrf(root);
});

test("corrupt soul (active/history mismatch) degrades locally; on_error=error still throws SOUL_STATE_MISMATCH", async () => {
  const root = makeTempDir();
  const dir = makeIdentityDir(root);
  writeIdentity(dir, { name: "Nova" });
  writeFile(path.join(dir, "persona", "00-base.md"), "P");
  // active says v2, history only has v1 → mismatch.
  writeFile(
    path.join(dir, "soul", "active.json"),
    JSON.stringify({
      schema: 1,
      version: 2,
      at: AT,
      entries: [{ id: "c1", text: "x", added_at: AT, source: "candidate" }],
    })
  );
  writeFile(
    path.join(dir, "soul", "history.jsonl"),
    JSON.stringify({
      schema: 1,
      version: 1,
      at: AT,
      entries: [{ id: "c1", text: "x", added_at: AT, source: "candidate" }],
      action: "accept",
      author: "user",
    }) + "\n"
  );
  const degraded = await wake(dir, root);
  assert.ok(degraded.warnings.some((w) => w.startsWith("SOUL_UNAVAILABLE:")));
  assert.ok(!degraded.text.includes("## 灵魂"));
  assert.ok(degraded.sections.some((s) => s.kind === "persona"));
  await assert.rejects(
    () => wake(dir, root, { wakeConfig: wakeCfg({ defaults: { on_error: "error" } }) }),
    (err: { code?: string }) => err.code === "SOUL_STATE_MISMATCH"
  );
  rmrf(root);
});

test("corrupt soul (bad JSON) degrades locally; on_error=error still throws SOUL_STATE_INVALID", async () => {
  const root = makeTempDir();
  const dir = makeIdentityDir(root);
  writeIdentity(dir, { name: "Nova" });
  writeFile(path.join(dir, "persona", "00-base.md"), "P");
  writeFile(path.join(dir, "soul", "active.json"), "{ not json");
  const degraded = await wake(dir, root);
  assert.ok(degraded.warnings.some((w) => w.startsWith("SOUL_UNAVAILABLE:")));
  assert.ok(!degraded.text.includes("## 灵魂"));
  assert.ok(degraded.sections.some((s) => s.kind === "persona"));
  await assert.rejects(
    () => wake(dir, root, { wakeConfig: wakeCfg({ defaults: { on_error: "error" } }) }),
    (err: { code?: string }) => err.code === "SOUL_STATE_INVALID"
  );
  await assert.rejects(
    () => wake(dir, root, { strict: true }),
    (err: { code?: string }) => err.code === "SOUL_STATE_INVALID"
  );
  rmrf(root);
});
