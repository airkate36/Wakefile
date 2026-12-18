/**
 * v0.4.2: read-mostly adapter over DSH Host services used by the "接续旧对话"
 * list (session titles, last activity, archive state, archive/unarchive).
 *
 * Every service is optional and every call is bounded by a timeout plus the
 * caller's AbortSignal. Failures never throw out of `snapshot()`: the result
 * degrades explicitly (`archived: null` means "unknown", never "false").
 * Warnings are sanitized (service name + short reason, no paths/ids/content).
 *
 * Nothing here touches identity locks or any plugin state file.
 */

export interface HostSessionQueryLike {
  listSessions?(signal?: AbortSignal): Promise<unknown> | unknown;
  readTitleSnapshots?(ids: string[], signal?: AbortSignal): Promise<unknown> | unknown;
  readSession?(sessionId: string, signal?: AbortSignal): Promise<unknown> | unknown;
}

export interface HostWorkspaceControllerLike {
  archiveSession?(input: { sessionId: string }): Promise<unknown> | unknown;
  unarchiveSession?(input: { sessionId: string }): Promise<unknown> | unknown;
  follow?(signal?: AbortSignal): unknown;
}

export interface HostSessionServices {
  sessionQuery?: HostSessionQueryLike | null;
  workspaceController?: HostWorkspaceControllerLike | null;
}

export interface HostSessionSnapshot {
  /** sessionId -> title; ids without a readable title are absent. */
  titles: Map<string, string>;
  /** sessionId -> ISO time of last known activity (createdAt fallback absent). */
  lastActive: Map<string, string>;
  /** Archived session ids; null when the Host archive state could not be read. */
  archived: Set<string> | null;
  /** Internal DSH sessions (delegations) that must not appear as user conversations. */
  subagentIds: Set<string>;
  /** sessionId -> deterministic one-line gist (first real user input + last assistant text). */
  gists: Map<string, string>;
  warnings: string[];
}

/** One extracted conversation trunk line (a truncated excerpt for the detail view). */
export interface HostSessionTrunk {
  /** "user" | "assistant" — who produced the text. */
  role: "user" | "assistant";
  text: string;
}

/** Deterministic extraction from a session log: gist plus detail-view trunks. */
export interface HostSessionGist {
  /** ≤ ~100 chars: `用户问：…；最后：…`, or null when nothing usable was found. */
  gist: string | null;
  /** Up to 4 excerpts: first real user input, last 1-3 user inputs, last assistant text. */
  trunks: HostSessionTrunk[];
}

/** A user-facing DSH conversation that can be chosen for a manual distill run. */
export interface HostUserSession {
  sessionId: string;
  title: string;
  lastActive: string | null;
  archived: boolean;
}

export interface HostUserSessionList {
  sessions: HostUserSession[];
  warnings: string[];
}

const MAX_GIST_CHARS = 100;
const MAX_TRUNK_CHARS = 220;
const MAX_TRUNKS = 4;

/** Join the text blocks of a DSH message `content` array into one trimmed string. */
function contentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block["type"] === "text" && typeof block["text"] === "string") {
      const t = block["text"].trim();
      if (t !== "") parts.push(t);
    }
  }
  return parts.join(" ").trim();
}

function clip(text: string, max: number): string {
  const t = text.trim();
  const chars = Array.from(t);
  return chars.length <= max ? t : `${chars.slice(0, max - 1).join("")}…`;
}

function toTrunk(role: "user" | "assistant", text: string): HostSessionTrunk | null {
  const t = text.trim();
  if (t === "") return null;
  return { role, text: clip(t, MAX_TRUNK_CHARS) };
}

/**
 * Deterministic (no LLM) gist from a DSH session event list:
 *  - 起因 = the first real user input (`user/message` with `source.kind === "user"`).
 *  - 结果 = the last assistant text (`assistant/message`).
 * Injected inputs (wake / memory / reminders / relays) carry other `source.kind`
 * values or a `form` and are skipped. Never throws.
 */
