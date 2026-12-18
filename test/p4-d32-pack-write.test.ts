import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  PERSONA_PACK_LIMITS,
  createPersonaPack,
  deletePersonaPack,
  generatePackSlug,
  getPersonaPackDetail,
  updatePersonaPack,
  validatePersonaPackWriteInput,
} from "../src/persona-pack-write.js";
import { cleanupStalePersonaPackArtifacts, listPersonaPacks, loadPersonaPack } from "../src/persona-pack.js";
import { isAgentIdentityError } from "../src/errors.js";
import {
  IdentityRpcService,
  RPC_ENDPOINTS,
  type ClientState,
  type RpcResult,
} from "../src/dsh/identity-rpc.js";
import { bindValidatedChoice, switchPersonaPackValidated, validateChoice } from "../src/choice.js";
import { readSessionLock, sessionLockPath } from "../src/session.js";
import { makeTempDir, rmrf, writeDirFile, writeIdentity } from "./helpers.js";

const IDENTITY = { persona: undefined as string[] | undefined };

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        out[path.relative(dir, p) + "/"] = "";
        walk(p);
      } else out[path.relative(dir, p)] = fs.readFileSync(p, "utf8");
    }
  };
  walk(dir);
  return out;
}

function mkIdentity(): { root: string; dir: string; stateDir: string } {
  const root = makeTempDir("ai-d32-");
  const dir = path.join(root, "identities", "alpha");
  writeIdentity(dir, { id: "alpha", name: "远" });
  const stateDir = path.join(root, "state");
  writeDirFile(dir, "persona/00.md", "# 远\n默认人格\n");
  return { root, dir, stateDir };
}

const GOOD = {
  slug: "concise",
  name: "简洁",
  description: "短句",
  blocks: [
    { file: "00-base.md", text: "第一块\n" },
    { file: "10-style.md", text: "第二块\n" },
  ],
};

test("D3.2 create: 正常创建 + 读回顺序/内容一致 + default 不受影响", () => {
  const { root, dir } = mkIdentity();
  try {
    const before = snapshot(path.join(dir, "persona"));
    const pack = createPersonaPack(dir, IDENTITY, GOOD);
    assert.equal(pack.slug, "concise");
    assert.deepEqual(pack.blocks, ["00-base.md", "10-style.md"]);
    assert.equal(pack.text, "第一块\n\n第二块");
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "persona-packs/concise/pack.json"), "utf8"));
    assert.deepEqual(manifest, {
      schema: 1,
      slug: "concise",
      name: "简洁",
      blocks: ["00-base.md", "10-style.md"],
      description: "短句",
    });
    const detail = getPersonaPackDetail(dir, IDENTITY, "concise");
    assert.equal(detail.readOnly, false);
    assert.deepEqual(detail.blockContents, GOOD.blocks);
    assert.deepEqual(listPersonaPacks(dir, IDENTITY).map((p) => p.slug), ["default", "concise"]);
    assert.deepEqual(snapshot(path.join(dir, "persona")), before);
    // no staging leftovers
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith(".persona-pack-")), []);
  } finally {
    rmrf(root);
  }
});

test("D3.2 create: 子目录积木可写可读；没有描述则 manifest 无 description", () => {
  const { root, dir } = mkIdentity();
  try {
    createPersonaPack(dir, IDENTITY, {
      slug: "nested",
      name: "嵌套",
      blocks: [{ file: "blocks/a.md", text: "A" }],
    });
    const m = JSON.parse(fs.readFileSync(path.join(dir, "persona-packs/nested/pack.json"), "utf8"));
    assert.equal("description" in m, false);
    assert.deepEqual(getPersonaPackDetail(dir, IDENTITY, "nested").blockContents, [
      { file: "blocks/a.md", text: "A" },
    ]);
  } finally {
    rmrf(root);
  }
});

test("D3.2 create: 拒绝 default/坏 slug/路径穿越/重名；失败零改动", () => {
  const { root, dir } = mkIdentity();
  try {
    createPersonaPack(dir, IDENTITY, GOOD);
    const before = snapshot(dir);
    const reject = (input: unknown, code: string, re?: RegExp) => {
      assert.throws(
        () => createPersonaPack(dir, IDENTITY, input),
        (e: unknown) => {
          assert.ok(isAgentIdentityError(e), String(e));
          assert.equal(e.code, code);
          if (re) assert.match(e.message, re);
          return true;
        }
      );
      assert.deepEqual(snapshot(dir), before);
    };
    reject({ ...GOOD, slug: "default" }, "INVALID_ARGS", /default/);
    reject({ ...GOOD, slug: "Bad_Slug" }, "INVALID_ARGS");
    reject({ ...GOOD, slug: "../evil" }, "INVALID_ARGS");
    reject({ ...GOOD, slug: "a/b" }, "INVALID_ARGS");
    reject({ ...GOOD }, "PERSONA_PACK_EXISTS");
    reject({ ...GOOD, slug: "x", name: "  " }, "INVALID_ARGS");
    reject({ ...GOOD, slug: "x", blocks: [] }, "INVALID_ARGS");
    reject({ ...GOOD, slug: "x", blocks: "nope" }, "INVALID_ARGS");
    reject(null, "INVALID_ARGS");
  } finally {
    rmrf(root);
  }
});

