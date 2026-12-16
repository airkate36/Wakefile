import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  makeTempDir,
  rmrf,
  makeIdentityDir,
  writeIdentity,
  writeFile,
} from "./helpers.js";
import { loadIdentity } from "../src/identity.js";
import { loadPersona } from "../src/persona.js";
import {
  listPersonaPacks,
  loadPersonaPack,
  validatePersonaPackManifest,
} from "../src/persona-pack.js";
import { exportIdentity } from "../src/export.js";
import { importIdentity } from "../src/import.js";
import { AgentIdentityError } from "../src/errors.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));

function runCli(
  home: string,
  args: string[]
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, AGENT_IDENTITY_HOME: home },
    encoding: "utf8",
    timeout: 30000,
  });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

/** Build an identity home under the OS temp dir; caller removes it with rmrf. */
function setup(overrides: Record<string, unknown> = {}): {
  home: string;
  dir: string;
  now: () => number;
} {
  const home = makeTempDir("ai-d2-");
  const dir = makeIdentityDir(home, "identities");
  const idDir = path.join(dir, "nova");
  fs.mkdirSync(idDir, { recursive: true });
  writeIdentity(idDir, { id: "nova", ...overrides });
  return { home, dir: idDir, now: () => Date.now() };
}

function writePack(
  dir: string,
  slug: string,
  manifest: Record<string, unknown>,
  files: Record<string, string | Buffer> = {}
): string {
  const packDir = path.join(dir, "persona-packs", slug);
  fs.mkdirSync(packDir, { recursive: true });
  writeFile(path.join(packDir, "pack.json"), JSON.stringify(manifest, null, 2));
  for (const [name, content] of Object.entries(files)) {
    const abs = path.join(packDir, name);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (Buffer.isBuffer(content)) fs.writeFileSync(abs, content);
    else writeFile(abs, content);
  }
  return packDir;
}

function hasCode(code: string) {
  return (err: unknown): boolean =>
    err instanceof AgentIdentityError && err.code === code;
}

/** Snapshot relative paths + contents + mtimes of every file under `root`. */
function snapshot(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string): void => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else {
        const st = fs.statSync(full);
        out.set(path.relative(root, full), `${fs.readFileSync(full, "utf8")}|${st.mtimeMs}`);
      }
    }
  };
  walk(root);
  return out;
}

// ---------------------------------------------------------------------------
// default pack / legacy compatibility
// ---------------------------------------------------------------------------

test("D2 default：老身份无 persona-packs 时 list 只返回 default，文本与 loadPersona 完全一致", (t) => {
  const { home, dir } = setup();
  t.after(() => rmrf(home));
  writeFile(path.join(dir, "persona", "10-tone.md"), "TONE  \n");
  writeFile(path.join(dir, "persona", "00-base.md"), "BASE");
  const cfg = loadIdentity(dir);
  const legacy = loadPersona(dir, cfg.persona);
  const pack = loadPersonaPack(dir, cfg, "default");
  assert.equal(pack.text, legacy.text);
  assert.equal(pack.text, "BASE\nTONE");
  assert.deepEqual(pack.sources, legacy.sources);
  assert.deepEqual(pack.warnings, legacy.warnings);
  assert.equal(pack.isDefault, true);
  assert.equal(pack.chars, Array.from(pack.text).length);

  const list = listPersonaPacks(dir, cfg);
  assert.equal(list.length, 1);
  assert.deepEqual(
    { slug: list[0]!.slug, isDefault: list[0]!.isDefault, blocks: list[0]!.blocks },
    { slug: "default", isDefault: true, blocks: ["persona/00-base.md", "persona/10-tone.md"] }
  );
});

test("D2 default：显式 identity.persona 数组仍按老规则（顺序 + 未引用 warning）", (t) => {
  const { home, dir } = setup({ persona: ["persona/10-tone.md", "persona/00-base.md"] });
  t.after(() => rmrf(home));
  writeFile(path.join(dir, "persona", "10-tone.md"), "TONE");
  writeFile(path.join(dir, "persona", "00-base.md"), "BASE");
  writeFile(path.join(dir, "persona", "20-extra.md"), "EXTRA");
  const cfg = loadIdentity(dir);
  const legacy = loadPersona(dir, cfg.persona);
  const pack = loadPersonaPack(dir, cfg, "default");
  assert.equal(pack.text, "TONE\nBASE");
  assert.equal(pack.text, legacy.text);
  assert.ok(pack.warnings.some((w) => w.includes("PERSONA_UNREFERENCED_FILES")));
  assert.ok(legacy.warnings.some((w) => w.includes("PERSONA_UNREFERENCED_FILES")));
  assert.deepEqual(pack.sources, ["persona/10-tone.md", "persona/00-base.md"]);
});

test("D2 default：persona: [] 与空身份都得空文本", (t) => {
  const a = setup({ persona: [] });
  t.after(() => rmrf(a.home));
  writeFile(path.join(a.dir, "persona", "00-base.md"), "BASE");
  const cfgA = loadIdentity(a.dir);
  assert.equal(loadPersonaPack(a.dir, cfgA, "default").text, "");
  assert.equal(loadPersonaPack(a.dir, cfgA, "default").chars, 0);
  // Default keeps loadPersona's warnings verbatim (explicit [] + an on-disk persona/ file).
  assert.deepEqual(
    loadPersonaPack(a.dir, cfgA, "default").warnings,
    loadPersona(a.dir, cfgA.persona).warnings
  );
  assert.ok(loadPersonaPack(a.dir, cfgA, "default").warnings[0]!.includes("PERSONA_UNREFERENCED_FILES"));

  const b = setup();
  t.after(() => rmrf(b.home));
  const cfgB = loadIdentity(b.dir);
  const p = loadPersonaPack(b.dir, cfgB, "default");
  assert.equal(p.text, "");
  assert.deepEqual(p.sources, []);
});

