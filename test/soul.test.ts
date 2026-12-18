import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  LEGACY_SOUL_HEADER_FORMAT,
  SOUL_ACTIVE_FILENAME,
  SOUL_HISTORY_FILENAME,
  appendSoulVersion,
  loadSoulState,
  migrateLegacySoul,
  readSoulHistory,
  readSoulState,
  revertSoulVersion,
  writeSoulVersion,
  validateSoulState,
  parseSoulHistory,
} from "../src/soul.js";
import { makeIdentityDir, makeTempDir, rmrf, writeDirFile, writeIdentity } from "./helpers.js";

const T1 = "2026-12-18T00:00:00.000Z";
const T2 = "2026-12-18T00:01:00.000Z";
const T3 = "2026-12-18T00:02:00.000Z";
const T4 = "2026-12-18T00:03:00.000Z";

/** 建一个写好了 identity.json 的干净身份目录，返回 (root, dir)。 */
function setup(): { root: string; dir: string } {
  const root = makeTempDir("soul-");
  const dir = makeIdentityDir(root);
  writeIdentity(dir);
  return { root, dir };
}

function readActiveRaw(dir: string): string {
  return fs.readFileSync(path.join(dir, "soul", SOUL_ACTIVE_FILENAME), "utf8");
}
function readHistoryRaw(dir: string): string {
  return fs.readFileSync(path.join(dir, "soul", SOUL_HISTORY_FILENAME), "utf8");
}
function tmpResidue(dir: string): string[] {
  return fs
    .readdirSync(path.join(dir, "soul"))
    .filter((n) => n.endsWith(".tmp") || n.endsWith(".lock"));
}

test("无 soul 文件：loadSoulState null、历史空、只读不报错", () => {
  const { root, dir } = setup();
  try {
    assert.equal(loadSoulState(dir), null);
    assert.deepEqual(readSoulHistory(dir), []);
    assert.deepEqual(readSoulState(dir), { state: null, legacyFiles: [] });
  } finally {
    rmrf(root);
  }
});

test("active.json 坏 JSON → SOUL_STATE_INVALID", () => {
  const { root, dir } = setup();
  try {
    writeDirFile(dir, "soul/active.json", "{ not json");
    assert.throws(
      () => loadSoulState(dir),
      (err: { code?: string }) => err.code === "SOUL_STATE_INVALID",
    );
  } finally {
    rmrf(root);
  }
});

test("active 版本断档（0）→ SOUL_STATE_INVALID", () => {
  const { root, dir } = setup();
  try {
    writeDirFile(
      dir,
      "soul/active.json",
      JSON.stringify({ schema: 1, version: 0, at: T1, entries: [] }),
    );
    assert.throws(
      () => loadSoulState(dir),
      (err: { code?: string }) => err.code === "SOUL_STATE_INVALID",
    );
  } finally {
    rmrf(root);
  }
});

test("active 存在但 history 缺失 → SOUL_STATE_MISMATCH", () => {
  const { root, dir } = setup();
  try {
    writeDirFile(
      dir,
      "soul/active.json",
      JSON.stringify({ schema: 1, version: 1, at: T1, entries: [] }),
    );
    assert.throws(
      () => loadSoulState(dir),
      (err: { code?: string }) => err.code === "SOUL_STATE_MISMATCH",
    );
  } finally {
    rmrf(root);
  }
});

