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
  warnings: string[];
}

export interface HostSessionsOptions {
  /** Lazily resolve current services (they may appear/disappear at runtime). */
  getServices: () => HostSessionServices;
  timeoutMs?: number;
  warn?: (message: string) => void;
}

const DEFAULT_TIMEOUT_MS = 2500;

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

  constructor(options: HostSessionsOptions) {
    this.getServices = options.getServices;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.warn = options.warn ?? (() => {});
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
   * Collect titles / last activity / archive set for `ids`. Never throws.
   * `archivedOverride` (the complete set returned by a just-finished write)
   * replaces the follow() baseline read.
   */
  async snapshot(
    ids: string[],
    signal: AbortSignal | undefined,
    archivedOverride?: Set<string> | null
  ): Promise<HostSessionSnapshot> {
    const out: HostSessionSnapshot = {
      titles: new Map(),
      lastActive: new Map(),
      archived: archivedOverride ?? null,
      subagentIds: new Set(),
      warnings: [],
    };
    const { sessionQuery, workspaceController } = this.services();
    const wanted = new Set(ids);

    // Titles + createdAt (last activity best effort).
    if (sessionQuery && typeof sessionQuery.readTitleSnapshots === "function" && ids.length > 0) {
      try {
        const rows = await withTimeout(
          (s) => sessionQuery.readTitleSnapshots!(ids, s),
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

    if (sessionQuery && typeof sessionQuery.listSessions === "function" && ids.length > 0) {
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