// ---------------------------------------------------------------------------
// new packs: assembly + list
// ---------------------------------------------------------------------------

test("D2 新包：按 manifest 顺序拼装（不按文件名、不收集未列出 .md），\\n 连接并 trimEnd", (t) => {
  const { home, dir } = setup();
  t.after(() => rmrf(home));
  writeFile(path.join(dir, "persona", "00-base.md"), "LEGACY");
  writePack(
    dir,
    "concise",
    {
      schema: 1,
      slug: "concise",
      name: "简洁",
      description: "短句、少铺垫",
      blocks: ["10-second.md", "00-first.md"],
    },
    {
      "10-second.md": "SECOND\n\n",
      "00-first.md": "FIRST   \n\n",
      "99-orphan.md": "NOT LISTED",
    }
  );
  const cfg = loadIdentity(dir);
  const pack = loadPersonaPack(dir, cfg, "concise");
  // Blocks are joined with "\n" verbatim (inner whitespace kept), only the end is trimmed.
  assert.equal(pack.text, "SECOND\n\n\nFIRST");
  assert.equal(pack.isDefault, false);
  assert.deepEqual(pack.blocks, ["10-second.md", "00-first.md"]);
  assert.deepEqual(pack.sources, [
    "persona-packs/concise/10-second.md",
    "persona-packs/concise/00-first.md",
  ]);
  assert.deepEqual(pack.warnings, []);
  assert.equal(pack.chars, Array.from("SECOND\n\n\nFIRST").length);
  const list = listPersonaPacks(dir, cfg);
  assert.deepEqual(
    list.map((p) => p.slug),
    ["default", "concise"]
  );
  assert.equal(list[0]!.isDefault, true);
  assert.equal(list[1]!.isDefault, false);
  assert.equal(list[1]!.name, "简洁");
  assert.equal(list[1]!.description, "短句、少铺垫");
  assert.deepEqual(list[1]!.blocks, ["10-second.md", "00-first.md"]);

  // plain "A" + "\n" + "B": exact single newline join
  writePack(dir, "pair", { schema: 1, slug: "pair", name: "Pair", blocks: ["a.md", "b.md"] }, { "a.md": "A", "b.md": "B" });
  assert.equal(loadPersonaPack(dir, cfg, "pair").text, "A\nB");
});

test("D2 新包：嵌套相对路径 .md 块允许，sources 为身份相对 posix 路径", (t) => {
  const { home, dir } = setup();
  t.after(() => rmrf(home));
  writePack(
    dir,
    "nested",
    { schema: 1, slug: "nested", name: "N", blocks: ["./parts/a.md", "parts\\b.md"] },
    { "parts/a.md": "A", "parts/b.md": "B" }
  );
  const cfg = loadIdentity(dir);
  const pack = loadPersonaPack(dir, cfg, "nested");
  assert.equal(pack.text, "A\nB");
  assert.deepEqual(pack.sources, [
    "persona-packs/nested/parts/a.md",
    "persona-packs/nested/parts/b.md",
  ]);
});

test("D2 list：default 在前，其余按 slug 字典序；空 persona-packs 目录只有 default", (t) => {
  const { home, dir } = setup();
  t.after(() => rmrf(home));
  for (const slug of ["zeta", "alpha", "mid"]) {
    writePack(dir, slug, { schema: 1, slug, name: slug, blocks: ["a.md"] }, { "a.md": slug });
  }
  fs.mkdirSync(path.join(dir, "persona-packs", "empty"), { recursive: true });
  fs.writeFileSync(path.join(dir, "persona-packs", "note.txt"), "not a pack dir");
  const cfg = loadIdentity(dir);
  assert.throws(
    () => listPersonaPacks(dir, cfg),
    (err: unknown) =>
      err instanceof AgentIdentityError &&
      err.code === "SCHEMA_INVALID" &&
      /empty/.test(err.message) &&
      /pack\.json/.test(err.message)
  );

  // A valid directory listing without the broken one
  fs.rmSync(path.join(dir, "persona-packs", "empty"), { recursive: true });
  const list = listPersonaPacks(dir, cfg);
  assert.deepEqual(
    list.map((p) => p.slug),
    ["default", "alpha", "mid", "zeta"]
  );
  assert.equal(list[0]!.isDefault, true);
  assert.ok(list.slice(1).every((p) => p.isDefault === false));
});

// ---------------------------------------------------------------------------
// validation failures
// ---------------------------------------------------------------------------

test("D2 校验：缺 pack.json / 非 JSON / 非 UTF-8 manifest 报错并指出 slug", (t) => {
  const { home, dir } = setup();
  t.after(() => rmrf(home));
  const cfg = loadIdentity(dir);
  fs.mkdirSync(path.join(dir, "persona-packs", "missing"), { recursive: true });
  assert.throws(
    () => loadPersonaPack(dir, cfg, "missing"),
    (err: unknown) => hasCode("SCHEMA_INVALID")(err) && /missing/.test((err as Error).message) && /pack\.json/.test((err as Error).message)
  );
  assert.throws(
    () => listPersonaPacks(dir, cfg),
    (err: unknown) => hasCode("SCHEMA_INVALID")(err) && /missing/.test((err as Error).message)
  );

  const bad = path.join(dir, "persona-packs", "badjson");
  fs.mkdirSync(bad, { recursive: true });
  fs.writeFileSync(path.join(bad, "pack.json"), "{not json");
  assert.throws(
    () => loadPersonaPack(dir, cfg, "badjson"),
    (err: unknown) => hasCode("SCHEMA_INVALID")(err) && /badjson/.test((err as Error).message)
  );
  fs.writeFileSync(path.join(bad, "pack.json"), Buffer.from([0x7b, 0xff, 0xfe, 0x7d]));
  assert.throws(
    () => loadPersonaPack(dir, cfg, "badjson"),
    (err: unknown) => hasCode("SCHEMA_INVALID")(err) && /badjson/.test((err as Error).message) && /UTF-8/.test((err as Error).message)
  );
});