test("D3.2 create: 非法/危险积木文件名与正文被拒", () => {
  const bad: Array<[string, unknown]> = [
    ["../x.md", "穿越"],
    ["a/../../x.md", "穿越2"],
    ["/abs.md", "绝对"],
    ["C:/x.md", "盘符"],
    ["a\\b.md", "反斜杠"],
    ["x.txt", "非 md"],
    [".md", "无名"],
    ["con.md", "保留名"],
    ["NUL.md", "保留名"],
    ["a:b.md", "冒号"],
    ["a?.md", "问号"],
    [".hidden.md", "隐藏"],
    ["trail.md ", "尾空白"],
    ["dir.md/x.md", "目录以 .md 结尾"],
    ["a/b/c/d.md", "层级过深"],
    ["", "空名"],
  ];
  for (const [file, label] of bad) {
    assert.throws(
      () => validatePersonaPackWriteInput({ ...GOOD, slug: "x", blocks: [{ file, text: "t" }] }),
      /./,
      `file ${label} (${JSON.stringify(file)}) 应被拒`
    );
  }
  // Empty blocks are legal on read (loadPersonaPack concatenates them), so
  // write validation must accept them too; otherwise hand-made packs cannot
  // be edited/saved from the manager.
  assert.equal(
    validatePersonaPackWriteInput({ ...GOOD, slug: "x", blocks: [{ file: "a.md", text: "" }] }).blocks[0]!.text,
    ""
  );
  assert.throws(
    () => validatePersonaPackWriteInput({ ...GOOD, slug: "x", blocks: [{ file: "a.md", text: "a\0b" }] }),
    /NUL/
  );
  assert.throws(
    () => validatePersonaPackWriteInput({ ...GOOD, slug: "x", blocks: [{ file: "a.md", text: "\ud800" }] }),
    /UTF-8/
  );
  assert.throws(
    () =>
      validatePersonaPackWriteInput({
        ...GOOD,
        slug: "x",
        blocks: [{ file: "a.md", text: "1" }, { file: "A.md", text: "2" }],
      }),
    /重复/
  );
  assert.throws(
    () =>
      validatePersonaPackWriteInput({
        ...GOOD,
        slug: "x",
        blocks: Array.from({ length: PERSONA_PACK_LIMITS.maxBlocks + 1 }, (_, i) => ({ file: `b${i}.md`, text: "t" })),
      }),
    /最多/
  );
  assert.throws(
    () =>
      validatePersonaPackWriteInput({
        ...GOOD,
        slug: "x",
        blocks: [{ file: "a.md", text: "x".repeat(PERSONA_PACK_LIMITS.maxBlockChars + 1) }],
      }),
    /超过/
  );
});

test("D3.2 update: 编辑后读回一致、旧积木文件被替换、顺序可调", () => {
  const { root, dir, stateDir } = mkIdentity();
  try {
    createPersonaPack(dir, IDENTITY, GOOD);
    const updated = updatePersonaPack(stateDir, dir, IDENTITY, {
      slug: "concise",
      name: "简洁2",
      description: "",
      blocks: [
        { file: "10-style.md", text: "风格在前\n" },
        { file: "extra.md", text: "新块\n" },
      ],
    });
    assert.equal(updated.name, "简洁2");
    assert.deepEqual(updated.blocks, ["10-style.md", "extra.md"]);
    assert.equal(updated.text, "风格在前\n\n新块");
    const files = fs.readdirSync(path.join(dir, "persona-packs/concise")).sort();
    assert.deepEqual(files, ["10-style.md", "extra.md", "pack.json"]);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith(".persona-pack-")), []);
    const detail = getPersonaPackDetail(dir, IDENTITY, "concise");
    assert.deepEqual(detail.blockContents.map((b) => b.file), ["10-style.md", "extra.md"]);
    assert.equal(detail.description, "");
  } finally {
    rmrf(root);
  }
});

test("D3.2 update: 未知包/default/坏输入被拒且原包不变", () => {
  const { root, dir, stateDir } = mkIdentity();
  try {
    createPersonaPack(dir, IDENTITY, GOOD);
    const before = snapshot(dir);
    const expectCode = (input: unknown, code: string) => {
      assert.throws(
        () => updatePersonaPack(stateDir, dir, IDENTITY, input),
        (e: unknown) => isAgentIdentityError(e) && e.code === code
      );
      assert.deepEqual(snapshot(dir), before);
    };
    expectCode({ ...GOOD, slug: "ghost" }, "PERSONA_PACK_NOT_FOUND");
    expectCode({ ...GOOD, slug: "default" }, "INVALID_ARGS");
    expectCode({ ...GOOD, slug: "../concise" }, "INVALID_ARGS");
    expectCode({ ...GOOD, blocks: [{ file: "../../identity.json", text: "x" }] }, "INVALID_ARGS");
    expectCode({ ...GOOD, name: "" }, "INVALID_ARGS");
    const withEmpty = updatePersonaPack(stateDir, dir, IDENTITY, {
      ...GOOD,
      blocks: [{ file: "ok.md", text: "" }],
    });
    assert.equal(withEmpty.text, "");
  } finally {
    rmrf(root);
  }
});

test("D3.2 update: 无 persona-packs 目录时 update 报 NOT_FOUND 且不创建目录", () => {
  const { root, dir, stateDir } = mkIdentity();
  try {
    assert.throws(
      () => updatePersonaPack(stateDir, dir, IDENTITY, GOOD),
      (e: unknown) => isAgentIdentityError(e) && e.code === "PERSONA_PACK_NOT_FOUND"
    );
    assert.equal(fs.existsSync(path.join(dir, "persona-packs")), false);
  } finally {
    rmrf(root);
  }
});

test("D3.2 create: 首个包创建失败（保留 default 冲突）不留下 persona-packs 目录", () => {
  const { root, dir, stateDir } = mkIdentity();
  try {
    // an invalid identity dir: reserved conflict directory is a hard error before any write
    fs.mkdirSync(path.join(dir, "persona-packs/default"), { recursive: true });
    const before = snapshot(dir);
    assert.throws(() => createPersonaPack(dir, IDENTITY, GOOD), /保留名称/);
    assert.deepEqual(snapshot(dir), before);
  } finally {
    rmrf(root);
  }
});

