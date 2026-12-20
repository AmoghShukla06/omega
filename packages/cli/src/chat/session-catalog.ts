import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";

export const CHAT_WORKSPACE_CATALOG_PROTOCOL = "omega-chat-workspaces/v0" as const;
const CHAT_WORKSPACE_CATALOG_FILE = "chat-workspaces.json";
const CHAT_WORKSPACE_CATALOG_LIMIT = 256;

export interface ChatWorkspaceCatalogEntry {
  readonly workspaceRoot: string;
  readonly sessionStorePath: string;
  readonly lastSeenAt: string;
}

interface ChatWorkspaceCatalogFile {
  readonly protocol: typeof CHAT_WORKSPACE_CATALOG_PROTOCOL;
  readonly workspaces: readonly ChatWorkspaceCatalogEntry[];
}

export function chatWorkspaceCatalogPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), CHAT_WORKSPACE_CATALOG_FILE);
}

export function readChatWorkspaceCatalog(env: NodeJS.ProcessEnv = process.env): readonly ChatWorkspaceCatalogEntry[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(chatWorkspaceCatalogPath(env), "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return [];
    }
    const raw = parsed as Record<string, unknown>;
    if (raw.protocol !== CHAT_WORKSPACE_CATALOG_PROTOCOL || !Array.isArray(raw.workspaces)) {
      return [];
    }
    return raw.workspaces.filter(isWorkspaceCatalogEntry).slice(0, CHAT_WORKSPACE_CATALOG_LIMIT);
  } catch {
    return [];
  }
}

/** Record a workspace after a chat opens, so future `--everywhere` lookups can find it. */
export function registerChatWorkspace(
  workspaceRoot: string,
  sessionStorePath: string,
  env: NodeJS.ProcessEnv = process.env
): void {
  try {
    const workspace = path.resolve(workspaceRoot);
    const store = path.resolve(sessionStorePath);
    const entries = readChatWorkspaceCatalog(env).filter((entry) =>
      entry.workspaceRoot !== workspace || entry.sessionStorePath !== store
    );
    entries.unshift({ workspaceRoot: workspace, sessionStorePath: store, lastSeenAt: new Date().toISOString() });
    const catalog: ChatWorkspaceCatalogFile = {
      protocol: CHAT_WORKSPACE_CATALOG_PROTOCOL,
      workspaces: entries.slice(0, CHAT_WORKSPACE_CATALOG_LIMIT)
    };
    const directory = connectHomeDir(env);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = path.join(directory, `.${CHAT_WORKSPACE_CATALOG_FILE}.${process.pid}.tmp`);
    writeFileSync(temporary, `${JSON.stringify(catalog)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, chatWorkspaceCatalogPath(env));
  } catch {
    // Session discovery is an enhancement; a read-only or corrupt home must not stop chat startup.
  }
}

function isWorkspaceCatalogEntry(value: unknown): value is ChatWorkspaceCatalogEntry {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.workspaceRoot === "string" && entry.workspaceRoot.length > 0 &&
    typeof entry.sessionStorePath === "string" && entry.sessionStorePath.length > 0 &&
    typeof entry.lastSeenAt === "string" && entry.lastSeenAt.length > 0;
}