test("D2 校验：schema 错 / slug 不匹配 / 空 blocks / 类型错 / 非对象都拒绝", (t) => {
  const { home, dir } = setup();
  t.after(() => rmrf(home));
  const cfg = loadIdentity(dir);
  const base = { schema: 1, slug: "p", name: "P", blocks: ["a.md"] };
  const cases: Array<[string, Record<string, unknown>]> = [
    ["schema0", { ...base, slug: "schema0", schema: 0 }],
    ["schemastr", { ...base, slug: "schemastr", schema: "1" }],
    ["slugmismatch", { ...base, slug: "other" }],
    ["noslug", (({ slug: _s, ...r }) => r)(base) as Record<string, unknown>],
    ["badslug", { ...base, slug: "Bad_Slug" }],
    ["noname", (({ name: _n, ...r }) => r)(base) as Record<string, unknown>],
    ["blankname", { ...base, slug: "blankname", name: "   " }],
    ["namenum", { ...base, slug: "namenum", name: 3 }],
    ["descnum", { ...base, slug: "descnum", description: 5 }],
    ["blocksmissing", { schema: 1, slug: "blocksmissing", name: "P" }],
    ["blocksempty", { ...base, slug: "blocksempty", blocks: [] }],
    ["blocksstr", { ...base, slug: "blocksstr", blocks: "a.md" }],
    ["blocknum", { ...base, slug: "blocknum", blocks: [1] }],
    ["blockblank", { ...base, slug: "blockblank", blocks: ["a.md", "  "] }],
  ];
  for (const [slug, manifest] of cases) {
    // write raw (validatePersonaPackManifest may reject before writePack)
    const packDir = path.join(dir, "persona-packs", slug);
    fs.mkdirSync(packDir, { recursive: true });
    fs.writeFileSync(path.join(packDir, "pack.json"), JSON.stringify(manifest));
    writeFile(path.join(packDir, "a.md"), "A");
    assert.throws(
      () => loadPersonaPack(dir, cfg, slug),
      (err: unknown) => hasCode("SCHEMA_INVALID")(err) && (err as Error).message.includes(slug),
      `case ${slug} should fail with its slug in the message`
    );
  }
  // manifest non-object
  assert.throws(() => validatePersonaPackManifest([], "x"), hasCode("SCHEMA_INVALID"));
  assert.throws(() => validatePersonaPackManifest(null, "x"), hasCode("SCHEMA_INVALID"));
  assert.throws(() => validatePersonaPackManifest("x", "x"), hasCode("SCHEMA_INVALID"));
});

test("D2 校验：未知顶层字段被忽略（向前兼容），description 可缺省", (t) => {
  const { home, dir } = setup();
  t.after(() => rmrf(home));
  writePack(
    dir,
    "future",
    { schema: 1, slug: "future", name: "F", blocks: ["a.md"], future_field: { x: 1 }, icon: "x" },
    { "a.md": "FUTURE" }
  );
  const cfg = loadIdentity(dir);
  const pack = loadPersonaPack(dir, cfg, "future");
  assert.equal(pack.text, "FUTURE");
  assert.equal(pack.description, "");
  const m = validatePersonaPackManifest(
    { schema: 1, slug: "s", name: "N", blocks: ["a.md"], extra: true },
    "s"
  );
  assert.deepEqual(m, { schema: 1, slug: "s", name: "N", blocks: ["a.md"] });
});

test("D2 校验：缺 block 报错并指出 slug 与文件名", (t) => {
  const { home, dir } = setup();
  t.after(() => rmrf(home));
  writePack(
    dir,
    "holey",
    { schema: 1, slug: "holey", name: "H", blocks: ["a.md", "nope.md"] },
    { "a.md": "A" }
  );
  const cfg = loadIdentity(dir);
  assert.throws(
    () => loadPersonaPack(dir, cfg, "holey"),
    (err: unknown) =>
      hasCode("SCHEMA_INVALID")(err) &&
      /holey/.test((err as Error).message) &&
      /nope\.md/.test((err as Error).message)
  );
  assert.throws(() => listPersonaPacks(dir, cfg), hasCode("SCHEMA_INVALID"));
});