export function extractGistFromEvents(events: unknown): HostSessionGist {
  const out: HostSessionGist = { gist: null, trunks: [] };
  if (!Array.isArray(events)) return out;
  let firstUser: string | null = null;
  const userTexts: string[] = [];
  let lastAssistant: string | null = null;
  for (const raw of events) {
    if (!isRecord(raw)) continue;
    const type = raw["type"];
    const data = raw["data"];
    if (type === "user/message" && isRecord(data)) {
      const source = data["source"];
      if (!isRecord(source) || source["kind"] !== "user") continue;
      const text = contentText(data["content"]);
      if (text === "") continue;
      if (firstUser === null) firstUser = text;
      userTexts.push(text);
    } else if (type === "assistant/message" && isRecord(data)) {
      const message = data["message"];
      const text = isRecord(message) ? contentText(message["content"]) : "";
      if (text !== "") lastAssistant = text;
    }
  }
  // Detail-view trunks: first user input + last 1-3 user inputs + last assistant text.
  const trunks: HostSessionTrunk[] = [];
  if (firstUser !== null) {
    const first = toTrunk("user", firstUser);
    if (first) trunks.push(first);
  }
  const assistantSlots = lastAssistant !== null ? 1 : 0;
  const userSlots = Math.max(0, MAX_TRUNKS - (firstUser !== null ? 1 : 0) - assistantSlots);
  const extraUsers = userSlots > 0 ? userTexts.filter((t) => t !== firstUser).slice(-userSlots) : [];
  for (const t of extraUsers) {
    const trunk = toTrunk("user", t);
    if (trunk) trunks.push(trunk);
  }
  if (lastAssistant !== null) {
    const last = toTrunk("assistant", lastAssistant);
    if (last) trunks.push(last);
  }
  out.trunks = trunks;
  if (firstUser !== null || lastAssistant !== null) {
    const parts: string[] = [];
    if (firstUser !== null) parts.push(`用户问：${clip(firstUser, 56)}`);
    if (lastAssistant !== null) parts.push(`最后：${clip(lastAssistant, 56)}`);
    const raw = parts.join("；");
    out.gist = raw.length <= MAX_GIST_CHARS ? raw : `${raw.slice(0, MAX_GIST_CHARS - 1)}…`;
  }
  return out;
}

export interface HostSessionsOptions {
  /** Lazily resolve current services (they may appear/disappear at runtime). */
  getServices: () => HostSessionServices;
  timeoutMs?: number;
  warn?: (message: string) => void;
  /** v0.4.3 hotfix2: TTL (ms) for complete snapshots. Default 2000. */
  snapshotTtlMs?: number;
  /** v0.4.3 hotfix2: shorter TTL (ms) for partial / degraded snapshots. Default 1000. */
  degradedSnapshotTtlMs?: number;
  /** v0.4.3 hotfix2: maximum cached snapshot keys. Default 8. */
  maxSnapshotKeys?: number;
  /** v0.4.3 hotfix2: maximum concurrent readSession calls inside one snapshot. Default 4. */
  readSessionConcurrency?: number;
}

const DEFAULT_TIMEOUT_MS = 2500;
const DEFAULT_SNAPSHOT_TTL_MS = 2000;
const DEFAULT_DEGRADED_SNAPSHOT_TTL_MS = 1000;
const DEFAULT_MAX_SNAPSHOT_KEYS = 8;
const DEFAULT_READ_SESSION_CONCURRENCY = 4;

interface SnapshotCacheEntry {
  snapshot: HostSessionSnapshot;
  expiresAt: number;
}

interface SnapshotFlight {
  promise: Promise<HostSessionSnapshot>;
  controller: AbortController;
  waiters: number;
  done: boolean;
}

function cloneSnapshot(snap: HostSessionSnapshot): HostSessionSnapshot {
  return {
    titles: new Map(snap.titles),
    lastActive: new Map(snap.lastActive),
    archived: snap.archived === null ? null : new Set(snap.archived),
    subagentIds: new Set(snap.subagentIds),
    gists: new Map(snap.gists),
    warnings: [...snap.warnings],
  };
}

function abortedSnapshot(): HostSessionSnapshot {
  return {
    titles: new Map(),
    lastActive: new Map(),
    archived: null,
    subagentIds: new Set(),
    gists: new Map(),
    warnings: ["snapshot aborted"],
  };
}

