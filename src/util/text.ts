import { createHash } from "node:crypto";

/** Number of Unicode code points in a string (surrogate pairs count as one). */
export function codePointLength(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/** First `max` code points of a string, never splitting a surrogate pair. */
export function truncateCodePoints(s: string, max: number): string {
  if (codePointLength(s) <= max) return s;
  return Array.from(s).slice(0, max).join("");
}

export function sha256Hex(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

const TRUNCATION_MARKER = "[truncated]";

/**
 * Truncate `text` to at most `maxCodePoints` code points, cutting only at line
 * boundaries and appending `[truncated]` (whose own code points count toward the
 * budget). Returns an empty string (signalling "drop the section") when not even
 * one whole line fits.
 */
export function truncateAtLines(
  text: string,
  maxCodePoints: number
): { text: string; truncated: boolean } {
  if (codePointLength(text) <= maxCodePoints) {
    return { text, truncated: false };
  }
  const budget = maxCodePoints - TRUNCATION_MARKER.length;
  if (budget <= 0) {
    return { text: "", truncated: true };
  }
  const lines = text.split("\n");
  const kept: string[] = [];
  let used = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const cost = used === 0 ? codePointLength(line) : 1 + codePointLength(line);
    if (used + cost > budget) break;
    kept.push(line);
    used += cost;
  }
  if (kept.length === 0) {
    return { text: "", truncated: true };
  }
  return { text: kept.join("\n") + TRUNCATION_MARKER, truncated: true };
}