test("D2 校验：块路径逃逸（绝对/.. /盘符/反斜杠）与非 .md 被拒", (t) => {
  const { home, dir } = setup();
  t.after(() => rmrf(home));
  writeFile(path.join(dir, "outside.md"), "OUTSIDE");
  writePack(dir, "ok", { schema: 1, slug: "ok", name: "OK", blocks: ["a.md"] }, { "a.md": "OK" });
  const cfg = loadIdentity(dir);

  const badPaths: Array<[string, string, string]> = [
    ["dotdot", "../outside.md", "PATH_OUTSIDE_IDENTITY"],
    ["dotdot2", "sub/../../../outside.md", "PATH_OUTSIDE_IDENTITY"],
    ["abs", path.resolve(dir, "outside.md"), "PATH_OUTSIDE_IDENTITY"],
    ["abswin", "C:\\Windows\\win.ini", "PATH_OUTSIDE_IDENTITY"],
    ["backslashDotdot", "..\\..\\outside.md", "PATH_OUTSIDE_IDENTITY"],
    ["slashdotdot", "a/../../outside.md", "PATH_OUTSIDE_IDENTITY"],
    ["empty", "", "SCHEMA_INVALID"],
    ["nonMd", "a.txt", "SCHEMA_INVALID"],
    ["subdotdot", "sub/../../x.md", "PATH_OUTSIDE_IDENTITY"],
    ["novelk", "novelk", "SCHEMA_INVALID"],
  ];
  for (const [slug0, bad, code] of badPaths) {
    // "novelk": a non-.md path that exists as a file (must still be rejected)
    const slug = slug0.toLowerCase();
    if (slug === "nonmd") {
      writePack(dir, "nonmd", { schema: 1, slug: "nonmd", name: "B", blocks: ["a.txt"] }, { "a.txt": "TXT" });
      assert.throws(
        () => loadPersonaPack(dir, cfg, "nonmd"),
        (err: unknown) => hasCode("SCHEMA_INVALID")(err) && /nonmd/.test((err as Error).message)
      );
      continue;
    }
    if (slug === "novelk") {
      writePack(dir, "novelk", { schema: 1, slug: "novelk", name: "B", blocks: ["not-md"] }, { "not-md": "X" });
      assert.throws(
        () => loadPersonaPack(dir, cfg, "novelk"),
        (err: unknown) => hasCode("SCHEMA_INVALID")(err) && /novelk/.test((err as Error).message)
      );
      continue;
    }
    const packDir = path.join(dir, "persona-packs", slug);
    fs.mkdirSync(packDir, { recursive: true });
    fs.writeFileSync(
      path.join(packDir, "pack.json"),
      JSON.stringify({ schema: 1, slug, name: "B", blocks: [bad] })
    );
    assert.throws(
      () => loadPersonaPack(dir, cfg, slug),
      (err: unknown) =>
        err instanceof AgentIdentityError &&
        err.code === code &&
        (err as Error).message.includes(slug),
      `case ${slug} (${bad})`
    );
  }
  // Sanity: the ok pack still loads and escape target untouched
  assert.equal(loadPersonaPack(dir, cfg, "ok").text, "OK");
  assert.equal(fs.readFileSync(path.join(dir, "outside.md"), "utf8"), "OUTSIDE");
});

test("D2 校验：符号链接逃逸（块文件/包目录/persona-packs 目录）被拒（无法建链则 skip）", (t) => {
  const { home, dir } = setup();
  t.after(() => rmrf(home));
  const cfg = loadIdentity(dir);
  const secret = path.join(home, "secret.md");
  fs.writeFileSync(secret, "SECRET");
  let canLink = true;
  try {
    fs.symlinkSync(secret, path.join(home, "probe-link.md"));
  } catch {
    canLink = false;
  }
  if (!canLink) {
    t.skip("无法创建符号链接（权限受限）");
    return;
  }

  // (a) block inside a valid-looking pack dir is a symlink pointing outside
  const p1 = writePack(
    dir,
    "escape",
    { schema: 1, slug: "escape", name: "E", blocks: ["a.md", "link.md"] },
    { "a.md": "A" }
  );
  fs.symlinkSync(secret, path.join(p1, "link.md"));
  assert.throws(
    () => loadPersonaPack(dir, cfg, "escape"),
    (err: unknown) => hasCode("PATH_OUTSIDE_IDENTITY")(err) && /escape/.test((err as Error).message) && !/SECRET/.test((err as Error).message)
  );
  assert.throws(() => listPersonaPacks(dir, cfg), hasCode("PATH_OUTSIDE_IDENTITY"));

  // (b) symlinked pack directory
  fs.symlinkSync(path.join(home), path.join(dir, "persona-packs", "linked"));
  assert.throws(
    () => loadPersonaPack(dir, cfg, "linked"),
    (err: unknown) => hasCode("PATH_OUTSIDE_IDENTITY")(err) && /linked/.test((err as Error).message)
  );
  assert.throws(() => listPersonaPacks(dir, cfg), hasCode("PATH_OUTSIDE_IDENTITY"));

  // (c) symlinked persona-packs dir
  const c = setup();
  t.after(() => rmrf(c.home));
  const cfgC = loadIdentity(c.dir);
  const realPacks = path.join(c.home, "real-packs");
  fs.mkdirSync(path.join(realPacks, "x"), { recursive: true });
  fs.writeFileSync(
    path.join(realPacks, "x", "pack.json"),
    JSON.stringify({ schema: 1, slug: "x", name: "X", blocks: ["a.md"] })
  );
  fs.writeFileSync(path.join(realPacks, "x", "a.md"), "X");
  fs.symlinkSync(realPacks, path.join(c.dir, "persona-packs"));
  assert.throws(
    () => loadPersonaPack(c.dir, cfgC, "x"),
    hasCode("PATH_OUTSIDE_IDENTITY")
  );
  assert.throws(() => listPersonaPacks(c.dir, cfgC), hasCode("PATH_OUTSIDE_IDENTITY"));
});