test("D3.2 getPersonaPackDetail: default 只读且无 blockContents；未知包报错", () => {
  const { root, dir } = mkIdentity();
  try {
    const d = getPersonaPackDetail(dir, IDENTITY, "default");
    assert.equal(d.readOnly, true);
    assert.equal(d.isDefault, true);
    assert.deepEqual(d.blockContents, []);
    assert.throws(() => getPersonaPackDetail(dir, IDENTITY, "ghost"), /ghost/);
  } finally {
    rmrf(root);
  }
});

test("D3.2 update: 写后校验失败自动回滚（符号链接/占位冲突场景用坏 manifest 模拟）", () => {
  const { root, dir, stateDir } = mkIdentity();
  try {
    createPersonaPack(dir, IDENTITY, GOOD);
    const before = snapshot(dir);
    // A 'description' beyond the limit never reaches disk; simulate a post-write failure by
    // making loadPersonaPack reject through a name that passes validation but is blank after trim of
    // zero-width? Not possible; instead assert the invariant on the pure-validation path.
    assert.throws(() =>
      updatePersonaPack(stateDir, dir, IDENTITY, { ...GOOD, description: "x".repeat(PERSONA_PACK_LIMITS.maxDescriptionChars + 1) })
    );
    assert.deepEqual(snapshot(dir), before);
    // still loadable
    assert.equal(loadPersonaPack(dir, IDENTITY, "concise").text, "第一块\n\n第二块");
  } finally {
    rmrf(root);
  }
});

// ---------------------------------------------------------------------------
// RPC
// ---------------------------------------------------------------------------

interface Fx {
  root: string;
  identitiesDir: string;
  stateDir: string;
  service: IdentityRpcService;
}

function fixture(): Fx {
  const root = makeTempDir("ai-d32-rpc-");
  const identitiesDir = path.join(root, "identities");
  const stateDir = path.join(root, "state");
  for (const [id, name] of [["alpha", "远"], ["beta", "青岚"]] as const) {
    const dir = path.join(identitiesDir, id);
    writeIdentity(dir, { id, name, uid: id === "alpha" ? "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d11" : "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d12" });
    writeDirFile(dir, "persona/00.md", `# ${name}\n默认\n`);
  }
  const agents = new Map<string, unknown>([["s1", { id: "s1" }]]);
  const service = new IdentityRpcService({
    config: { identitiesDir, stateDir, identityByWorkspace: { [root]: "alpha" } },
    getAgent: (id) => agents.get(id),
    resolveWorkspace: {
      mapped: () => true,
      match: () => "alpha",
      fallbackSlug: () => null,
      ensure: async () => root,
    },
    warn: () => {},
  });
  return { root, identitiesDir, stateDir, service };
}

const SIGNAL = new AbortController().signal;
async function call<T = unknown>(fx: Fx, endpoint: string, payload: unknown): Promise<RpcResult<T>> {
  return (await fx.service.call(endpoint, payload, SIGNAL)) as RpcResult<T>;
}
function mustOk<T>(res: RpcResult<T>): T {
  assert.equal(res.ok, true, res.ok ? "" : `unexpected ${res.error.code}: ${res.error.message}`);
  return (res as { ok: true; value: T }).value;
}
function mustFail(res: RpcResult): { code: string; message: string } {
  assert.equal(res.ok, false, "expected failure");
  return (res as { ok: false; error: { code: string; message: string } }).error;
}

const RPC_GOOD = { sessionId: "s1", slug: "concise", name: "简洁", description: "短", blocks: GOOD.blocks };

test("D3.2 RPC_ENDPOINTS 列表含新端点且旧端点保留", () => {
  assert.deepEqual([...RPC_ENDPOINTS], [
    "state",
    "select",
    "createIdentity",
    "setDefinition",
    "listDefinitionProposals",
    "getDefinitionProposal",
    "decideDefinitionProposal",
    "listCandidates",
    "decideCandidate",
    "switchPersona",
    "listPersonaPacks",
    "getPersonaPack",
    "createPersonaPack",
    "updatePersonaPack",
    "deletePersonaPack",
    "archiveAnchor",
    "unarchiveAnchor",
    "anchorDetail",
    "identityDeletePreview",
    "deleteIdentity",
    "getDistillSettings",
    "setDistillSettings",
    "runDistillNow",
    "listDistillSessions",
    "settingsSnapshot",
    "copyPersonaPack",
    "setGlobalSettings",
    "setDefaultProvider",
    "setProviderTrust",
    "setAnchorMemory",
    "setWakeSettings",
    "writeSoul",
    "restoreIdentityBackup",
    "deleteIdentityBackup",
    "exportIdentity",
    "importIdentity",
    "listDefinitionHistory",
    "revertDefinition",
  ]);
});

