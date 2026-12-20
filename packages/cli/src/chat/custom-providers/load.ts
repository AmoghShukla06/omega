import { readFileSync } from "node:fs";
import { readJsonFileSoft, quarantineCorruptFile, writeFileAtomicSync } from "@omega/core";
import { CONNECT_VENDORS } from "../../connect/backend.js";
import { customProvidersPath } from "./path.js";
import { normalizeCustomProvider } from "./normalize.js";
import type { CustomProviderDef } from "./types.js";

export type CustomProviderLoadNotice = (line: string) => void;

const defaultNotice: CustomProviderLoadNotice = (line) => process.stderr.write(`${line}\n`);

function lastKnownGoodPath(file: string): string {
  return `${file}.last-known-good`;
}

function noticeCorruption(file: string, quarantine: string | undefined, notice: CustomProviderLoadNotice): void {
  const moved = quarantine === undefined ? "the file could not be moved aside" : `quarantined it as ${quarantine}`;
  notice(`Warning: custom provider catalog ${file} is corrupt; ${moved}. Restore ${file} from ${lastKnownGoodPath(file)} after reviewing it.`);
}

function saveLastKnownGood(file: string, raw: string): void {
  try {
    writeFileAtomicSync(lastKnownGoodPath(file), raw);
  } catch {
    // A recovery copy is best-effort; the catalog itself remains the source of truth.
  }
}

export function loadCustomProviders(
  env: NodeJS.ProcessEnv = process.env,
  read?: (path: string) => string,
  notice: CustomProviderLoadNotice = defaultNotice,
): readonly CustomProviderDef[] {
  const file = customProvidersPath(env);
  let parsed: unknown;
  if (read !== undefined) {
    try {
      parsed = JSON.parse(read(file));
    } catch {
      return [];
    }
  } else {
    let loaded: ReturnType<typeof readJsonFileSoft>;
    try {
      loaded = readJsonFileSoft(file);
    } catch {
      return [];
    }
    if (loaded.corruption !== undefined) {
      noticeCorruption(file, loaded.corruption.quarantinePath, notice);
      return [];
    }
    parsed = loaded.value;
    if (parsed === undefined) return [];
  }
  const list = (parsed as { providers?: unknown })?.providers;
  if (!Array.isArray(list)) {
    if (read === undefined) {
      const quarantine = quarantineCorruptFile(file);
      noticeCorruption(file, quarantine, notice);
    }
    return [];
  }
  if (read === undefined) {
    try { saveLastKnownGood(file, readFileSync(file, "utf8")); } catch { /* a concurrent removal is still a safe load */ }
  }
  const reserved = new Set<string>(CONNECT_VENDORS.map((v) => v.toLowerCase()));
  const out: CustomProviderDef[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    const def = normalizeCustomProvider(raw, reserved);
    if (def !== null && !seen.has(def.id.toLowerCase())) {
      seen.add(def.id.toLowerCase());
      out.push(def);
    }
  }
  return out;
}