test("D2 校验：非法 UTF-8 块 / 空块 / 全空白块边界", (t) => {
  const { home, dir } = setup();
  t.after(() => rmrf(home));
  const cfg = loadIdentity(dir);

  writePack(
    dir,
    "badutf8",
    { schema: 1, slug: "badutf8", name: "U", blocks: ["a.md"] },
    { "a.md": Buffer.from([0x41, 0xc3, 0x28, 0x42]) }
  );
  assert.throws(
    () => loadPersonaPack(dir, cfg, "badutf8"),
    (err: unknown) => hasCode("SCHEMA_INVALID")(err) && /badutf8/.test((err as Error).message) && /UTF-8/.test((err as Error).message)
  );

  // empty file is allowed as an (empty) block; assembly still joins with \n
  writePack(
    dir,
    "emptyblock",
    { schema: 1, slug: "emptyblock", name: "E", blocks: ["a.md", "empty.md", "b.md"] },
    { "a.md": "A", "empty.md": "", "b.md": "B" }
  );
  const p = loadPersonaPack(dir, cfg, "emptyblock");
  assert.equal(p.text, "A\n\nB");
  assert.equal(p.sources.length, 3);
  assert.equal(p.chars, 4);

  // a pack of only whitespace yields "" (trimEnd), still listed/valid
  writePack(
    dir,
    "blank",
    { schema: 1, slug: "blank", name: "W", blocks: ["w.md"] },
    { "w.md": "  \n \t\n" }
  );
  assert.equal(loadPersonaPack(dir, cfg, "blank").text, "");
  assert.equal(loadPersonaPack(dir, cfg, "blank").chars, 0);

  // block that is a directory is rejected
  why_dir_block: {
    const pdir = writePack(dir, "dirblock", { schema: 1, slug: "dirblock", name: "D", blocks: ["d.md"] });
    fs.mkdirSync(path.join(pdir, "d.md"));
    assert.throws(
      () => loadPersonaPack(dir, cfg, "dirblock"),
      (err: unknown) => hasCode("SCHEMA_INVALID")(err) && /dirblock/.test((err as Error).message)
    );
  }
});

test("D2 保留 slug：persona-packs/default/ 视为冲突，list 与 preview(default/任意) 明确报错", (t) => {
  const { home, dir } = setup();
  t.after(() => rmrf(home));
  writeFile(path.join(dir, "persona", "00-base.md"), "LEGACY");
  writePack(dir, "default", { schema: 1, slug: "default", name: "X", blocks: ["a.md"] }, { "a.md": "HIJACK" });
  writePack(dir, "fine", { schema: 1, slug: "fine", name: "F", blocks: ["a.md"] }, { "a.md": "FINE" });
  const cfg = loadIdentity(dir);
  assert.throws(
    () => listPersonaPacks(dir, cfg),
    (err: unknown) => hasCode("SCHEMA_INVALID")(err) && /reserved|保留/.test((err as Error).message) && /default/.test((err as Error).message)
  );
  assert.throws(() => loadPersonaPack(dir, cfg, "default"), hasCode("SCHEMA_INVALID"));
  assert.throws(() => loadPersonaPack(dir, cfg, "fine"), hasCode("SCHEMA_INVALID"));

  // Removing the conflict restores the implicit default (legacy files, not HIJACK)
  fs.rmSync(path.join(dir, "persona-packs", "default"), { recursive: true });
  assert.equal(loadPersonaPack(dir, cfg, "default").text, "LEGACY");
  assert.deepEqual(
    listPersonaPacks(dir, cfg).map((p) => p.slug),
    ["default", "fine"]
  );
});

test("D2 不存在的包 slug / 非法 slug → INVALID_ARGS", (t) => {
  const { home, dir } = setup();
  t.after(() => rmrf(home));
  const cfg = loadIdentity(dir);
  assert.throws(() => loadPersonaPack(dir, cfg, "ghost"), hasCode("INVALID_ARGS"));
  assert.throws(() => loadPersonaPack(dir, cfg, "Bad_Slug"), hasCode("INVALID_ARGS"));
  writePack(dir, "real", { schema: 1, slug: "real", name: "R", blocks: ["a.md"] }, { "a.md": "R" });
  assert.throws(() => loadPersonaPack(dir, cfg, "reel"), hasCode("INVALID_ARGS"));
});

// ---------------------------------------------------------------------------
// chars / preview read-only / CLI
// ---------------------------------------------------------------------------

test("D2 chars：用 Unicode code point 计数（emoji 代理对 = 1）", (t) => {
  const { home, dir } = setup();
  t.after(() => rmrf(home));
  const text = "AB😀𠀀é"; // 5 code points, 8 UTF-16 units
  writePack(dir, "emoji", { schema: 1, slug: "emoji", name: "E", blocks: ["a.md"] }, { "a.md": text + "\n" });
  const cfg = loadIdentity(dir);
  const pack = loadPersonaPack(dir, cfg, "emoji");
  assert.equal(pack.text, text);
  assert.notEqual(pack.text.length, Array.from(pack.text).length);
  assert.equal(pack.chars, 5);
  assert.equal(pack.chars, Array.from(pack.text).length);
});