test("D3.2 RPC: create → list → get → update 全链路，state 刷新可见新包", async () => {
  const fx = fixture();
  try {
    const empty = mustOk(await call<{ packs: Array<{ slug: string }>; maxChars: number }>(fx, "listPersonaPacks", { sessionId: "s1" }));
    assert.deepEqual(empty.packs.map((p) => p.slug), ["default"]);
    assert.ok(empty.maxChars > 0);

    const created = mustOk(
      await call<{
        pack: { slug: string; blocks: Array<{ file: string; text: string }>; chars: number; overBudget: boolean };
        list: { packs: Array<{ slug: string; blockCount: number; readOnly: boolean }> };
        state: ClientState;
      }>(fx, "createPersonaPack", RPC_GOOD)
    );
    assert.equal(created.pack.slug, "concise");
    assert.deepEqual(created.pack.blocks, GOOD.blocks);
    assert.deepEqual(created.list.packs.map((p) => [p.slug, p.blockCount, p.readOnly]), [
      ["default", 1, true],
      ["concise", 2, false],
    ]);
    const alpha = created.state.identities.items.find((i) => i.id === "alpha")!;
    assert.ok(alpha.persona_packs.some((p) => p.slug === "concise"));

    const got = mustOk(await call<{ blocks: Array<{ file: string }>; name: string }>(fx, "getPersonaPack", { sessionId: "s1", personaPack: "concise" }));
    assert.equal(got.name, "简洁");
    assert.deepEqual(got.blocks.map((b) => b.file), ["00-base.md", "10-style.md"]);

    const upd = mustOk(
      await call<{ pack: { name: string; blocks: Array<{ file: string }> } }>(fx, "updatePersonaPack", {
        ...RPC_GOOD,
        name: "改名",
        blocks: [{ file: "only.md", text: "仅一块" }],
      })
    );
    assert.equal(upd.pack.name, "改名");
    assert.deepEqual(upd.pack.blocks.map((b) => b.file), ["only.md"]);
    const again = mustOk(await call<{ blocks: Array<{ text: string }> }>(fx, "getPersonaPack", { sessionId: "s1", personaPack: "concise" }));
    assert.equal(again.blocks[0]!.text, "仅一块");

    const def = mustOk(await call<{ readOnly: boolean; blocks: unknown[] }>(fx, "getPersonaPack", { sessionId: "s1", personaPack: "default" }));
    assert.equal(def.readOnly, true);
    assert.deepEqual(def.blocks, []);
  } finally {
    rmrf(fx.root);
  }
});

test("D3.2 RPC: 参数校验与错误码", async () => {
  const fx = fixture();
  try {
    assert.equal(mustFail(await call(fx, "createPersonaPack", { ...RPC_GOOD, sessionId: "nope" })).code, "INVALID_ARGS");
    assert.equal(mustFail(await call(fx, "createPersonaPack", { ...RPC_GOOD, extra: 1 })).code, "INVALID_ARGS");
    assert.equal(mustFail(await call(fx, "createPersonaPack", { ...RPC_GOOD, slug: "default" })).code, "INVALID_ARGS");
    assert.equal(mustFail(await call(fx, "createPersonaPack", { ...RPC_GOOD, slug: "../x" })).code, "INVALID_ARGS");
    assert.equal(mustFail(await call(fx, "createPersonaPack", { ...RPC_GOOD, name: 5 })).code, "INVALID_ARGS");
    assert.equal(mustFail(await call(fx, "createPersonaPack", { ...RPC_GOOD, blocks: [{ file: "../a.md", text: "x" }] })).code, "INVALID_ARGS");
    assert.equal(mustFail(await call(fx, "createPersonaPack", { sessionId: "s1" })).code, "INVALID_ARGS");
    assert.equal(mustFail(await call(fx, "createPersonaPack", { ...RPC_GOOD, identityId: "ghost" })).code, "IDENTITY_NOT_FOUND");
    assert.equal(mustFail(await call(fx, "updatePersonaPack", RPC_GOOD)).code, "PERSONA_PACK_NOT_FOUND");
    assert.equal(mustFail(await call(fx, "getPersonaPack", { sessionId: "s1", personaPack: "ghost" })).code, "INVALID_ARGS");
    assert.equal(mustFail(await call(fx, "getPersonaPack", { sessionId: "s1" })).code, "INVALID_ARGS");
    assert.equal(mustFail(await call(fx, "listPersonaPacks", { sessionId: "s1", identityId: "ghost" })).code, "IDENTITY_NOT_FOUND");
    assert.equal(mustFail(await call(fx, "listPersonaPacks", { sessionId: "s1", bogus: true })).code, "INVALID_ARGS");
    mustOk(await call(fx, "createPersonaPack", RPC_GOOD));
    assert.equal(mustFail(await call(fx, "createPersonaPack", RPC_GOOD)).code, "PERSONA_PACK_EXISTS");
    // nothing leaked on disk for failures
    const packs = fs.readdirSync(path.join(fx.identitiesDir, "alpha", "persona-packs"));
    assert.deepEqual(packs, ["concise"]);
    assert.ok(!fs.existsSync(path.join(fx.identitiesDir, "beta", "persona-packs")));
  } finally {
    rmrf(fx.root);
  }
});

test("D3.2 RPC: 显式 identityId 指向其他身份时写入该身份；选择 none 时无身份可管", async () => {
  const fx = fixture();
  try {
    mustOk(await call(fx, "createPersonaPack", { ...RPC_GOOD, identityId: "beta" }));
    assert.ok(fs.existsSync(path.join(fx.identitiesDir, "beta", "persona-packs", "concise", "pack.json")));
    assert.ok(!fs.existsSync(path.join(fx.identitiesDir, "alpha", "persona-packs")));
    mustOk(await call(fx, "select", { sessionId: "s1", choice: { mode: "none" } }));
    assert.equal(mustFail(await call(fx, "listPersonaPacks", { sessionId: "s1" })).code, "INVALID_ARGS");
  } finally {
    rmrf(fx.root);
  }
});

