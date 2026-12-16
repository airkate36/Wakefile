import fs from "node:fs";

/**
 * Blocking-free sleep for lock/retry loops. Must be awaited; unlike
 * `Atomics.wait` on the main thread it lets timers, sockets and other
 * requests make progress while a definition lock is held by another writer.
 */
export function asyncSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

export interface AcquireLockOptions {
  /** Upper bound on how long to keep trying before failing. */
  timeoutMs: number;
  /** Acquire a lock older than this as abandoned (crashed writer). */
  staleMs: number;
  /** Error thrown when the timeout expires; receives the lock path/elapsed ms. */
  onTimeout: (lockPath: string) => Error;
}

export interface LockHandle {
  path: string;
  release: () => void;
}

/** Minimal fs surface used by the lock; injectable so TOCTOU races are testable. */
export interface LockIo {
  statSync(path: string): fs.Stats;
  unlinkSync(path: string): void;
}

const defaultLockIo: LockIo = {
  statSync: (p) => fs.statSync(p),
  unlinkSync: (p) => fs.unlinkSync(p),
};

/** Two snapshots describe the same lock file instance (not a reclaimed-and-replaced one). */
function sameLockSnapshot(a: fs.Stats, b: fs.Stats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}

/**
 * Reclaim a lock only if it is still the exact same stale file that was judged
 * abandoned. Re-stat immediately before unlinking: between the first stat and
 * the unlink another writer may have reclaimed the stale lock and created a
 * fresh one. In that case mtime/ctime/size/ino differ (or it is no longer
 * stale) and we must NOT unlink — leave the new owner's lock alone.
 */
export function reclaimStaleLock(
  lockPath: string,
  staleMs: number,
  judgedStale: fs.Stats,
  io: LockIo = defaultLockIo
): boolean {
  let current: fs.Stats;
  try {
    current = io.statSync(lockPath);
  } catch {
    return false; // already gone or unreadable — never unlink blindly
  }
  if (Date.now() - current.mtimeMs <= staleMs) return false;
  if (!sameLockSnapshot(judgedStale, current)) return false;
  try {
    io.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Async single-writer lock: O_EXCL lock file holding pid + timestamp. Retries
 * with a jittered `setTimeout` (never blocks the event loop); mtime older than
 * `staleMs` is treated as abandoned and reclaimed — but only after re-checking
 * that the file is still the same stale snapshot (see `reclaimStaleLock`).
 */
export async function acquireAsyncLock(
  lockPath: string,
  opts: AcquireLockOptions,
  io: LockIo = defaultLockIo
): Promise<LockHandle> {
  const startedAt = Date.now();
  const deadline = startedAt + opts.timeoutMs;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
      } finally {
        fs.closeSync(fd);
      }
      // Snapshot our own lock so release() never unlinks a lock that was
      // reclaimed (as stale) and replaced while we were writing.
      let owned: fs.Stats | null = null;
      try {
        owned = io.statSync(lockPath);
      } catch {
        owned = null;
      }
      return {
        path: lockPath,
        release: () => {
          try {
            if (owned !== null) {
              const current = io.statSync(lockPath);
              if (!sameLockSnapshot(owned, current)) return; // not ours anymore
            }
            io.unlinkSync(lockPath);
          } catch {
            // already removed
          }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let judged: fs.Stats;
      try {
        judged = io.statSync(lockPath);
      } catch {
        await asyncSleep(1);
        continue; // lock vanished between attempts
      }
      if (Date.now() - judged.mtimeMs > opts.staleMs) {
        reclaimStaleLock(lockPath, opts.staleMs, judged, io);
        await asyncSleep(0);
        continue;
      }
      if (Date.now() >= deadline) {
        throw opts.onTimeout(lockPath);
      }
      const remaining = deadline - Date.now();
      await asyncSleep(Math.min(10 + Math.floor(Math.random() * 15), Math.max(1, remaining)));
    }
  }
}
