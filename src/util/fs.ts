import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

export function pathExists(p: string): boolean {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

export function readTextFile(p: string): string {
  return fs.readFileSync(p, "utf8");
}

/**
 * Strip one leading UTF-8 BOM (U+FEFF) if present. Every identity / lock /
 * pack / definition JSON reader funnels through this helper (or through a
 * parser that calls it), so files saved by editors on Windows behave the same
 * wherever they are read. A BOM elsewhere is left alone; invalid JSON still
 * fails in the caller.
 */
export function stripBom(raw: string): string {
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

/** JSON.parse that tolerates exactly one leading UTF-8 BOM. */
export function parseJsonText(raw: string): unknown {
  return JSON.parse(stripBom(raw));
}

/** `readTextFile` + `stripBom`: read a UTF-8 text file without a leading BOM. */
export function readUtf8Text(p: string): string {
  return stripBom(readTextFile(p));
}

export function writeTextFile(p: string, content: string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, "utf8");
}

/**
 * Write `content` to a sibling temp file, flush it, and return a `commit`
 * function that atomically replaces `p` with it. `abort` removes the temp
 * file. Callers must call exactly one of commit/abort.
 */
export function stageTextFileAtomic(
  p: string,
  content: string
): { commit: () => void; abort: () => void } {
  const dir = path.dirname(p);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.${path.basename(p)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  );
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmp, "wx");
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure while cleaning up
      }
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore unlink failure while cleaning up
    }
    throw err;
  }
  let settled = false;
  const abort = (): void => {
    if (settled) return;
    settled = true;
    try {
      fs.unlinkSync(tmp);
    } catch {
      // already gone
    }
  };
  const commit = (): void => {
    if (settled) return;
    settled = true;
    fs.renameSync(tmp, p);
  };
  return { commit, abort };
}

/** Atomic whole-file replace: temp file in the same directory + rename. */
export function writeTextFileAtomic(p: string, content: string): void {
  const staged = stageTextFileAtomic(p, content);
  try {
    staged.commit();
  } catch (err) {
    staged.abort();
    throw err;
  }
}

/**
 * Atomically create `p` with O_EXCL. Returns true if created, false if it
 * already existed. The caller is responsible for the re-read-and-compare race
 * resolution.
 */
export function writeFileExclusive(p: string, content: string): boolean {
  const dir = path.dirname(p);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.${path.basename(p)}.${process.pid}.${randomBytes(4).toString("hex")}.excl.tmp`
  );
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmp, "wx");
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    // Publish the fully written file atomically: the final name never exists
    // with zero or partial content. Concurrent creators get EEXIST.
    try {
      fs.linkSync(tmp, p);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw err;
    }
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore cleanup failure */ }
    }
    try { fs.unlinkSync(tmp); } catch { /* already moved or never created */ }
  }
}

export function listDirectories(dir: string): string[] {
  if (!pathExists(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => path.join(dir, e.name));
}