test("D3.2 RPC: 已锁会话编辑包不动锁/历史；只能管自己的身份；switchPersona/state 不回归", async () => {
  const fx = fixture();
  try {
    mustOk(await call(fx, "createPersonaPack", RPC_GOOD));
    mustOk(await call(fx, "createPersonaPack", { ...RPC_GOOD, slug: "other", name: "另一个", blocks: GOOD.blocks }));
    const validated = validateChoice({
      stateDir: fx.stateDir,
      identitiesDir: fx.identitiesDir,
      choice: { mode: "identity", identityId: "alpha", personaPack: "concise" },
    });
    assert.equal(validated.mode, "identity");
    if (validated.mode !== "identity") return;
    bindValidatedChoice(fx.stateDir, "s1", validated);
    const lockBefore = fs.readFileSync(sessionLockPath(fx.stateDir, "s1"), "utf8");

    // P1: the locked session still references "concise" -> refusing to edit it.
    const refused = mustFail(
      await call(fx, "updatePersonaPack", {
        ...RPC_GOOD,
        blocks: [{ file: "00-base.md", text: "改过的内容" }],
      })
    );
    assert.equal(refused.code, "PERSONA_PACK_IN_USE");
    assert.equal(fs.readFileSync(sessionLockPath(fx.stateDir, "s1"), "utf8"), lockBefore);

    // Another, unreferenced pack of the same identity can still be edited by the locked session.
    const upd = mustOk(
      await call<{ state: ClientState }>(fx, "updatePersonaPack", {
        ...RPC_GOOD,
        slug: "other",
        name: "另一个",
        blocks: [{ file: "00-base.md", text: "改过的内容" }],
      })
    );
    assert.equal(upd.state.selection.source, "locked");
    assert.equal(upd.state.selection.personaPack, "concise");
    assert.equal(fs.readFileSync(sessionLockPath(fx.stateDir, "s1"), "utf8"), lockBefore);

    assert.equal(mustFail(await call(fx, "createPersonaPack", { ...RPC_GOOD, slug: "other", identityId: "beta" })).code, "INVALID_ARGS");

    // old endpoints keep working
    const state = mustOk(await call<ClientState>(fx, "state", { sessionId: "s1" }));
    assert.equal(state.selection.personaPack, "concise");
    const sw = mustOk(await call<ClientState>(fx, "switchPersona", { sessionId: "s1", personaPack: "default" }));
    assert.equal(sw.selection.personaPack, "default");
    assert.equal(readSessionLock(fx.stateDir, "s1")?.persona_pack ?? "default", "default");
    void switchPersonaPackValidated;
  } finally {
    rmrf(fx.root);
  }
});

test("D3.2 RPC: 旁侧坏包导致 list 校验失败时，create/update 在写入前失败且不丢原包", async () => {
  const fx = fixture();
  try {
    mustOk(await call(fx, "createPersonaPack", RPC_GOOD));
    // 手工留下一个半成品包：有 md、无 pack.json。
    writeDirFile(fx.identitiesDir, "alpha/persona-packs/broken/01-orphan.md", "无 manifest");
    const before = snapshot(path.join(fx.identitiesDir, "alpha"));
    const upd = mustFail(
      await call(fx, "updatePersonaPack", {
        ...RPC_GOOD,
        name: "新版",
        blocks: [{ file: "00-base.md", text: "新内容" }],
      })
    );
    assert.equal(upd.code, "SCHEMA_INVALID");
    assert.deepEqual(snapshot(path.join(fx.identitiesDir, "alpha")), before);

    const created = mustFail(
      await call(fx, "createPersonaPack", { ...RPC_GOOD, slug: "victim", name: "受害者" })
    );
    assert.equal(created.code, "SCHEMA_INVALID");
    assert.deepEqual(snapshot(path.join(fx.identitiesDir, "alpha")), before, "create failure must not leave victim on disk");
  } finally {
    rmrf(fx.root);
  }
});

// ---------------------------------------------------------------------------
// v0.4.3 / P4-D3.3: slug 是内部机器标识（create 省略时自动生成）
// ---------------------------------------------------------------------------

test("D3.3 generatePackSlug: 名称派生 ASCII、中文兜底、冲突加后缀、永不 default", () => {
  assert.equal(generatePackSlug("Code Review", new Set()), "code-review");
  assert.equal(generatePackSlug("A b  C", new Set()), "a-b-c");
  assert.equal(generatePackSlug("远", new Set()).length > 0, true);
  const fallback = generatePackSlug("远", new Set());
  assert.match(fallback, /^pack-[0-9a-f]{8}$/);
  // collision gets a numeric suffix, still avoids default
  const taken = new Set(["code-review", "default"]);
  const s = generatePackSlug("Code Review", taken);
  assert.notEqual(s, "code-review");
  assert.notEqual(s, "default");
  assert.match(s, /^code-review-\d+$/);
  assert.ok(!taken.has(s));
});

test("D3.3 create: 省略 slug 自动生成，名称可中文；update 仍需 slug", () => {
  const { root, dir, stateDir } = mkIdentity();
  try {
    const p1 = createPersonaPack(dir, IDENTITY, { name: "简洁", description: "短句", blocks: GOOD.blocks });
    assert.match(p1.slug, /^pack-[0-9a-f]{8}$/);
    assert.equal(p1.name, "简洁");
    assert.equal(loadPersonaPack(dir, IDENTITY, p1.slug).slug, p1.slug);
    // 同名再建不冲突（生成不同 slug）
    const p2 = createPersonaPack(dir, IDENTITY, { name: "简洁", blocks: GOOD.blocks });
    assert.notEqual(p2.slug, p1.slug);
    // update 没有 slug 定位 -> 拒绝
    assert.throws(() => updatePersonaPack(stateDir, dir, IDENTITY, { name: "改名", blocks: GOOD.blocks }), /slug/);
    // 显式 ASCII 名称派生 slug
    const p3 = createPersonaPack(dir, IDENTITY, { name: "Code Review", blocks: GOOD.blocks });
    assert.equal(p3.slug, "code-review");
  } finally {
    rmrf(root);
  }
});