test("D2 CLI：persona list（文本 + JSON），default 在前、新包按序", (t) => {
  const { home, dir } = setup();
  t.after(() => rmrf(home));
  writeFile(path.join(dir, "persona", "00-base.md"), "LEGACY");
  writePack(
    dir,
    "concise",
    { schema: 1, slug: "concise", name: "简洁", description: "短句、少铺垫", blocks: ["00-base.md", "01-examples.md"] },
    { "00-base.md": "BASE", "01-examples.md": "EXAMPLES" }
  );
  writePack(dir, "alpha", { schema: 1, slug: "alpha", name: "A", blocks: ["a.md"] }, { "a.md": "A" });

  const plain = runCli(home, ["persona", "list", "nova"]);
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stderr, "");
  const lines = plain.stdout.trimEnd().split("\n");
  assert.equal(lines.length, 3);
  assert.match(lines[0]!, /slug=default\b/);
  assert.match(lines[0]!, /default=yes/);
  assert.match(lines[0]!, /blocks=1/);
  assert.match(lines[1]!, /slug=alpha\b/);
  assert.match(lines[1]!, /name=A\b/);
  assert.match(lines[1]!, /blocks=1/);
  assert.match(lines[1]!, /default=no/);
  assert.match(lines[2]!, /slug=concise\b/);
  assert.match(lines[2]!, /name=简洁/);
  assert.match(lines[2]!, /blocks=2/);

  const json = runCli(home, ["persona", "list", "nova", "--json"]);
  assert.equal(json.status, 0, json.stderr);
  assert.equal(json.stderr, "");
  const parsed = JSON.parse(json.stdout) as Array<Record<string, unknown>>;
  assert.deepEqual(parsed.map((p) => p.slug), ["default", "alpha", "concise"]);
  const c = parsed[2]!;
  assert.deepEqual(c, {
    slug: "concise",
    name: "简洁",
    description: "短句、少铺垫",
    blocks: ["00-base.md", "01-examples.md"],
    sources: ["persona-packs/concise/00-base.md", "persona-packs/concise/01-examples.md"],
    isDefault: false,
  });
  assert.equal(parsed[0]!.isDefault, true);
});

test("D2 CLI：persona preview 文本 + JSON，预算取 wake.json max_chars（不写 state / lock / pending）", (t) => {
  const { home, dir } = setup();
  t.after(() => rmrf(home));
  writeFile(path.join(dir, "persona", "00-base.md"), "LEGACY");
  writePack(
    dir,
    "concise",
    { schema: 1, slug: "concise", name: "简洁", description: "短句、少铺垫", blocks: ["00-base.md", "01-examples.md"] },
    { "00-base.md": "短句😀。", "01-examples.md": "少铺垫。" }
  );
  // max_chars 6 (events override): chars = "短句😀。\n少铺垫。" = 9 code points > 6
  writeFile(path.join(dir, "wake.json"), JSON.stringify({ schema: 1, defaults: { max_chars: 100 }, events: { session_start: { max_chars: 6 } } }));

  const before = snapshot(home);
  const beforeEntries = fs.readdirSync(home).sort();

  const plain = runCli(home, ["persona", "preview", "nova", "--pack", "concise"]);
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stderr, "");
  const text = "短句😀。\n少铺垫。";
  assert.ok(plain.stdout.startsWith(text + "\n"));
  assert.match(plain.stdout, /pack: concise \(简洁\)/);
  assert.match(plain.stdout, /chars: 9\s+max_chars: 6\s+over_budget: yes/);
  assert.match(plain.stdout, /sources: persona-packs\/concise\/00-base\.md, persona-packs\/concise\/01-examples\.md/);

  const json = runCli(home, ["persona", "preview", "nova", "--pack", "concise", "--json"]);
  assert.equal(json.status, 0, json.stderr);
  assert.equal(json.stderr, "");
  const p = JSON.parse(json.stdout) as Record<string, any>;
  assert.deepEqual(p.pack, { slug: "concise", name: "简洁", description: "短句、少铺垫", isDefault: false });
  assert.deepEqual(p.blocks, ["00-base.md", "01-examples.md"]);
  assert.equal(p.text, text);
  assert.equal(p.chars, 9);
  assert.equal(p.max_chars, 6);
  assert.equal(p.over_budget, true);
  assert.deepEqual(p.sources, [
    "persona-packs/concise/00-base.md",
    "persona-packs/concise/01-examples.md",
  ]);
  assert.equal(p.identity_id, "nova");

  // default pack via preview: legacy text, budget ok (6? legacy "LEGACY" = 6 -> not over)
  const def = runCli(home, ["persona", "preview", "nova", "--json"]);
  assert.equal(def.status, 0, def.stderr);
  const d = JSON.parse(def.stdout) as Record<string, any>;
  assert.equal(d.pack.slug, "default");
  assert.equal(d.pack.isDefault, true);
  assert.equal(d.text, "LEGACY");
  assert.equal(d.chars, 6);
  assert.equal(d.max_chars, 6);
  assert.equal(d.over_budget, false);

  // Read-only: nothing under the identity home changed or appeared.
  assert.deepEqual([...snapshot(home).entries()], [...before.entries()]);
  const afterEntries = fs.readdirSync(home).sort();
  assert.deepEqual(afterEntries, beforeEntries);
  assert.equal(fs.existsSync(path.join(home, "state")), false);
});

test("D2 CLI：preview 预算缺省 —— 无 wake.json 用 2400；defaults.max_chars 生效；wake 的 event include 不影响", (t) => {
  const { home, dir } = setup();
  t.after(() => rmrf(home));
  writePack(dir, "p", { schema: 1, slug: "p", name: "P", blocks: ["a.md"] }, { "a.md": "x".repeat(2401) });
  let r = runCli(home, ["persona", "preview", "nova", "--pack", "p", "--json"]);
  assert.equal(r.status, 0, r.stderr);
  let p = JSON.parse(r.stdout) as Record<string, any>;
  assert.equal(p.max_chars, 2400);
  assert.equal(p.over_budget, true);

  writeFile(path.join(dir, "wake.json"), JSON.stringify({ schema: 1, defaults: { max_chars: 3000 } }));
  r = runCli(home, ["persona", "preview", "nova", "--pack", "p", "--json"]);
  p = JSON.parse(r.stdout) as Record<string, any>;
  assert.equal(p.max_chars, 3000);
  assert.equal(p.over_budget, false);

  // events.session_start without max_chars falls back to defaults
  writeFile(path.join(dir, "wake.json"), JSON.stringify({ schema: 1, defaults: { max_chars: 3000 }, events: { session_start: { include: ["persona"] } } }));
  r = runCli(home, ["persona", "preview", "nova", "--pack", "p", "--json"]);
  p = JSON.parse(r.stdout) as Record<string, any>;
  assert.equal(p.max_chars, 3000);
});

