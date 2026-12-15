import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { WakeConfig } from "../src/types.js";

export const TEST_UID = "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d11";

export function makeTempDir(prefix = "ai-test-"): string {
  const dir = path.join(os.tmpdir(), prefix + randomBytes(6).toString("hex"));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function rmrf(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

// Alias kept for the provider/export tests.
export function rmTemp(dir: string): void {
  rmrf(dir);
}

export function writeFile(p: string, content: string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, "utf8");
}

export function writeDirFile(root: string, relPath: string, content: string): void {
  writeFile(path.join(root, relPath), content);
}

export function makeIdentityDir(root: string, slug = "test"): string {
  const dir = path.join(root, slug);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function writeIdentity(
  dir: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  const cfg: Record<string, unknown> = {
    schema: 1,
    uid: TEST_UID,
    id: "test",
    name: "Test",
    ...overrides,
  };
  writeFile(
    path.join(dir, "identity.json"),
    JSON.stringify(cfg, null, 2) + "\n"
  );
  return cfg;
}

export function wakeCfg(overrides: Omit<WakeConfig, "schema"> = {}): WakeConfig {
  return { schema: 1, ...overrides };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function captureOutput(
  fn: () => Promise<unknown> | unknown
): Promise<{ stdout: string; stderr: string }> {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = ((chunk: unknown) => {
    outChunks.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => {
    errChunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    await fn();
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
  return { stdout: outChunks.join(""), stderr: errChunks.join("") };
}