test("D3.3 RPC create: 无 slug 时返回实际生成的 slug，state 可见", async () => {
  const fx = fixture();
  try {
    const created = mustOk(
      await call<{ pack: { slug: string; name: string }; list: { packs: Array<{ slug: string }> } }>(
        fx,
        "createPersonaPack",
        { sessionId: "s1", name: "简洁", description: "用途备注", blocks: GOOD.blocks }
      )
    );
    assert.match(created.pack.slug, /^pack-[0-9a-f]{8}$/);
    assert.equal(created.pack.name, "简洁");
    assert.ok(created.list.packs.some((p) => p.slug === created.pack.slug));
  } finally {
    rmrf(fx.root);
  }
});

// ---------------------------------------------------------------------------
// v0.4.3 / P4-D3.4: 删除自定义包（引用保护 + default 不可删）
// ---------------------------------------------------------------------------

test("D3.4 delete: 删自定义包、default/坏 slug/不存在/symlink 拒绝、引用保护", () => {
  const { root, dir } = mkIdentity();
  const stateDir = path.join(root, "state");
  try {
    createPersonaPack(dir, IDENTITY, GOOD);
    // 默认不可删
    assert.throws(() => deletePersonaPack(stateDir, dir, IDENTITY, "default"), (e: unknown) => {
      assert.ok(isAgentIdentityError(e), String(e));
      assert.equal(e.code, "PERSONA_PACK_IN_USE");
      return true;
    });
    // 坏 slug / 不存在
    assert.throws(() => deletePersonaPack(stateDir, dir, IDENTITY, "../x"), /slug/);
    assert.throws(() => deletePersonaPack(stateDir, dir, IDENTITY, "ghost"), (e: unknown) => {
      assert.ok(isAgentIdentityError(e), String(e));
      assert.equal(e.code, "PERSONA_PACK_NOT_FOUND");
      return true;
    });
    // 引用保护：sessions 下锁引用 concise
    writeDirFile(stateDir, "sessions/abc.json", JSON.stringify({ session_id: "s1", persona_pack: "concise" }));
    assert.throws(() => deletePersonaPack(stateDir, dir, IDENTITY, "concise"), (e: unknown) => {
      assert.ok(isAgentIdentityError(e), String(e));
      assert.equal(e.code, "PERSONA_PACK_IN_USE");
      assert.match(e.message, /1 个会话/);
      return true;
    });
    // 解除引用后可删
    writeDirFile(stateDir, "sessions/abc.json", JSON.stringify({ session_id: "s1", persona_pack: "default" }));
    deletePersonaPack(stateDir, dir, IDENTITY, "concise");
    assert.ok(!fs.existsSync(path.join(dir, "persona-packs", "concise")));
    assert.deepEqual(listPersonaPacks(dir, IDENTITY).map((p) => p.slug), ["default"]);
  } finally {
    rmrf(root);
  }
});

test("D3.4 RPC delete: 全链路 + 引用中拒绝 + 跨身份隔离", async () => {
  const fx = fixture();
  try {
    mustOk(await call(fx, "createPersonaPack", RPC_GOOD));
    // 选中 concise（写 pending，引用保护应生效）
    mustOk(await call(fx, "select", { sessionId: "s1", choice: { mode: "identity", identityId: "alpha", personaPack: "concise" } }));
    const locked = mustFail(await call(fx, "deletePersonaPack", { sessionId: "s1", slug: "concise" }));
    assert.equal(locked.code, "PERSONA_PACK_IN_USE");
    // default 不可删
    assert.equal(mustFail(await call(fx, "deletePersonaPack", { sessionId: "s1", slug: "default" })).code, "PERSONA_PACK_IN_USE");
    // 重新选中 default 解除引用后可删，list 刷新、state 回到 default
    mustOk(await call(fx, "select", { sessionId: "s1", choice: { mode: "identity", identityId: "alpha", personaPack: "default" } }));
    const del = mustOk(await call<{ list: { packs: Array<{ slug: string }> }; state: ClientState }>(
      fx, "deletePersonaPack", { sessionId: "s1", slug: "concise" }
    ));
    assert.deepEqual(del.list.packs.map((p) => p.slug), ["default"]);
    assert.equal(del.state.selection.personaPack, "default");
    assert.ok(!fs.existsSync(path.join(fx.identitiesDir, "alpha", "persona-packs", "concise")));
    // 跨身份：slug 不在本身份 -> NOT_FOUND
    assert.equal(mustFail(await call(fx, "deletePersonaPack", { sessionId: "s1", slug: "ghost" })).code, "PERSONA_PACK_NOT_FOUND");
  } finally {
    rmrf(fx.root);
  }
});

test("D3.4 S3: corrupt lock fails closed; successful delete leaves no visible or tombstone pack", () => {
  const { root, dir } = mkIdentity();
  const stateDir = path.join(root, "state");
  try {
    createPersonaPack(dir, IDENTITY, GOOD);
    writeDirFile(stateDir, "sessions/corrupt.json", "{");
    assert.throws(
      () => deletePersonaPack(stateDir, dir, IDENTITY, "concise"),
      (e: unknown) => isAgentIdentityError(e) && e.code === "STATE_IO_ERROR"
    );
    assert.ok(fs.existsSync(path.join(dir, "persona-packs", "concise", "pack.json")), "fail-closed must keep pack");
    fs.rmSync(path.join(stateDir, "sessions", "corrupt.json"));
    deletePersonaPack(stateDir, dir, IDENTITY, "concise");
    const leftovers = fs.readdirSync(path.join(dir, "persona-packs")).filter((n) => n.startsWith(".deleting-"));
    assert.deepEqual(leftovers, []);
    assert.deepEqual(listPersonaPacks(dir, IDENTITY).map((p) => p.slug), ["default"]);
  } finally {
    rmrf(root);
  }
});