test("accept v1 → v2：顺序保留、多行 text 原样、history 两行且 active 与末行一致", async () => {
  const { root, dir } = setup();
  try {
    const r1 = await appendSoulVersion(dir, { id: "c1", text: "第一原则", at: T1 });
    assert.equal(r1.unchanged, false);
    assert.equal(r1.state.version, 1);
    assert.deepEqual(
      r1.state.entries.map((e) => e.text),
      ["第一原则"],
    );

    const multi = "先给结论，\n再给证据。\n\n第三行。";
    const r2 = await appendSoulVersion(dir, { id: "c2", text: multi, at: T2 });
    assert.equal(r2.unchanged, false);
    assert.equal(r2.state.version, 2);
    assert.deepEqual(
      r2.state.entries.map((e) => e.id),
      ["c1", "c2"],
    );
    assert.deepEqual(
      r2.state.entries.map((e) => e.text),
      ["第一原则", multi.trim()],
    );

    const history = readSoulHistory(dir);
    assert.equal(history.length, 2);
    assert.equal(history[0]!.version, 1);
    assert.equal(history[1]!.version, 2);
    assert.equal(history[1]!.action, "accept");
    assert.equal(history[1]!.author, "user");
    assert.deepEqual(
      history[1]!.entries.map((e) => e.text),
      ["第一原则", multi.trim()],
    );

    const state = loadSoulState(dir);
    assert.equal(state!.version, 2);
    assert.deepEqual(state!.entries, history[1]!.entries);
  } finally {
    rmrf(root);
  }
});

test("同 id 幂等：不增版本、文件不写", async () => {
  const { root, dir } = setup();
  try {
    const r1 = await appendSoulVersion(dir, { id: "c1", text: "原则A", at: T1 });
    const activeRaw = readActiveRaw(dir);
    const historyRaw = readHistoryRaw(dir);

    const r2 = await appendSoulVersion(dir, { id: "c1", text: "改成别的", at: T2 });
    assert.equal(r2.unchanged, true);
    assert.equal(r2.state.version, 1);
    assert.equal(readSoulHistory(dir).length, 1);
    assert.equal(readActiveRaw(dir), activeRaw);
    assert.equal(readHistoryRaw(dir), historyRaw);
    assert.deepEqual(
      loadSoulState(dir)!.entries.map((e) => e.text),
      ["原则A"],
    );
  } finally {
    rmrf(root);
  }
});

test("revert v1 → 新 v3（旧两行不变）；revert 0 → 空版本；expect-version 冲突零写", async () => {
  const { root, dir } = setup();
  try {
    await appendSoulVersion(dir, { id: "c1", text: "原则A", at: T1 });
    await appendSoulVersion(dir, { id: "c2", text: "原则B", at: T2 });
    assert.equal(loadSoulState(dir)!.version, 2);

    // 冲突：expect 99 → SOUL_VERSION_CONFLICT，且文件字节完全不变
    const activeBefore = readActiveRaw(dir);
    const historyBefore = readHistoryRaw(dir);
    await assert.rejects(
      revertSoulVersion(dir, 1, { expectVersion: 99 }),
      (err: { code?: string }) => err.code === "SOUL_VERSION_CONFLICT",
    );
    assert.equal(readActiveRaw(dir), activeBefore);
    assert.equal(readHistoryRaw(dir), historyBefore);

    // revert 到 v1 → 追加 v3
    const r3 = await revertSoulVersion(dir, 1, { expectVersion: 2, at: T3, reason: "改回" });
    assert.equal(r3.version, 3);
    assert.deepEqual(
      r3.entries.map((e) => e.text),
      ["原则A"],
    );
    const history = readSoulHistory(dir);
    assert.equal(history.length, 3);
    assert.equal(history[2]!.action, "revert");
    assert.equal(history[2]!.reverted_from, 1);
    assert.equal(history[2]!.reason, "改回");
    assert.deepEqual(
      history[0]!.entries.map((e) => e.text),
      ["原则A"],
    );
    assert.deepEqual(
      history[1]!.entries.map((e) => e.text),
      ["原则A", "原则B"],
    );

    // revert 到 0 → 追加 v4，空 entries
    const r4 = await revertSoulVersion(dir, 0, { expectVersion: 3, at: T4 });
    assert.equal(r4.version, 4);
    assert.deepEqual(r4.entries, []);
    assert.equal(readSoulHistory(dir).length, 4);
    assert.equal(loadSoulState(dir)!.entries.length, 0);
  } finally {
    rmrf(root);
  }
});

