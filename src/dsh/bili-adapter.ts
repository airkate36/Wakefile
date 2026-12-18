/**
 * Optional coexistence adapter for billion-context (bili).
 *
 * Wakefile does not depend on bili: when bili is absent this is a no-op and
 * DSH's native compaction remains the path. When bili is installed, its user
 * config protects the identity wake marker from being folded away. We only
 * add the marker prefixes to `compress.protectedUserPatterns`; all other bili
 * settings are preserved, and the old prefix is kept for legacy wakes.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const BILI_PROTECTED_PATTERNS = ["<!-- wakefile:", "<!-- agent-identity:"] as const;
export const DEFAULT_BILI_PORT = 18787;

export interface BiliProtectionOptions {
  configPath?: string;
  portFile?: string;
  reload?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface BiliProtectionResult {
  detected: boolean;
  changed: boolean;
  reloaded: boolean;
  reason?: string;
  backupPath?: string;
  port?: number;
}

/** Read-only view of the local bili config used by Settings. No secrets are exposed. */
export interface BiliStatus {
  configPath: string;
  configExists: boolean;
  valid: boolean;
  error?: string;
  protectedPatterns: string[];
  hasWakefilePattern: boolean;
  hasLegacyPattern: boolean;
  port: number;
  portFromFile: boolean;
}

function defaultConfigPath(home: string): string {
  return path.join(home, ".config", "billion-context", "billion-context.json");
}

function defaultPortFile(home: string): string {
  return path.join(home, ".local", "state", "billion-context", "port-zone.json");
}

function readPort(portFile: string): number | undefined {
  try {
    if (!fs.existsSync(portFile)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(portFile, "utf8")) as { lanes?: { dsh?: unknown } };
    const port = Number(parsed?.lanes?.dsh);
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
  } catch {
    return undefined;
  }
}

export function readBiliStatus(options: BiliProtectionOptions = {}): BiliStatus {
  const home = options.env?.HOME || options.env?.USERPROFILE || os.homedir();
  const configPath = options.configPath ?? defaultConfigPath(home);
  const portFile = options.portFile ?? defaultPortFile(home);
  const filePort = readPort(portFile);
  const base: BiliStatus = {
    configPath,
    configExists: false,
    valid: false,
    protectedPatterns: [],
    hasWakefilePattern: false,
    hasLegacyPattern: false,
    port: filePort ?? DEFAULT_BILI_PORT,
    portFromFile: filePort !== undefined,
  };
  try {
    if (!fs.existsSync(configPath)) return base;
    base.configExists = true;
    const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
      compress?: { protectedUserPatterns?: unknown };
    };
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      return { ...base, error: "配置根节点不是对象" };
    }
    const raw = config.compress?.protectedUserPatterns;
    if (raw !== undefined && !Array.isArray(raw)) {
      return { ...base, error: "compress.protectedUserPatterns 不是数组" };
    }
    const patterns = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
    return {
      ...base,
      valid: true,
      protectedPatterns: patterns,
      hasWakefilePattern: patterns.includes("<!-- wakefile:"),
      hasLegacyPattern: patterns.includes("<!-- agent-identity:"),
    };
  } catch (error) {
    return { ...base, error: `bili 配置读取失败：${(error as Error).message}` };
  }
}

/**
 * Merge the wake protection prefixes into bili's user config. Existing values
 * and unrelated keys are untouched. Missing bili config → `detected:false`.
 * Any file/reload error is reported as a non-throwing result: this optional
 * adapter must never stop the host from booting.
 */
export async function ensureBiliProtection(
  options: BiliProtectionOptions = {}
): Promise<BiliProtectionResult> {
  const home = options.env?.HOME || options.env?.USERPROFILE || os.homedir();
  const configPath = options.configPath ?? defaultConfigPath(home);
  const portFile = options.portFile ?? defaultPortFile(home);
  try {
    if (!fs.existsSync(configPath)) {
      return { detected: false, changed: false, reloaded: false, reason: "bili config not found" };
    }
    const raw = fs.readFileSync(configPath, "utf8");
    let config: any;
    try {
      config = JSON.parse(raw);
    } catch (error) {
      return {
        detected: true,
        changed: false,
        reloaded: false,
        reason: `invalid bili config JSON: ${(error as Error).message}`,
      };
    }
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      return { detected: true, changed: false, reloaded: false, reason: "bili config is not an object" };
    }
    const currentCompress = config.compress;
    if (currentCompress !== undefined && (!currentCompress || typeof currentCompress !== "object" || Array.isArray(currentCompress))) {
      return { detected: true, changed: false, reloaded: false, reason: "bili compress is not an object" };
    }
    const compress = currentCompress ?? (config.compress = {});
    const current = compress.protectedUserPatterns;
    if (current !== undefined && !Array.isArray(current)) {
      return { detected: true, changed: false, reloaded: false, reason: "bili protectedUserPatterns is not an array" };
    }
    const patterns: unknown[] = Array.isArray(current) ? [...current] : [];
    let changed = false;
    for (const marker of BILI_PROTECTED_PATTERNS) {
      if (!patterns.includes(marker)) {
        patterns.push(marker);
        changed = true;
      }
    }
    if (!changed) {
      return { detected: true, changed: false, reloaded: false, reason: "already protected" };
    }
    compress.protectedUserPatterns = patterns;

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupPath = `${configPath}.bak-wakefile-${stamp}`;
    fs.copyFileSync(configPath, backupPath);
    const tmpPath = `${configPath}.wakefile-tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, configPath);

    let reloaded = false;
    let port: number | undefined;
    if (options.reload !== false) {
      port = readPort(portFile) ?? DEFAULT_BILI_PORT;
      try {
        if (typeof fetch === "function") {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 2000);
          try {
            const response = await fetch(`http://127.0.0.1:${port}/__bili/config/reload`, {
              method: "POST",
              signal: controller.signal,
            });
            reloaded = response.ok;
          } finally {
            clearTimeout(timer);
          }
        }
      } catch {
        reloaded = false;
      }
    }
    return { detected: true, changed: true, reloaded, backupPath, port };
  } catch (error) {
    return {
      detected: false,
      changed: false,
      reloaded: false,
      reason: `bili adapter failed: ${(error as Error).message}`,
    };
  }
}
