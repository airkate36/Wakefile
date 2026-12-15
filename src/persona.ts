import fs from "node:fs";
import path from "node:path";
import { AgentIdentityError } from "./errors.js";
import { pathExists, readTextFile } from "./util/fs.js";
import {
  assertNoSymlinkEscape,
  resolveWithin,
  toPosixPath,
} from "./util/paths.js";

export interface PersonaResult {
  text: string;
  sources: string[];
  warnings: string[];
}

function listMdFiles(dir: string): string[] {
  if (!pathExists(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => path.join(dir, e.name))
    .sort((a, b) => {
      const na = path.basename(a);
      const nb = path.basename(b);
      return na < nb ? -1 : na > nb ? 1 : 0;
    });
}

function joinFiles(rootDir: string, files: string[]): PersonaResult {
  let text = "";
  const sources: string[] = [];
  for (const f of files) {
    assertNoSymlinkEscape(rootDir, f);
    if (text !== "") text += "\n";
    text += readTextFile(f);
    sources.push(toPosixPath(path.relative(rootDir, f)));
  }
  return { text: text.trimEnd(), sources, warnings: [] };
}

/**
 * Load persona content.
 *
 * - `persona === undefined`: read `persona/*.md`, sorted by file name ascending;
 *   an absent directory or no `.md` files yields an empty persona.
 * - `persona` array: read strictly in array order; `[]` means explicitly no
 *   persona. Any `persona/*.md` file on disk not referenced by the array yields a
 *   `PERSONA_UNREFERENCED_FILES` warning.
 */
export function loadPersona(
  identityDir: string,
  persona?: string[]
): PersonaResult {
  const dir = path.resolve(identityDir);
  const personaDir = path.join(dir, "persona");

  if (persona === undefined) {
    if (!pathExists(personaDir)) return { text: "", sources: [], warnings: [] };
    return joinFiles(dir, listMdFiles(personaDir));
  }

  let text = "";
  const sources: string[] = [];
  for (const rel of persona) {
    const abs = resolveWithin(dir, rel);
    assertNoSymlinkEscape(dir, abs);
    if (!pathExists(abs)) {
      throw new AgentIdentityError(
        "SCHEMA_INVALID",
        `persona file referenced but not found: ${rel}`
      );
    }
    if (text !== "") text += "\n";
    text += readTextFile(abs);
    sources.push(toPosixPath(path.relative(dir, abs)));
  }

  const warnings: string[] = [];
  if (pathExists(personaDir)) {
    const referenced = new Set(
      persona.map((p) => toPosixPath(path.normalize(p)))
    );
    const unreferenced = listMdFiles(personaDir)
      .map((f) => toPosixPath(path.relative(dir, f)))
      .filter((rel) => !referenced.has(rel));
    if (unreferenced.length > 0) {
      warnings.push(
        `PERSONA_UNREFERENCED_FILES: ${unreferenced.join(", ")}`
      );
    }
  }

  return { text: text.trimEnd(), sources, warnings };
}
