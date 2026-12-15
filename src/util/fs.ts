import fs from "node:fs";
import path from "node:path";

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

export function writeTextFile(p: string, content: string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, "utf8");
}

/**
 * Atomically create `p` with O_EXCL. Returns true if created, false if it
 * already existed. The caller is responsible for the re-read-and-compare race
 * resolution.
 */
export function writeFileExclusive(p: string, content: string): boolean {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  let fd: number;
  try {
    fd = fs.openSync(p, "wx");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  try {
    fs.writeFileSync(fd, content, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

export function listDirectories(dir: string): string[] {
  if (!pathExists(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => path.join(dir, e.name));
}