function degradedSnapshot(reason: string): HostSessionSnapshot {
  return {
    titles: new Map(),
    lastActive: new Map(),
    archived: null,
    subagentIds: new Set(),
    gists: new Map(),
    warnings: [reason],
  };
}

export class HostArchiveError extends Error {
  constructor(
    readonly reason: "unavailable" | "failed" | "timeout" | "aborted",
    message: string
  ) {
    super(message);
    this.name = "HostArchiveError";
  }
}

function sanitize(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  // Keep only a short, path-free reason.
  const flat = raw.replace(/[A-Za-z]:[\\/][^\s]*/g, "<path>").replace(/\s+/g, " ").trim();
  return flat.length > 80 ? `${flat.slice(0, 79)}…` : flat;
}

async function withTimeout<T>(
  run: (signal: AbortSignal) => Promise<T> | T,
  ms: number,
  parent: AbortSignal | undefined
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onParentAbort: (() => void) | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new HostArchiveError("timeout", "Host call timed out"));
    }, ms);
    if (parent) {
      if (parent.aborted) {
        controller.abort();
        reject(new HostArchiveError("aborted", "Request was aborted"));
      } else {
        onParentAbort = () => {
          controller.abort();
          reject(new HostArchiveError("aborted", "Request was aborted"));
        };
        parent.addEventListener("abort", onParentAbort, { once: true });
      }
    }
  });
  try {
    return await Promise.race([Promise.resolve().then(() => run(controller.signal)), guard]);
  } finally {
    if (timer) clearTimeout(timer);
    if (parent && onParentAbort) parent.removeEventListener("abort", onParentAbort);
    // Release any pending guard rejection from the loser side.
    guard.catch(() => {});
  }
}