test("D2 CLI：坏包 list/preview 非零、stderr 一行可读且带 slug，--json 时 stdout 不混错误", (t) => {
  const { home, dir } = setup();
  t.after(() => rmrf(home));
  writeFile(path.join(dir, "persona", "00-base.md"), "LEGACY");
  const pd = path.join(dir, "persona-packs", "broken");
  fs.mkdirSync(pd, { recursive: true });
  fs.writeFileSync(
    path.join(pd, "pack.json"),
    JSON.stringify({ schema: 1, slug: "broken", name: "B", blocks: ["missing.md"] })
  );

  for (const args of [
    ["persona", "list", "nova"],
    ["persona", "list", "nova", "--json"],
    ["persona", "preview", "nova", "--pack", "broken"],
    ["persona", "preview", "nova", "--pack", "broken", "--json"],
  ]) {
    const r = runCli(home, args);
    assert.notEqual(r.status, 0, `${args.join(" ")} should fail`);
    assert.equal(r.stdout, "", `${args.join(" ")} must not write to stdout`);
    assert.equal(r.stderr.trimEnd().split("\n").length, 1, `stderr should be one line: ${JSON.stringify(r.stderr)}`);
    assert.match(r.stderr, /^SCHEMA_INVALID: .*broken/);
  }

  // missing pack / unknown option / wrong usage also fail cleanly with --json
  for (const args of [
    ["persona", "preview", "nova", "--pack", "ghost", "--json"],
    ["persona", "list", "nova", "--bogus", "--json"],
    ["persona", "preview", "nova", "--pack"],
  ]) {
    const r = runCli(home, args);
    assert.notEqual(r.status, 0, args.join(" "));
    assert.equal(r.stdout, "");
    assert.ok(r.stderr.trim().length > 0);
  }
});

