import { readFileSync } from "node:fs";
import { CONNECT_VENDORS } from "../../connect/backend.js";
import { customProvidersPath } from "./path.js";
import { normalizeCustomProvider } from "./normalize.js";
import type { CustomProviderDef } from "./types.js";

/** The file's JSON, or why a file that is there gives none. A missing file gives neither. */
function readProvidersFile(
  env: NodeJS.ProcessEnv,
  read: (path: string) => string,
): { readonly parsed?: unknown; readonly problem?: string } {
  let text: string;
  try {
    text = read(customProvidersPath(env));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? {} : { problem: `cannot be read (${code ?? "unknown error"})` };
  }
  try {
    // Some editors start a file with a byte order mark, which JSON does not allow.
    return { parsed: JSON.parse(text.replace(/^\uFEFF/u, "")) as unknown };
  } catch {
    return { problem: "is not valid JSON" };
  }
}

/** Why the person's own providers.json, though it is there, does not say which providers are theirs. */
export function customProvidersProblem(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return readProvidersFile(env, (p) => readFileSync(p, "utf8")).problem;
}

export function loadCustomProviders(
  env: NodeJS.ProcessEnv = process.env,
  read: (path: string) => string = (p) => readFileSync(p, "utf8"),
): readonly CustomProviderDef[] {
  const { parsed } = readProvidersFile(env, read);
  const list = (parsed as { providers?: unknown })?.providers;
  if (!Array.isArray(list)) {
    return [];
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