test("版本连续 1,2,3；history 跳号（1→3）拒绝；validateSoulState 拒绝 0 版本", async () => {
  const { root, dir } = setup();
  try {
    await appendSoulVersion(dir, { id: "c1", text: "A", at: T1 });
    await appendSoulVersion(dir, { id: "c2", text: "B", at: T2 });
    await appendSoulVersion(dir, { id: "c3", text: "C", at: T3 });
    assert.deepEqual(
      readSoulHistory(dir).map((r) => r.version),
      [1, 2, 3],
    );
    assert.equal(loadSoulState(dir)!.version, 3);

    assert.throws(
      () => validateSoulState({ schema: 1, version: 0, at: T1, entries: [] }),
      (err: { code?: string }) => err.code === "SOUL_STATE_INVALID",
    );

    const gap =
      [
        JSON.stringify({ schema: 1, version: 1, at: T1, entries: [], action: "accept", author: "user" }),
        JSON.stringify({ schema: 1, version: 3, at: T2, entries: [], action: "accept", author: "user" }),
      ].join("\n") + "\n";
    assert.throws(
      () => parseSoulHistory(gap),
      (err: { code?: string }) => err.code === "SOUL_STATE_INVALID",
    );
  } finally {
    rmrf(root);
  }
});

test("并发 append：不丢更新、无 tmp/lock 残留、版本=条数", async () => {
  const { root, dir } = setup();
  try {
    const inputs = Array.from({ length: 8 }, (_, i) => ({ id: `c${i}`, text: `原则${i}` }));
    await Promise.all(inputs.map((inp) => appendSoulVersion(dir, inp)));
    const state = loadSoulState(dir)!;
    assert.equal(state.version, 8);
    assert.equal(state.entries.length, 8);
    assert.equal(new Set(state.entries.map((e) => e.id)).size, 8);
    assert.equal(readSoulHistory(dir).length, 8);
    assert.deepEqual(tmpResidue(dir), []);
  } finally {
    rmrf(root);
  }
});