test("D3a CLI：wake --persona-pack 用该包渲染 persona 节；非 dry-run 允许并写锁（default 省略）", (t) => {
  const { home, dir } = setup();
  t.after(() => rmrf(home));
  writeFile(path.join(dir, "persona", "00-base.md"), "LEGACY");
  writePack(
    dir,
    "concise",
    { schema: 1, slug: "concise", name: "简洁", blocks: ["00-base.md", "01-examples.md"] },
    { "00-base.md": "简洁基座", "01-examples.md": "示例块" }
  );

  const dry = runCli(home, ["wake", "nova", "--dry-run", "--persona-pack", "concise"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /## Persona\n\n简洁基座\n示例块/);
  assert.ok(!dry.stdout.includes("LEGACY"));
  assert.equal(fs.existsSync(path.join(home, "state")), false, "dry-run must not create state");

  const json = runCli(home, ["wake", "nova", "--dry-run", "--persona-pack", "concise", "--json"]);
  assert.equal(json.status, 0, json.stderr);
  const w = JSON.parse(json.stdout) as { text: string; sections: Array<{ kind: string; sources: string[] }> };
  assert.match(w.text, /## Persona\n\n简洁基座\n示例块/);
  const sec = w.sections.find((s) => s.kind === "persona")!;
  assert.deepEqual(sec.sources, [
    "persona-packs/concise/00-base.md",
    "persona-packs/concise/01-examples.md",
  ]);

  // Without --persona-pack the wake is unchanged (legacy persona)
  const legacy = runCli(home, ["wake", "nova", "--dry-run"]);
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.match(legacy.stdout, /## Persona\n\nLEGACY/);
  assert.ok(!legacy.stdout.includes("简洁基座"));

  // D3a: non-dry-run is allowed; the rendered persona follows the pack and the lock records it.
  const real = runCli(home, ["wake", "nova", "--session", "s-1", "--persona-pack", "concise"]);
  assert.equal(real.status, 0, real.stderr);
  assert.match(real.stdout, /## Persona\n\n简洁基座\n示例块/);
  assert.ok(!real.stdout.includes("LEGACY"));
  const lockFiles = fs.readdirSync(path.join(home, "state", "sessions"));
  assert.equal(lockFiles.length, 1);
  const lock = JSON.parse(
    fs.readFileSync(path.join(home, "state", "sessions", lockFiles[0]!), "utf8")
  ) as Record<string, unknown>;
  assert.equal(lock["persona_pack"], "concise");
  assert.equal(lock["identity_id"], "nova");

  // Without --persona-pack the real wake stays default and omits persona_pack on disk.
  const realDefault = runCli(home, ["wake", "nova", "--session", "s-2"]);
  assert.equal(realDefault.status, 0, realDefault.stderr);
  assert.match(realDefault.stdout, /## Persona\n\nLEGACY/);
  const lockFile2 = fs
    .readdirSync(path.join(home, "state", "sessions"))
    .find((d) => d !== lockFiles[0])!;
  const lock2 = JSON.parse(
    fs.readFileSync(path.join(home, "state", "sessions", lockFile2), "utf8")
  ) as Record<string, unknown>;
  assert.equal("persona_pack" in lock2, false);

  // Broken pack via wake dry-run fails with slug
  const bad = runCli(home, ["wake", "nova", "--dry-run", "--persona-pack", "ghost"]);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /ghost/);
});

// ---------------------------------------------------------------------------
// export / import
// ---------------------------------------------------------------------------

test("D2 导出：带 persona-packs 的身份完整导出（manifest 含 pack.json + 块），导入后往返一致", (t) => {
  const home = makeTempDir("ai-d2-");
  t.after(() => rmrf(home));
  const env = { AGENT_IDENTITY_HOME: home };
  const idsDir = path.join(home, "identities");
  const src = path.join(idsDir, "nova");
  fs.mkdirSync(src, { recursive: true });
  writeIdentity(src, { id: "nova" });
  writeFile(path.join(src, "persona", "00-base.md"), "LEGACY");
  writePack(
    src,
    "concise",
    { schema: 1, slug: "concise", name: "简洁", description: "短句", blocks: ["00-base.md", "01-examples.md"] },
    { "00-base.md": "基座", "01-examples.md": "示例" }
  );
  writePack(src, "two", { schema: 1, slug: "two", name: "2", blocks: ["a.md"] }, { "a.md": "TWO" });
  // excluded namespaces still excluded
  writeFile(path.join(src, "memory", "m.jsonl"), "x");
  writeFile(path.join(src, "state", "s.json"), "{}");

  const out = path.join(home, "out");
  fs.mkdirSync(out, { recursive: true });
  const exported = exportIdentity("nova", { outDir: out, env });
  const paths = exported.manifest.files.map((f) => f.path).sort();
  assert.deepEqual(paths, [
    "identity.json",
    "persona-packs/concise/00-base.md",
    "persona-packs/concise/01-examples.md",
    "persona-packs/concise/pack.json",
    "persona-packs/two/a.md",
    "persona-packs/two/pack.json",
    "persona/00-base.md",
  ]);
  assert.ok(!paths.some((p) => p.startsWith("memory/") || p.startsWith("state/")));
  for (const f of exported.manifest.files) {
    const buf = fs.readFileSync(path.join(exported.packageDir, f.path));
    assert.equal(f.bytes, buf.length, `bytes mismatch ${f.path}`);
  }

  const imported = importIdentity(exported.packageDir, { as: "copy", keepUid: true, env });
  const copyDir = imported.identityDir;
  assert.equal(copyDir, path.join(idsDir, "copy"));
  const cfg = loadIdentity(copyDir);
  const srcCfg = loadIdentity(src);
  assert.equal(loadPersonaPack(copyDir, cfg, "concise").text, loadPersonaPack(src, srcCfg, "concise").text);
  assert.equal(loadPersonaPack(copyDir, cfg, "concise").text, "基座\n示例");
  assert.deepEqual(
    listPersonaPacks(copyDir, cfg).map((p) => p.slug),
    ["default", "concise", "two"]
  );
  assert.equal(loadPersonaPack(copyDir, cfg, "default").text, "LEGACY");
  // manifest of imported copy keeps pack files intact
  assert.ok(fs.existsSync(path.join(copyDir, "persona-packs", "concise", "pack.json")));
});

test("D2 导入安全：persona-packs 内越界路径/不在白名单外逃逸被拒；符号链接块导出被拒", (t) => {
  const home = makeTempDir("ai-d2-");
  t.after(() => rmrf(home));
  const env = { AGENT_IDENTITY_HOME: home };
  const src = path.join(home, "identities", "nova");
  fs.mkdirSync(src, { recursive: true });
  writeIdentity(src, { id: "nova" });
  writePack(src, "concise", { schema: 1, slug: "concise", name: "简洁", blocks: ["a.md"] }, { "a.md": "A" });
  // a symlink inside a pack must make export fail (same rule as persona/)
  let canLink = true;
  try {
    fs.symlinkSync(path.join(home, "x.md"), path.join(src, "persona-packs", "concise", "evil.md"));
  } catch {
    canLink = false;
  }
  if (!canLink) {
    t.skip("无法创建符号链接（权限受限）");
    return;
  }
  fs.writeFileSync(path.join(home, "x.md"), "X");
  assert.throws(
    () => exportIdentity("nova", { outDir: path.join(home, "out"), env }),
    (err: unknown) => err instanceof AgentIdentityError && err.code === "PATH_OUTSIDE_IDENTITY"
  );
  fs.rmSync(path.join(src, "persona-packs", "concise", "evil.md"));
  const exported = exportIdentity("nova", { outDir: path.join(home, "out"), env });
  assert.ok(exported.manifest.files.some((f) => f.path === "persona-packs/concise/a.md"));

  // Tamper the manifest: add a path escaping via persona-packs/../../
  const manifestPath = exported.manifestPath;
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const victim = path.join(home, "victim.txt");
  fs.writeFileSync(victim, "V");
  manifest.files.push({ path: "persona-packs/concise/../../../victim.txt", sha256: "0".repeat(64), bytes: 1 });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  assert.throws(
    () => importIdentity(exported.packageDir, { as: "bad", env }),
    (err: unknown) => err instanceof AgentIdentityError && err.code === "MANIFEST_MISMATCH"
  );
  assert.equal(fs.existsSync(path.join(home, "identities", "bad")), false);
  assert.equal(fs.readFileSync(victim, "utf8"), "V");
});

// Keep an unused reference so `os` stays available for ad-hoc debugging.
void os;