function toIso(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof value === "string" && value !== "") {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function idSet(value: unknown): Set<string> | null {
  if (!Array.isArray(value)) return null;
  const out = new Set<string>();
  for (const v of value) if (typeof v === "string") out.add(v);
  return out;
}

export class HostSessionsAdapter {
  private readonly getServices: () => HostSessionServices;
  private readonly timeoutMs: number;
  private readonly warn: (message: string) => void;
  private readonly snapshotTtlMs: number;
  private readonly degradedSnapshotTtlMs: number;
  private readonly maxSnapshotKeys: number;
  private readonly readSessionConcurrency: number;
  /** v0.4.3 hotfix2: short-lived, per-adapter snapshot cache keyed by canonical ids. */
  private readonly cache = new Map<string, SnapshotCacheEntry>();
  /** v0.4.3 hotfix2: in-flight snapshots by canonical key (single-flight). */
  private readonly flights = new Map<string, SnapshotFlight>();

  constructor(options: HostSessionsOptions) {
    this.getServices = options.getServices;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.warn = options.warn ?? (() => {});
    this.snapshotTtlMs = Math.max(0, options.snapshotTtlMs ?? DEFAULT_SNAPSHOT_TTL_MS);
    this.degradedSnapshotTtlMs = Math.max(0, options.degradedSnapshotTtlMs ?? DEFAULT_DEGRADED_SNAPSHOT_TTL_MS);
    this.maxSnapshotKeys = Math.max(1, Math.floor(options.maxSnapshotKeys ?? DEFAULT_MAX_SNAPSHOT_KEYS));
    this.readSessionConcurrency = Math.max(1, Math.floor(options.readSessionConcurrency ?? DEFAULT_READ_SESSION_CONCURRENCY));
  }

  /**
   * v0.4.3 hotfix2: drop every cached snapshot and cancel/detach in-flight
   * baseline snapshots so nothing started before the change can repopulate the
   * cache with stale data (archive/unarchive writes call this on success).
   */
  invalidate(): void {
    this.cache.clear();
    const flights = [...this.flights.values()];
    this.flights.clear();
    for (const flight of flights) {
      if (!flight.done) flight.controller.abort();
    }
  }

  private storeCache(key: string, snapshot: HostSessionSnapshot, expiresAt: number): void {
    this.cache.delete(key);
    this.cache.set(key, { snapshot, expiresAt });
    while (this.cache.size > this.maxSnapshotKeys) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  private services(): HostSessionServices {
    try {
      return this.getServices() ?? {};
    } catch {
      return {};
    }
  }

  /** Whether archive/unarchive can be attempted at all. */
  canArchive(): boolean {
    const wc = this.services().workspaceController;
    return !!wc && typeof wc.archiveSession === "function" && typeof wc.unarchiveSession === "function";
  }

  /**
   * v1.3.0: user-facing conversations for the global 「现在整理」 picker.
   * Subagent sessions are excluded. Never throws: missing services degrade to
   * an empty list with an explicit warning.
   */
  async listUserSessions(signal?: AbortSignal): Promise<HostUserSessionList> {
    const { sessionQuery } = this.services();
    if (!sessionQuery || typeof sessionQuery.listSessions !== "function") {
      return { sessions: [], warnings: ["sessionQuery unavailable"] };
    }
    let rows: unknown;
    try {
      rows = await withTimeout((s) => sessionQuery.listSessions!(s), this.timeoutMs, signal);
    } catch {
      return { sessions: [], warnings: ["sessionQuery.listSessions failed"] };
    }
    if (!Array.isArray(rows)) return { sessions: [], warnings: ["session list unavailable"] };
    const ids: string[] = [];
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const header = row["header"];
      if (!isRecord(header) || typeof header["id"] !== "string") continue;
      if (header["origin"] === "subagent") continue;
      if (!ids.includes(header["id"])) ids.push(header["id"]);
    }
    if (ids.length === 0) return { sessions: [], warnings: [] };
    const snap = await this.snapshot(ids, signal, undefined, false);
    const sessions = ids.map((sessionId) => ({
      sessionId,
      title: snap.titles.get(sessionId) || sessionId,
      lastActive: snap.lastActive.get(sessionId) ?? null,
      archived: snap.archived ? snap.archived.has(sessionId) : false,
    }));
    sessions.sort((a, b) => (b.lastActive || "").localeCompare(a.lastActive || ""));
    return { sessions, warnings: snap.warnings };
  }

  /**
   * Collect titles / last activity / archive set for `ids`. Never throws.
   * `archivedOverride` (the complete set returned by a just-finished write)
   * replaces the follow() baseline read.
   */
  async snapshot(
    ids: string[],
    signal: AbortSignal | undefined,
    archivedOverride?: Set<string> | null,
    includeGists = true
  ): Promise<HostSessionSnapshot> {
    // An explicit archive-set override (returned by a just-finished write) is
    // never cached or shared: it describes a one-off post-write state.
    if ((archivedOverride !== undefined && archivedOverride !== null) || !includeGists) {
      return this.computeSnapshot(ids, signal, archivedOverride, includeGists);
    }
    if (signal?.aborted) return abortedSnapshot();

    const unique = [...new Set(ids)];
    const key = JSON.stringify([...unique].sort());
    const now = Date.now();
    const cached = this.cache.get(key);
    if (cached) {
      if (cached.expiresAt > now) {
        // LRU touch: most recently used key moves to the end.
        this.cache.delete(key);
        this.cache.set(key, cached);
        return cloneSnapshot(cached.snapshot);
      }
      this.cache.delete(key);
    }

    let flight = this.flights.get(key);
    if (!flight || flight.done) {
      const controller = new AbortController();
      const entry: SnapshotFlight = {
        promise: Promise.resolve(degradedSnapshot("snapshot failed")),
        controller,
        waiters: 0,
        done: false,
      };
      const promise = Promise.resolve()
        .then(() => this.computeSnapshot(unique, controller.signal, undefined, true))
        .catch(() => degradedSnapshot("snapshot failed"))
        .then((snap) => {
          entry.done = true;
          if (this.flights.get(key) === entry) {
            this.flights.delete(key);
            // v0.4.3 hotfix2: only real warnings (timeouts, service failures)
            // shorten the TTL. A missing optional service (e.g. workspace
            // controller with no archive support) is a stable answer and
            // keeps the full TTL.
            const degraded = snap.warnings.length > 0;
            const ttl = degraded ? this.degradedSnapshotTtlMs : this.snapshotTtlMs;
            if (ttl > 0) this.storeCache(key, snap, Date.now() + ttl);
          }
          return snap;
        });
      entry.promise = promise;
      this.flights.set(key, entry);
      flight = entry;
    }

    const shared = flight;
    shared.waiters += 1;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      shared.waiters -= 1;
    };
    try {
      // A caller's own abort only detaches that caller. The shared work is
      // cancelled only when the last waiter has gone.
      const result = await new Promise<HostSessionSnapshot | null>((resolve) => {
        let settled = false;
        const onAbort = (): void => {
          if (settled) return;
          settled = true;
          release();
          if (shared.waiters <= 0 && !shared.done) {
            if (this.flights.get(key) === shared) this.flights.delete(key);
            shared.controller.abort();
          }
          resolve(null);
        };
        if (signal) {
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        }
        shared.promise.then((snap) => {
          if (settled) return;
          settled = true;
          if (signal) signal.removeEventListener("abort", onAbort);
          release();
          resolve(snap);
        });
      });
      if (result === null) return abortedSnapshot();
      return cloneSnapshot(result);
    } finally {
      release();
    }
  }

  /**
   * Collect titles / last activity / archive set for `ids`. Never throws.
   * `archivedOverride` (the complete set returned by a just-finished write)
   * replaces the follow() baseline read.
   */
  private async computeSnapshot(
    ids: string[],
    signal: AbortSignal | undefined,
    archivedOverride?: Set<string> | null,
    includeGists = true
  ): Promise<HostSessionSnapshot> {
    const unique = [...new Set(ids)];
    const out: HostSessionSnapshot = {
      titles: new Map(),
      lastActive: new Map(),
      archived: archivedOverride ?? null,
      subagentIds: new Set(),
      gists: new Map(),
      warnings: [],
    };
    const { sessionQuery, workspaceController } = this.services();
    const wanted = new Set(unique);

    // Titles + createdAt (last activity best effort).
    if (sessionQuery && typeof sessionQuery.readTitleSnapshots === "function" && unique.length > 0) {
      try {
        const rows = await withTimeout(
          (s) => sessionQuery.readTitleSnapshots!(unique, s),
          this.timeoutMs,
          signal
        );
        if (Array.isArray(rows)) {
          for (const row of rows) {
            if (!isRecord(row) || row["status"] !== "fulfilled" || typeof row["sessionId"] !== "string") continue;
            const value = row["value"];
            if (!isRecord(value)) continue;
            const title = value["title"];
            if (isRecord(title) && typeof title["title"] === "string" && title["title"].trim() !== "") {
              out.titles.set(row["sessionId"], title["title"].trim());
              const t = toIso(title["updatedAt"]);
              if (t) out.lastActive.set(row["sessionId"], t);
            }
          }
        }
      } catch (error) {
        this.noteFailure(out, "sessionQuery.readTitleSnapshots", error);
      }
    } else if (!sessionQuery) {
      out.warnings.push("sessionQuery unavailable");
    }

    if (sessionQuery && typeof sessionQuery.listSessions === "function" && unique.length > 0) {
      try {
        const rows = await withTimeout((s) => sessionQuery.listSessions!(s), this.timeoutMs, signal);
        if (Array.isArray(rows)) {
          for (const row of rows) {
            if (!isRecord(row)) continue;
            const header = row["header"];
            if (!isRecord(header) || typeof header["id"] !== "string") continue;
            if (header["origin"] === "subagent") out.subagentIds.add(header["id"]);
            if (!wanted.has(header["id"])) continue;
            if (out.lastActive.has(header["id"])) continue;
            const t = toIso(header["createdAt"]);
            if (t) out.lastActive.set(header["id"], t);
          }
        }
      } catch (error) {
        this.noteFailure(out, "sessionQuery.listSessions", error);
      }
    }

    // Gists: deterministic extraction from each session's first real user input
    // and last assistant text. Best-effort and bounded; failures degrade to
    // `gist: null` on that row, never blocking titles/archived state.
    // v0.4.3 hotfix2: at most `readSessionConcurrency` decompression reads in
    // flight at once (was unbounded Promise.all over every locked session).
    if (includeGists && sessionQuery && typeof sessionQuery.readSession === "function" && unique.length > 0) {
      const readSession = sessionQuery.readSession.bind(sessionQuery);
      let next = 0;
      const workers = Math.min(this.readSessionConcurrency, unique.length);
      const worker = async (): Promise<void> => {
        while (!signal?.aborted) {
          const index = next;
          next += 1;
          if (index >= unique.length) return;
          const id = unique[index]!;
          try {
            const raw = await withTimeout((s) => readSession(id, s), this.timeoutMs, signal);
            const gist = extractGistFromEvents(isRecord(raw) ? raw["events"] : undefined);
            if (gist.gist !== null) out.gists.set(id, gist.gist);
          } catch (error) {
            // per-session failure is not worth a warning per id; keep quiet.
          }
        }
      };
      await Promise.all(Array.from({ length: workers }, () => worker()));
    }

    // Archive set: workspaceController.follow() first (baseline) frame.
    if (archivedOverride === undefined || archivedOverride === null) {
      if (workspaceController && typeof workspaceController.follow === "function") {
        try {
          out.archived = await this.readArchivedBaseline(workspaceController, signal);
        } catch (error) {
          out.archived = null;
          this.noteFailure(out, "workspaceController.follow", error);
        }
      } else {
        out.warnings.push("workspaceController unavailable");
      }
    }
    return out;
  }

  private async readArchivedBaseline(
    wc: HostWorkspaceControllerLike,
    signal: AbortSignal | undefined
  ): Promise<Set<string> | null> {
    return withTimeout(
      async (s) => {
        const iterable = wc.follow!(s) as AsyncIterable<unknown> | undefined;
        if (!iterable || typeof (iterable as any)[Symbol.asyncIterator] !== "function") {
          throw new Error("follow() did not return an async iterable");
        }
        for await (const frame of iterable) {
          if (!isRecord(frame) || frame["type"] !== "baseline") continue;
          const value = frame["value"];
          const set = isRecord(value) ? idSet(value["archivedSessionIds"]) : null;
          if (!set) throw new Error("baseline frame carried no archivedSessionIds");
          return set;
        }
        throw new Error("follow() ended without a baseline frame");
      },
      this.timeoutMs,
      signal
    );
  }

  /**
   * Read one session's gist + detail trunks for the anchor detail view.
   * Returns null when the Host cannot read sessions; throws nothing on content
   * failure (empty gist is returned instead).
   */
  async gist(sessionId: string, signal: AbortSignal | undefined): Promise<HostSessionGist | null> {
    const sessionQuery = this.services().sessionQuery;
    if (!sessionQuery || typeof sessionQuery.readSession !== "function") return null;
    try {
      const raw = await withTimeout((s) => sessionQuery.readSession!(sessionId, s), this.timeoutMs, signal);
      return extractGistFromEvents(isRecord(raw) ? raw["events"] : undefined);
    } catch {
      return null;
    }
  }

  /** Archive `sessionId`; returns the complete archived-id set when reported. */
  async archive(sessionId: string, signal: AbortSignal | undefined): Promise<Set<string> | null> {
    return this.write("archiveSession", sessionId, signal);
  }

  async unarchive(sessionId: string, signal: AbortSignal | undefined): Promise<Set<string> | null> {
    return this.write("unarchiveSession", sessionId, signal);
  }

  private async write(
    method: "archiveSession" | "unarchiveSession",
    sessionId: string,
    signal: AbortSignal | undefined
  ): Promise<Set<string> | null> {
    const wc = this.services().workspaceController;
    if (!wc || typeof wc[method] !== "function") {
      throw new HostArchiveError("unavailable", "Host archive service is unavailable");
    }
    try {
      const result = await withTimeout(
        () => wc[method]!({ sessionId }),
        this.timeoutMs,
        signal
      );
      // A successful write can change the follow() baseline archive set.
      this.invalidate();
      if (isRecord(result)) return idSet(result["archivedSessionIds"]);
      return null;
    } catch (error) {
      if (error instanceof HostArchiveError) throw error;
      throw new HostArchiveError("failed", sanitize(error));
    }
  }

  private noteFailure(out: HostSessionSnapshot, what: string, error: unknown): void {
    const reason = error instanceof HostArchiveError ? error.reason : sanitize(error);
    const message = `${what} failed (${reason})`;
    out.warnings.push(message);
    this.warn(message);
  }
}
