import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { AgentIdentityError } from "./errors.js";

export interface SessionLock {
  schema: 1;
  session_id: string;
  identity_uid: string;
  identity_id: string;
  bound_at: string;
  persona_digest: string;
}

export function sessionLockPath(stateDir: string, sessionId: string): string {
  const h = createHash("sha256").update(sessionId, "utf8").digest("hex");
  return path.join(stateDir, "sessions", `${h}.json`);
}

function sha256(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

/**
 * Read an existing session lock. Returns null when absent; throws
 * `SESSION_STATE_CORRUPT` when the file is unreadable, invalid JSON, or missing
 * required fields.
 */
export function readSessionLock(
  stateDir: string,
  sessionId: string
): SessionLock | null {
  const p = sessionLockPath(stateDir, sessionId);
  if (!fs.existsSync(p)) return null;
  let raw: string;
  try {
    raw = fs.readFileSync(p, "utf8");
  } catch (err) {
    throw new AgentIdentityError(
      "SESSION_STATE_CORRUPT",
      `Cannot read session lock: ${(err as Error).message}`
    );
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new AgentIdentityError(
      "SESSION_STATE_CORRUPT",
      `Session lock is not valid JSON: ${p}`
    );
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new AgentIdentityError(
      "SESSION_STATE_CORRUPT",
      `Session lock is not an object: ${p}`
    );
  }
  const obj = data as Record<string, unknown>;
  if (obj["schema"] !== 1) {
    throw new AgentIdentityError(
      "SESSION_STATE_CORRUPT",
      `Session lock schema is not 1`
    );
  }
  if (obj["session_id"] !== sessionId) {
    throw new AgentIdentityError(
      "SESSION_STATE_CORRUPT",
      `Session lock session_id mismatch`
    );
  }
  if (typeof obj["identity_uid"] !== "string" || obj["identity_uid"] === "") {
    throw new AgentIdentityError(
      "SESSION_STATE_CORRUPT",
      `Session lock missing identity_uid`
    );
  }
  if (typeof obj["identity_id"] !== "string") {
    throw new AgentIdentityError(
      "SESSION_STATE_CORRUPT",
      `Session lock missing identity_id`
    );
  }
  if (typeof obj["persona_digest"] !== "string") {
    throw new AgentIdentityError(
      "SESSION_STATE_CORRUPT",
      `Session lock missing persona_digest`
    );
  }
  if (typeof obj["bound_at"] !== "string") {
    throw new AgentIdentityError(
      "SESSION_STATE_CORRUPT",
      `Session lock missing bound_at`
    );
  }
  return {
    schema: 1,
    session_id: obj["session_id"] as string,
    identity_uid: obj["identity_uid"] as string,
    identity_id: obj["identity_id"] as string,
    bound_at: obj["bound_at"] as string,
    persona_digest: obj["persona_digest"] as string,
  };
}

/**
 * Atomically bind a session to an identity using O_EXCL (first writer wins).
 * On an existing lock the file is re-read: same `identity_uid` is idempotent
 * (returns `{ created: false }`); a different uid throws
 * `SESSION_IDENTITY_LOCKED`; a corrupt lock throws `SESSION_STATE_CORRUPT`.
 */
export function bindSession(
  stateDir: string,
  sessionId: string,
  identityUid: string,
  identityId: string,
  personaDigest: string
): { created: boolean } {
  const p = sessionLockPath(stateDir, sessionId);
  const content =
    JSON.stringify(
      {
        schema: 1,
        session_id: sessionId,
        identity_uid: identityUid,
        identity_id: identityId,
        bound_at: new Date().toISOString(),
        persona_digest: personaDigest,
      },
      null,
      2
    ) + "\n";

  fs.mkdirSync(path.dirname(p), { recursive: true });
  let fd: number;
  try {
    fd = fs.openSync(p, "wx");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      const existing = readSessionLock(stateDir, sessionId);
      if (existing && existing.identity_uid !== identityUid) {
        throw new AgentIdentityError(
          "SESSION_IDENTITY_LOCKED",
          `Session is bound to another identity (uid ${existing.identity_uid}).`
        );
      }
      return { created: false };
    }
    throw err;
  }
  try {
    fs.writeFileSync(fd, content, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  return { created: true };
}

export function sessionHash(sessionId: string): string {
  return sha256(sessionId);
}