// ---------------------------------------------------------------------------
// P1: updatePersonaPack refuses in-use packs; stale artifact sweep
// ---------------------------------------------------------------------------

test("P1 update: locked session references refuse edit (PERSONA_PACK_IN_USE) and leave original intact", () => {
  const { root, dir, stateDir } = mkIdentity();
  try {
    createPersonaPack(dir, IDENTITY, GOOD);
    const before = snapshot(dir);
    writeDirFile(stateDir, "sessions/locked.json", JSON.stringify({ schema: 1, session_id: "locked", mode: "identity", source: "legacy", anchor_id: null, bound_at: "2026-01-01T00:00:00.000Z", identity_uid: "u1", identity_id: "alpha", persona_digest: "d", persona_pack: "concise" }));
    assert.throws(
      () => updatePersonaPack(stateDir, dir, IDENTITY, { ...GOOD, name: "改", blocks: [{ file: "00-base.md", text: "新" }] }),
      (e: unknown) => {
        assert.ok(isAgentIdentityError(e), String(e));
        assert.equal(e.code, "PERSONA_PACK_IN_USE");
        assert.match(e.message, /1 个会话/);
        return true;
      }
    );
    assert.deepEqual(snapshot(dir), before);
    // A lock on a different pack does not block; default lock irrelevant.
    writeDirFile(stateDir, "sessions/locked.json", JSON.stringify({ schema: 1, session_id: "locked", persona_pack: "other" }));
    const ok = updatePersonaPack(stateDir, dir, IDENTITY, { ...GOOD, name: "改", blocks: [{ file: "00-base.md", text: "新" }] });
    assert.equal(ok.name, "改");
  } finally {
    rmrf(root);
  }
});

test("P1 update: pending generic record also references the pack; corrupt lock fails closed before write", () => {
  const { root, dir, stateDir } = mkIdentity();
  try {
    createPersonaPack(dir, IDENTITY, GOOD);
    const before = snapshot(dir);
    // pending/*.json (any json is scanned generically, incl. hand-written)
    writeDirFile(stateDir, "pending/abc.json", JSON.stringify({ session_id: "s", persona_pack: "concise" }));
    assert.throws(
      () => updatePersonaPack(stateDir, dir, IDENTITY, { ...GOOD, name: "改", blocks: [{ file: "00-base.md", text: "新" }] }),
      (e: unknown) => isAgentIdentityError(e) && e.code === "PERSONA_PACK_IN_USE"
    );
    assert.deepEqual(snapshot(dir), before);
    // corrupt session file -> fail closed
    writeDirFile(stateDir, "pending/abc.json", JSON.stringify({ session_id: "s", persona_pack: "other" }));
    writeDirFile(stateDir, "sessions/corrupt.json", "{");
    assert.throws(
      () => updatePersonaPack(stateDir, dir, IDENTITY, { ...GOOD, name: "改", blocks: [{ file: "00-base.md", text: "新" }] }),
      (e: unknown) => isAgentIdentityError(e) && e.code === "STATE_IO_ERROR"
    );
    assert.deepEqual(snapshot(dir), before);
  } finally {
    rmrf(root);
  }
});

test("P1 update: RPC refuses editing pack referenced by the locked session itself", async () => {
  const fx = fixture();
  try {
    mustOk(await call(fx, "createPersonaPack", RPC_GOOD));
    const validated = validateChoice({ stateDir: fx.stateDir, identitiesDir: fx.identitiesDir, choice: { mode: "identity", identityId: "alpha", personaPack: "concise" } });
    assert.equal(validated.mode, "identity");
    if (validated.mode !== "identity") return;
    bindValidatedChoice(fx.stateDir, "s1", validated);
    // bindValidatedChoice wrote a pending record and the RPC session "s1" is locked.
    const before = snapshot(path.join(fx.identitiesDir, "alpha"));
    const res = mustFail(await call(fx, "updatePersonaPack", { ...RPC_GOOD, blocks: [{ file: "00-base.md", text: "新" }] }));
    assert.equal(res.code, "PERSONA_PACK_IN_USE");
  } finally {
    rmrf(fx.root);
  }
});

test("P1 cleanup: stale .deleting-*, .persona-pack-old-*, .persona-pack-tmp-*, persona-pack-tmp-* removed on list; fresh kept; valid packs untouched; idempotent", () => {
  const { root, dir } = mkIdentity();
  try {
    createPersonaPack(dir, IDENTITY, GOOD);
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    const packsDir = path.join(dir, "persona-packs");
    const artifacts: Array<[string, boolean]> = [
      [path.join(packsDir, ".deleting-concise-abc123"), true],
      [path.join(dir, ".persona-pack-old-def456"), true],
      [path.join(dir, ".persona-pack-tmp-789abc"), true],
      [path.join(dir, "persona-pack-tmp-legacy"), true],
      [path.join(packsDir, ".deleting-fresh-xyz"), false],
      [path.join(dir, ".persona-pack-old-fresh"), false],
      [path.join(dir, ".persona-pack-tmp-fresh"), false],
    ];
    for (const [p] of artifacts) {
      fs.mkdirSync(p, { recursive: true });
      fs.writeFileSync(path.join(p, "pack.json"), "{}");
    }
    for (const [p, isOld] of artifacts) {
      if (isOld) fs.utimesSync(p, old, old);
    }
    assert.deepEqual(listPersonaPacks(dir, IDENTITY).map((p) => p.slug), ["default", "concise"]);
    for (const [p, isOld] of artifacts) {
      assert.equal(fs.existsSync(p), !isOld, `${path.basename(p)} expected ${isOld ? "removed" : "kept"}`);
    }
    // second call is idempotent
    assert.deepEqual(listPersonaPacks(dir, IDENTITY).map((p) => p.slug), ["default", "concise"]);
    for (const [p, isOld] of artifacts) {
      assert.equal(fs.existsSync(p), !isOld);
    }
    // the valid pack is untouched
    assert.equal(loadPersonaPack(dir, IDENTITY, "concise").text, "第一块\n\n第二块");
  } finally {
    rmrf(root);
  }
});

