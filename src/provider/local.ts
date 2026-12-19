import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { AgentIdentityError } from "../errors.js";
import type {
  MemoryItem,
  MemoryItemInput,
  MemoryProvider,
  Namespace,
  ProviderInfo,
  RecallRequest,
  RememberOptions
} from "../types.js";

const LOCAL_MEMORY_FILE = "local-memory.jsonl";
// data_dir is portable config, so reject absolute syntax from either platform
// even when the current host's path.isAbsolute does not recognise it.
const ABSOLUTE_DATA_DIR = /^(?:[A-Za-z]:|[\\/])/;

/**
 * Built-in demonstration provider: reads JSONL files from a `data_dir`
 * (relative to the identity directory) and does case-insensitive substring
 * matching. `remember` appends one JSON object per line to
 * `local-memory.jsonl` (with sequential idempotency by `idempotency_key`).
 * This is explicitly NOT a production memory engine — it has no vector
 * search, no scoring, no decay, and no concurrent/multi-process write lock.
 */
export class LocalProvider implements MemoryProvider {
  readonly #identityDir: string;
  readonly #dataDir: string;

  constructor(identityDir: string, dataDir: string) {
    if (ABSOLUTE_DATA_DIR.test(dataDir)) {
      throw new AgentIdentityError(
        "SCHEMA_INVALID",
        `local data_dir must be relative to the identity directory (got "${dataDir}")`
      );
    }
    const segments = dataDir.split(/[\\/]/).filter((s) => s.length > 0);
    if (segments.some((s) => s === "..")) {
      throw new AgentIdentityError(
        "SCHEMA_INVALID",
        `local data_dir must stay inside the identity directory (got "${dataDir}")`
      );
    }
    this.#identityDir = identityDir;
    this.#dataDir = resolve(identityDir, dataDir);
  }

  info(): Promise<ProviderInfo> {
    return Promise.resolve({
      api: 1,
      capabilities: ["recall", "remember"],
      isolation: "per-identity-dir"
    });
  }

  recall(req: RecallRequest): Promise<MemoryItem[]> {
    if (req.signal.aborted) {
      return Promise.reject(
        req.signal.reason instanceof AgentIdentityError
          ? req.signal.reason
          : new AgentIdentityError("PROVIDER_TIMEOUT", "recall was aborted")
      );
    }

    const needle = req.query.toLowerCase();
    const scope =
      req.anchor_scope !== undefined ? new Set(req.anchor_scope) : null;
    const items: MemoryItem[] = [];

    let files: string[];
    try {
      files = readdirSync(this.#dataDir)
        .filter((f) => f.endsWith(".jsonl"))
        .sort();
    } catch {
      // Missing data_dir means no memories, matching an empty provider store.
      return Promise.resolve(items);
    }

    for (const file of files) {
      const abs = join(this.#dataDir, file);
      const source = relative(this.#identityDir, abs).replace(/\\/g, "/");
      let content: string;
      try {
        content = readFileSync(abs, "utf8");
      } catch {
        continue;
      }
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.length === 0) {
          continue;
        }
        let obj: unknown;
        try {
          obj = JSON.parse(trimmed);
        } catch {
          continue; // skip malformed lines
        }
        if (
          obj === null ||
          typeof obj !== "object" ||
          Array.isArray(obj)
        ) {
          continue;
        }
        const record = obj as Record<string, unknown>;
        if (
          typeof record.text !== "string" ||
          record.text.trim().length === 0
        ) {
          continue;
        }
        if (!record.text.toLowerCase().includes(needle)) {
          continue;
        }
        const item = mapItem(record, source);
        if (scope !== null) {
          const sid = item.meta?.["session_id"];
          if (typeof sid !== "string" || sid === "" || !scope.has(sid)) {
            continue;
          }
        }
        items.push(item);
      }
    }

    return Promise.resolve(items.slice(0, req.limit));
  }

  async remember(
    namespace: Namespace,
    item: MemoryItemInput,
    options: RememberOptions
  ): Promise<{ id?: string } | void> {
    void namespace;
    if (options.signal.aborted) {
      throw options.signal.reason instanceof AgentIdentityError
        ? options.signal.reason
        : new AgentIdentityError("PROVIDER_TIMEOUT", "remember was aborted");
    }
    if (typeof item.text !== "string" || item.text.trim().length === 0) {
      throw new AgentIdentityError(
        "INVALID_ARGS",
        "Memory text must not be empty."
      );
    }
    // v1.5.4: the local provider has a fixed JSONL schema; write metadata that
    // it cannot store is a hard error rather than a silent drop.
    if (item.keywords !== undefined) {
      throw new AgentIdentityError(
        "MEMORY_FIELD_UNSUPPORTED",
        "local provider 不支持 keywords 字段"
      );
    }
    if (item.importance !== undefined) {
      throw new AgentIdentityError(
        "MEMORY_FIELD_UNSUPPORTED",
        "local provider 不支持 importance 字段"
      );
    }

    const file = join(this.#dataDir, LOCAL_MEMORY_FILE);
    try {
      mkdirSync(this.#dataDir, { recursive: true });
      // Sequential idempotency: scan every JSONL file the recall side can see.
      for (const name of readdirSync(this.#dataDir)
        .filter((f) => f.endsWith(".jsonl"))
        .sort()) {
        const content = readFileSync(join(this.#dataDir, name), "utf8");
        for (const line of content.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed.length === 0) continue;
          let record: unknown;
          try {
            record = JSON.parse(trimmed);
          } catch {
            continue; // ignore malformed lines, same as recall
          }
          if (record === null || typeof record !== "object" || Array.isArray(record)) {
            continue;
          }
          const obj = record as Record<string, unknown>;
          const meta =
            obj.meta !== null && typeof obj.meta === "object"
              ? (obj.meta as Record<string, unknown>)
              : undefined;
          const key = obj.idempotency_key ?? meta?.idempotency_key;
          if (key !== options.idempotencyKey) continue;
          return typeof obj.id === "string" && obj.id.length > 0
            ? { id: obj.id }
            : {};
        }
      }

      const record: Record<string, unknown> = {
        id: randomUUID(),
        text: item.text,
        source: item.source ?? "local",
        created_at: item.created_at ?? new Date().toISOString(),
        meta: item.meta ?? {},
        idempotency_key: options.idempotencyKey
      };
      let prefix = "";
      if (existsSync(file)) {
        const existing = readFileSync(file, "utf8");
        if (existing.length > 0 && !existing.endsWith("\n")) {
          prefix = "\n";
        }
      }
      appendFileSync(file, prefix + JSON.stringify(record) + "\n", "utf8");
      return { id: record.id as string };
    } catch (error) {
      if (error instanceof AgentIdentityError) throw error;
      throw new AgentIdentityError(
        "PROVIDER_ERROR",
        `failed to write local memory: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }
}

function mapItem(
  record: Record<string, unknown>,
  fileSource: string
): MemoryItem {
  const item: MemoryItem = { text: record.text as string };

  if (record.id !== undefined && record.id !== null) {
    item.id = String(record.id);
  }
  if (
    typeof record.source === "string" &&
    record.source.length > 0 &&
    !isAbsolute(record.source)
  ) {
    item.source = record.source;
  } else {
    item.source = fileSource;
  }
  if (typeof record.created_at === "string") {
    item.created_at = record.created_at;
  }
  if (typeof record.score === "number" && Number.isFinite(record.score)) {
    item.score = record.score;
  }
  if (record.meta !== undefined && record.meta !== null && typeof record.meta === "object") {
    item.meta = record.meta as Record<string, unknown>;
  }
  return item;
}
