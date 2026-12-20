import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";
import { ensurePrivateOmegaDir } from "./omega-dir.js";

export interface ChatBrowserProfileStore {
  readonly name: string;
  readonly path: string;
  load(): unknown | undefined;
  save(state: unknown): boolean;
  clear(): boolean;
}

/** Resolve a configured profile to an owner-only file under Omega's data directory. */
export function createChatBrowserProfile(
  name: string | undefined,
  env: NodeJS.ProcessEnv,
  workspaceRoot: string,
): ChatBrowserProfileStore | undefined {
  const trimmed = name?.trim();
  if (trimmed === undefined || trimmed.length === 0) return undefined;
  const key =
    trimmed.toLowerCase() === "workspace"
      ? `workspace-${createHash("sha256").update(path.resolve(workspaceRoot)).digest("hex").slice(0, 16)}`
      : slugifyProfileName(trimmed);
  if (key.length === 0) return undefined;
  const file = path.join(connectHomeDir(env), "browser-profiles", `${key}.json`);
  return {
    name: trimmed,
    path: file,
    load: () => readPrivateJson(file),
    save: (state) => writePrivateJson(file, state),
    clear: () => {
      try {
        if (!existsSync(file)) return false;
        rmSync(file, { force: true });
        return true;
      } catch {
        return false;
      }
    },
  };
}

function slugifyProfileName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

function readPrivateJson(file: string): unknown | undefined {
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) return undefined;
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return undefined;
    if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

function writePrivateJson(file: string, state: unknown): boolean {
  if (state === null || typeof state !== "object" || Array.isArray(state)) return false;
  const directory = path.dirname(file);
  const temporary = path.join(
    directory,
    `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    ensurePrivateOmegaDir(directory);
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    if (process.platform !== "win32") chmodSync(temporary, 0o600);
    renameSync(temporary, file);
    if (process.platform !== "win32") chmodSync(file, 0o600);
    return true;
  } catch {
    try {
      rmSync(temporary, { force: true });
    } catch {
      /* best effort */
    }
    return false;
  }
}