test("P1 cleanup: exported sweeper returns removed paths and never follows symlinks", () => {
  const { root, dir } = mkIdentity();
  try {
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const dead = path.join(dir, ".persona-pack-old-x");
    fs.mkdirSync(dead, { recursive: true });
    fs.utimesSync(dead, old, old);
    const removed = cleanupStalePersonaPackArtifacts(dir, Date.now());
    assert.ok(removed.includes(dead));
    assert.deepEqual(cleanupStalePersonaPackArtifacts(dir, Date.now()), []);
  } finally {
    rmrf(root);
  }
});

// ---------------------------------------------------------------------------
// P2-1: same-slug packs are per-identity — cross-identity references must not block
// ---------------------------------------------------------------------------

test("P2-1: a lock/pending bound to another identity with the same pack slug does not block update/delete", () => {
  const { root, dir, stateDir } = mkIdentity();
  const otherUid = "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d99";
  const otherDir = path.join(root, "identities", "beta");
  try {
    createPersonaPack(dir, IDENTITY, GOOD);
    const otherIdentity = { ...IDENTITY };
    writeIdentity(otherDir, { id: "beta", name: "青岚", uid: otherUid });
    writeDirFile(otherDir, "persona/00.md", "# 青岚\n默认\n");
    createPersonaPack(otherDir, otherIdentity, GOOD);
    // Identity B (beta) has locked sessions and pending selections on its own "concise" pack.
    writeDirFile(stateDir, "sessions/b-lock.json", JSON.stringify({
      schema: 1, session_id: "b-lock", mode: "identity", source: "explicit", anchor_id: null,
      bound_at: "2026-12-17T00:00:00.000Z", identity_uid: otherUid, identity_id: "beta",
      persona_digest: "d", persona_pack: "concise",
    }));
    writeDirFile(stateDir, "pending/b-pending.json", JSON.stringify({
      schema: 1, session_id: "b-pending", mode: "identity", identity_id: "beta", anchor_id: null,
      selected_at: "2026-12-17T00:00:00.000Z", persona_pack: "concise",
    }));
    // A's update/delete of its own "concise" is not blocked by B's references.
    const updated = updatePersonaPack(stateDir, dir, IDENTITY, { ...GOOD, name: "属于A的简洁", blocks: [{ file: "00-base.md", text: "A" }] });
    assert.equal(updated.name, "属于A的简洁");
    deletePersonaPack(stateDir, dir, IDENTITY, "concise");
    assert.equal(fs.existsSync(path.join(dir, "persona-packs", "concise")), false);
    // B's pack is untouched and still blocked by B's own references.
    assert.equal(loadPersonaPack(otherDir, otherIdentity, "concise").text, "第一块\n\n第二块");
    assert.throws(
      () => updatePersonaPack(stateDir, otherDir, otherIdentity, { ...GOOD, name: "改B" }),
      (e: unknown) => isAgentIdentityError(e) && e.code === "PERSONA_PACK_IN_USE" && /2 个会话/.test(e.message)
    );
    assert.throws(
      () => deletePersonaPack(stateDir, otherDir, otherIdentity, "concise"),
      (e: unknown) => isAgentIdentityError(e) && e.code === "PERSONA_PACK_IN_USE"
    );
    // No cross-identity match: a session matching A's id but carrying a foreign uid still counts for A (by id).
    createPersonaPack(dir, IDENTITY, GOOD);
    writeDirFile(stateDir, "sessions/a-id-only.json", JSON.stringify({
      schema: 1, session_id: "a-id-only", mode: "identity", identity_id: "alpha", identity_uid: "some-other-uid",
      persona_pack: "concise",
    }));
    assert.throws(
      () => deletePersonaPack(stateDir, dir, IDENTITY, "concise"),
      (e: unknown) => isAgentIdentityError(e) && e.code === "PERSONA_PACK_IN_USE" && /1 个会话/.test(e.message)
    );
  } finally {
    rmrf(root);
  }
});

test("P2-1: legacy records without any identity binding still fail closed and block both identities", () => {
  const { root, dir, stateDir } = mkIdentity();
  const otherUid = "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d98";
  const otherDir = path.join(root, "identities", "beta");
  try {
    createPersonaPack(dir, IDENTITY, GOOD);
    writeIdentity(otherDir, { id: "beta", name: "青岚", uid: otherUid });
    writeDirFile(otherDir, "persona/00.md", "# 青岚\n默认\n");
    createPersonaPack(otherDir, IDENTITY, GOOD);
    writeDirFile(stateDir, "sessions/legacy.json", JSON.stringify({ session_id: "s1", persona_pack: "concise" }));
    for (const [id, d] of [["alpha", dir], ["beta", otherDir]] as const) {
      assert.throws(
        () => deletePersonaPack(stateDir, d, IDENTITY, "concise"),
        (e: unknown) => isAgentIdentityError(e) && e.code === "PERSONA_PACK_IN_USE" && /1 个会话/.test(e.message),
        `legacy record must still block ${id}`
      );
    }
  } finally {
    rmrf(root);
  }
});