test("并发 revert：一胜一冲突，最终版本不丢更新", async () => {
  const { root, dir } = setup();
  try {
    await appendSoulVersion(dir, { id: "c1", text: "A", at: T1 });
    await appendSoulVersion(dir, { id: "c2", text: "B", at: T2 });
    const results = await Promise.allSettled([
      revertSoulVersion(dir, 0, { expectVersion: 2 }),
      revertSoulVersion(dir, 0, { expectVersion: 2 }),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled").length;
    const rejected = results.filter((r) => r.status === "rejected").length;
    assert.equal(fulfilled, 1);
    assert.equal(rejected, 1);
    const rej = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    assert.equal((rej.reason as { code: string }).code, "SOUL_VERSION_CONFLICT");
    assert.equal(loadSoulState(dir)!.version, 3);
    assert.deepEqual(loadSoulState(dir)!.entries, []);
    assert.deepEqual(tmpResidue(dir), []);
  } finally {
    rmrf(root);
  }
});

test("写失败（active 路径被目录占位）不产生 tmp 残留、历史不半截", async () => {
  const { root, dir } = setup();
  try {
    await appendSoulVersion(dir, { id: "c1", text: "A", at: T1 });
    const historyBefore = readHistoryRaw(dir);
    // 把 active.json 换成目录，让后续写入的 rename 失败
    fs.rmSync(path.join(dir, "soul", SOUL_ACTIVE_FILENAME));
    fs.mkdirSync(path.join(dir, "soul", SOUL_ACTIVE_FILENAME));
    await assert.rejects(appendSoulVersion(dir, { id: "c2", text: "B", at: T2 }));
    assert.equal(readHistoryRaw(dir), historyBefore);
    assert.deepEqual(tmpResidue(dir), []);
  } finally {
    rmrf(root);
  }
});

/* ------------------------------------------------------------------ */
/* S4 legacy migrate                                                   */
/* ------------------------------------------------------------------ */

/** 造一条 legacy soul md：`<!-- candidate <id> | accepted at <ISO> | evidence: N quotes (transcript) -->` + text。 */
function legacyMd(id: string, acceptedAt: string, text: string): string {
  return `<!-- candidate ${id} | accepted at ${acceptedAt} | evidence: 3 quotes (transcript) -->\n${text}\n`;
}

function readDirSoulFiles(dir: string): string[] {
  const p = path.join(dir, "soul");
  if (!fs.existsSync(p)) return [];
  return fs.readdirSync(p).sort();
}

test("migrate：合法+坏头混合 → v1 按 accepted_at 升序、坏文件跳过并 warning、旧 md 保留、history 1 行", async () => {
  const { root, dir } = setup();
  try {
    writeDirFile(dir, "soul/a.md", legacyMd("a", T2, "原则A"));
    writeDirFile(dir, "soul/b.md", legacyMd("b", T1, "原则B"));
    writeDirFile(dir, "soul/bad.md", "不是合法头部\n正文随便写\n");
    writeDirFile(dir, "soul/empty.md", legacyMd("empty", T3, "   \n  "));

    const result = await migrateLegacySoul(dir, { at: T4 });
    assert.equal(result.dryRun, false);
    assert.equal(result.skipped, 2);
    assert.equal(result.warnings.length, 2);
    assert.deepEqual(
      result.entries.map((e) => e.id),
      ["b", "a"], // accepted_at 升序：T1(b) 在前
    );
    assert.deepEqual(
      result.entries.map((e) => e.text),
      ["原则B", "原则A"],
    );
    assert.ok(result.entries.every((e) => e.source === "legacy"));
    assert.equal(result.entries[0]!.candidate_id, "b");

    // 生成了 v1，history 恰好 1 行
    const state = loadSoulState(dir)!;
    assert.equal(state.version, 1);
    assert.deepEqual(state.entries.map((e) => e.id), ["b", "a"]);
    const history = readSoulHistory(dir);
    assert.equal(history.length, 1);
    assert.equal(history[0]!.action, "migrate");
    assert.equal(history[0]!.author, "legacy");
    assert.equal(history[0]!.version, 1);

    // 旧 md 全部保留
    assert.deepEqual(readDirSoulFiles(dir), [
      "a.md", "b.md", "bad.md", "empty.md",
      SOUL_ACTIVE_FILENAME, SOUL_HISTORY_FILENAME,
    ].sort());
    assert.deepEqual(tmpResidue(dir), []);
  } finally {
    rmrf(root);
  }
});

test("migrate dry-run 零写：不产生 active/history、返回 entries 与 warnings", async () => {
  const { root, dir } = setup();
  try {
    writeDirFile(dir, "soul/a.md", legacyMd("a", T1, "原则A"));
    writeDirFile(dir, "soul/bad.md", "坏头\n");
    const result = await migrateLegacySoul(dir, { dryRun: true });
    assert.equal(result.dryRun, true);
    assert.equal(result.state, null);
    assert.deepEqual(result.entries.map((e) => e.id), ["a"]);
    assert.equal(result.skipped, 1);
    assert.ok(!fs.existsSync(path.join(dir, "soul", SOUL_ACTIVE_FILENAME)));
    assert.ok(!fs.existsSync(path.join(dir, "soul", SOUL_HISTORY_FILENAME)));
  } finally {
    rmrf(root);
  }
});

test("migrate 之后再 migrate → 幂等 no-op，不写新版本", async () => {
  const { root, dir } = setup();
  try {
    writeDirFile(dir, "soul/a.md", legacyMd("a", T1, "原则A"));
    await migrateLegacySoul(dir, { at: T2 });
    const before = fs.readFileSync(path.join(dir, "soul", SOUL_ACTIVE_FILENAME), "utf8");
    const again = await migrateLegacySoul(dir, { at: T3 });
    assert.equal(again.unchanged, true);
    assert.deepEqual(again.entries, []);
    assert.equal(again.state?.version, 1);
    assert.equal(fs.readFileSync(path.join(dir, "soul", SOUL_ACTIVE_FILENAME), "utf8"), before);
    assert.equal(readSoulHistory(dir).length, 1);
    const dryAgain = await migrateLegacySoul(dir, { dryRun: true });
    assert.equal(dryAgain.unchanged, true);
    assert.deepEqual(dryAgain.entries, []);
  } finally {
    rmrf(root);
  }
});

test("migrate 已有 active：只追加缺失 legacy 条目为新版本，按 id/candidate_id 去重", async () => {
  const { root, dir } = setup();
  try {
    writeDirFile(dir, "soul/a.md", legacyMd("a", T1, "原则A"));
    await migrateLegacySoul(dir, { at: T2 });
    writeDirFile(dir, "soul/b.md", legacyMd("b", T3, "原则B"));
    writeDirFile(dir, "soul/a-copy.md", legacyMd("a", T2, "重复A"));
    const second = await migrateLegacySoul(dir, { at: T4 });
    assert.notEqual(second.unchanged, true);
    assert.deepEqual(second.entries.map((e) => e.id), ["b"]);
    assert.deepEqual(loadSoulState(dir)!.entries.map((e) => e.id), ["a", "b"]);
    assert.equal(loadSoulState(dir)!.version, 2);
    const history = readSoulHistory(dir);
    assert.equal(history.length, 2);
    assert.equal(history[1]!.action, "migrate");
    assert.equal(history[1]!.author, "legacy");
    assert.deepEqual(history[1]!.entries.map((e) => e.id), ["a", "b"]);

    // A new accepted candidate already owns candidate_id "c": a same-candidate
    // legacy file must not be appended by the next migration.
    await appendSoulVersion(dir, {
      id: "c-accepted",
      text: "原则C（已接受）",
      candidate_id: "c",
      at: "2026-12-18T00:05:00.000Z",
    });
    writeDirFile(dir, "soul/c-legacy.md", legacyMd("c", T4, "原则C（旧）"));
    const third = await migrateLegacySoul(dir, { at: "2026-12-18T00:06:00.000Z" });
    assert.equal(third.unchanged, true);
    assert.deepEqual(third.entries, []);
    assert.equal(loadSoulState(dir)!.version, 3);
    assert.equal(readSoulHistory(dir).length, 3);
  } finally {
    rmrf(root);
  }
});

test("migrate 无 legacy md 文件 → INVALID_ARGS", async () => {
  const { root, dir } = setup();
  try {
    await assert.rejects(
      migrateLegacySoul(dir),
      (err: { code?: string }) => err.code === "INVALID_ARGS",
    );
  } finally {
    rmrf(root);
  }
});

test("migrate 已有版本但 soul 文件损坏时抛错且零写，dry-run 同样抛错", async () => {
  const { root, dir } = setup();
  try {
    writeDirFile(dir, "soul/a.md", legacyMd("a", T1, "原则A"));
    await migrateLegacySoul(dir, { at: T2 });
    writeDirFile(dir, "soul/b.md", legacyMd("b", T3, "原则B"));
    writeDirFile(dir, "soul/active.json", "{ not json");
    const activeBefore = readActiveRaw(dir);
    const historyBefore = readHistoryRaw(dir);
    await assert.rejects(
      () => migrateLegacySoul(dir, { at: T4 }),
      (err: { code?: string }) => err.code === "SOUL_STATE_INVALID"
    );
    await assert.rejects(
      () => migrateLegacySoul(dir, { dryRun: true }),
      (err: { code?: string }) => err.code === "SOUL_STATE_INVALID"
    );
    assert.equal(readActiveRaw(dir), activeBefore);
    assert.equal(readHistoryRaw(dir), historyBefore);
  } finally {
    rmrf(root);
  }
});

test("migrate 坏时间/空正文/非法文件名各自跳过并 warning，绝不猜字", async () => {
  const { root, dir } = setup();
  try {
    writeDirFile(dir, "soul/ok.md", legacyMd("ok", T1, "原则OK"));
    writeDirFile(dir, "soul/badtime.md", legacyMd("badtime", "not-a-date", "正文"));
    // 正文为空（只有空白）
    writeDirFile(dir, "soul/blank.md", legacyMd("blank", T2, ""));
    const result = await migrateLegacySoul(dir, { at: T3 });
    assert.deepEqual(result.entries.map((e) => e.id), ["ok"]);
    assert.equal(result.skipped, 2);
    assert.ok(result.warnings.some((w) => w.includes("badtime") && w.includes("时间非法")));
    assert.ok(result.warnings.some((w) => w.includes("blank") && w.includes("正文为空")));
    // 坏文件没有被猜成 entry
    assert.ok(!result.entries.some((e) => e.id === "badtime" || e.id === "blank"));
  } finally {
    rmrf(root);
  }
});

test("migrate 全部 legacy 文件都无法解析（无已有版本）→ 抛 INVALID_ARGS、不落盘、message 含头格式与跳过原因", async () => {
  const { root, dir } = setup();
  try {
    writeDirFile(dir, "soul/bad1.md", "不是合法头部\n正文\n");
    writeDirFile(dir, "soul/bad2.md", legacyMd("bad2", "not-a-date", "正文"));
    await assert.rejects(
      () => migrateLegacySoul(dir, { at: T1 }),
      (err: { code?: string; message?: string }) =>
        err.code === "INVALID_ARGS" &&
        (err.message ?? "").includes(LEGACY_SOUL_HEADER_FORMAT) &&
        (err.message ?? "").includes("跳过原因"),
    );
    // 未创建空 v1，旧 md 保留
    assert.ok(!fs.existsSync(path.join(dir, "soul", SOUL_ACTIVE_FILENAME)));
    assert.ok(!fs.existsSync(path.join(dir, "soul", SOUL_HISTORY_FILENAME)));
    assert.ok(fs.existsSync(path.join(dir, "soul", "bad1.md")));
    assert.ok(fs.existsSync(path.join(dir, "soul", "bad2.md")));
  } finally {
    rmrf(root);
  }
});

test("migrate dry-run 全部无法解析 → 同样抛错且不落盘", async () => {
  const { root, dir } = setup();
  try {
    writeDirFile(dir, "soul/bad.md", "坏头\n");
    await assert.rejects(
      () => migrateLegacySoul(dir, { dryRun: true }),
      (err: { code?: string; message?: string }) =>
        err.code === "INVALID_ARGS" && (err.message ?? "").includes(LEGACY_SOUL_HEADER_FORMAT),
    );
    assert.ok(!fs.existsSync(path.join(dir, "soul", SOUL_ACTIVE_FILENAME)));
    assert.ok(!fs.existsSync(path.join(dir, "soul", SOUL_HISTORY_FILENAME)));
  } finally {
    rmrf(root);
  }
});

// ---------------------------------------------------------------------------
// writeSoulVersion
// ---------------------------------------------------------------------------

test("writeSoulVersion：空灵魂写第一条 → v1/action=edit，active/history/loadSoulState 一致", async () => {
  const { root, dir } = setup();
  try {
    const state = await writeSoulVersion(dir, {
      expectVersion: 0,
      entries: [{ id: "se-1", text: "不确定时先说不确定。", added_at: T1, source: "user" }],
      at: T1,
    });
    assert.equal(state.version, 1);
    assert.equal(state.entries.length, 1);
    assert.equal(state.entries[0]!.id, "se-1");
    assert.equal(state.entries[0]!.text, "不确定时先说不确定。");
    assert.equal(state.entries[0]!.source, "user");
    assert.equal(state.entries[0]!.added_at, T1);

    assert.deepEqual(readSoulState(dir).state, state);
    const history = readSoulHistory(dir);
    assert.equal(history.length, 1);
    assert.equal(history[0]!.version, 1);
    assert.equal(history[0]!.action, "edit");
    assert.equal(history[0]!.author, "user");
    assert.deepEqual(loadSoulState(dir), state);
  } finally {
    rmrf(root);
  }
});

test("writeSoulVersion：编辑后 v2 文本变、id 保留，历史追加不删旧版", async () => {
  const { root, dir } = setup();
  try {
    await writeSoulVersion(dir, {
      expectVersion: 0,
      entries: [{ id: "se-1", text: "原文", added_at: T1, source: "user" }],
      at: T1,
    });
    const s2 = await writeSoulVersion(dir, {
      expectVersion: 1,
      entries: [{ id: "se-1", text: "改后文", added_at: T1, source: "user" }],
      at: T2,
      reason: "润色",
    });
    assert.equal(s2.version, 2);
    assert.equal(s2.entries.length, 1);
    assert.equal(s2.entries[0]!.id, "se-1");
    assert.equal(s2.entries[0]!.text, "改后文");
    const history = readSoulHistory(dir);
    assert.equal(history.length, 2);
    assert.equal(history[1]!.action, "edit");
    assert.equal(history[1]!.reason, "润色");
    assert.equal(history[0]!.entries[0]!.text, "原文"); // 旧版还在
    assert.deepEqual(loadSoulState(dir), s2);
  } finally {
    rmrf(root);
  }
});

test("writeSoulVersion：清空生成空新版本，历史不删", async () => {
  const { root, dir } = setup();
  try {
    await writeSoulVersion(dir, {
      expectVersion: 0,
      entries: [
        { id: "se-1", text: "A", added_at: T1, source: "user" },
        { id: "se-2", text: "B", added_at: T1, source: "user" },
      ],
      at: T1,
    });
    const s2 = await writeSoulVersion(dir, { expectVersion: 1, entries: [], at: T2, reason: "清空" });
    assert.equal(s2.version, 2);
    assert.deepEqual(s2.entries, []);
    const history = readSoulHistory(dir);
    assert.equal(history.length, 2);
    assert.equal(history[0]!.entries.length, 2); // 旧版 2 条仍在
    assert.deepEqual(loadSoulState(dir), s2);
  } finally {
    rmrf(root);
  }
});

test("writeSoulVersion：相同 entries no-op，返回当前版本且不新增历史", async () => {
  const { root, dir } = setup();
  try {
    const s1 = await writeSoulVersion(dir, {
      expectVersion: 0,
      entries: [{ id: "se-1", text: "A", added_at: T1, source: "user" }],
      at: T1,
    });
    const s2 = await writeSoulVersion(dir, {
      expectVersion: 1,
      entries: [{ id: "se-1", text: "A", added_at: T1, source: "user" }],
      at: T2,
    });
    assert.equal(s2.version, 1);
    assert.deepEqual(s2, s1);
    assert.equal(readSoulHistory(dir).length, 1);
    assert.deepEqual(tmpResidue(dir), []);
  } finally {
    rmrf(root);
  }
});

test("writeSoulVersion：expectVersion 冲突 → SOUL_VERSION_CONFLICT 且不写", async () => {
  const { root, dir } = setup();
  try {
    await writeSoulVersion(dir, {
      expectVersion: 0,
      entries: [{ id: "se-1", text: "A", added_at: T1, source: "user" }],
      at: T1,
    });
    const activeBefore = readActiveRaw(dir);
    const historyBefore = readHistoryRaw(dir);
    await assert.rejects(
      () =>
        writeSoulVersion(dir, {
          expectVersion: 0,
          entries: [{ id: "se-2", text: "B", added_at: T2, source: "user" }],
          at: T2,
        }),
      (err: { code?: string }) => err.code === "SOUL_VERSION_CONFLICT",
    );
    assert.equal(readActiveRaw(dir), activeBefore);
    assert.equal(readHistoryRaw(dir), historyBefore);
  } finally {
    rmrf(root);
  }
});

test("parseSoulHistory 接受 action=edit（含可选 reason）", () => {
  const lines =
    [
      JSON.stringify({ schema: 1, version: 1, at: T1, entries: [], action: "edit", author: "user" }),
      JSON.stringify({ schema: 1, version: 2, at: T2, entries: [], action: "edit", author: "user", reason: "改" }),
    ].join("\n") + "\n";
  const parsed = parseSoulHistory(lines);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]!.action, "edit");
  assert.equal(parsed[1]!.action, "edit");
  assert.equal(parsed[1]!.reason, "改");
});
