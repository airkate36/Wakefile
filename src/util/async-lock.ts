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

/**
 * Async single-writer lock: O_EXCL lock file holding pid + timestamp. Retries
 * with a jittered `setTimeout` (never blocks the event loop); mtime older than
 * `staleMs` is treated as abandoned and reclaimed.
 */
export async function acquireAsyncLock(
  lockPath: string,
  opts: AcquireLockOptions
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
      return {
        path: lockPath,
        release: () => {
          try {
            fs.unlinkSync(lockPath);
          } catch {
            // already removed
          }
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let stale = false;
      try {
        stale = Date.now() - fs.statSync(lockPath).mtimeMs > opts.staleMs;
      } catch {
        await asyncSleep(1);
        continue; // lock vanished between attempts
      }
      if (stale) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // another writer removed it first
        }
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
