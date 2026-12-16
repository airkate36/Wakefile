import { createHash } from "node:crypto";
import type { ProviderConfig } from "../types.js";

/**
 * Name of the field written into providers.json right beside `trusted`.
 * It pins the trust decision to the exact provider configuration the user
 * confirmed (command, args, env, isolation, tools, timeout, ...).
 */
export const PROVIDER_TRUST_FINGERPRINT_FIELD = "trusted_fingerprint";

/** Field holding the recorded trust decision itself; excluded from the hash. */
export const PROVIDER_TRUSTED_FIELD = "trusted";

/**
 * Digest of every provider setting except the trust fields themselves.
 * Object keys are sorted so semantically equal JSON always yields the same
 * digest; array order is preserved because argv order is meaningful.
 */
export function providerConfigFingerprint(cfg: ProviderConfig): string {
  const canonical = canonicalJson(excludeTrustFields(cfg));
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export type TrustState = "trusted" | "untrusted" | "config_changed";

/**
 * Whether the recorded trust decision still covers the current config.
 * A bare `trusted: true` without a matching fingerprint (for example a
 * hand-edited config) never counts as trusted.
 */
export function providerTrustState(cfg: ProviderConfig): TrustState {
  if (cfg.trusted !== true) {
    return "untrusted";
  }
  if (cfg[PROVIDER_TRUST_FINGERPRINT_FIELD] !== providerConfigFingerprint(cfg)) {
    return "config_changed";
  }
  return "trusted";
}

export function isProviderTrusted(cfg: ProviderConfig): boolean {
  return providerTrustState(cfg) === "trusted";
}

/**
 * Mutates a raw provider config object in place to record trust in the
 * current configuration (or to clear it).
 */
export function applyProviderTrust<T extends object>(cfg: T, trusted: boolean): T {
  const rec = cfg as Record<string, unknown>;
  if (trusted) {
    rec[PROVIDER_TRUSTED_FIELD] = true;
    rec[PROVIDER_TRUST_FINGERPRINT_FIELD] = providerConfigFingerprint(cfg as unknown as ProviderConfig);
  } else {
    rec[PROVIDER_TRUSTED_FIELD] = false;
    delete rec[PROVIDER_TRUST_FINGERPRINT_FIELD];
  }
  return cfg;
}

export function clearProviderTrust(cfg: Record<string, unknown>): void {
  cfg[PROVIDER_TRUSTED_FIELD] = false;
  delete cfg[PROVIDER_TRUST_FINGERPRINT_FIELD];
}

function excludeTrustFields(cfg: ProviderConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(cfg as unknown as Record<string, unknown>)) {
    if (key === PROVIDER_TRUSTED_FIELD || key === PROVIDER_TRUST_FINGERPRINT_FIELD) {
      continue;
    }
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalJson(item)).join(",") + "]";
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return "{" + keys.map((key) => JSON.stringify(key) + ":" + canonicalJson(record[key])).join(",") + "}";
}
