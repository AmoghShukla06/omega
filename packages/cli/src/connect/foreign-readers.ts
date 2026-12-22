import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { RedactedSecret } from "./redacted-secret.js";
import { parseChatGptAccountId } from "./oauth-flow.js";
import type { ConnectCredential } from "./store.js";

const execFileAsync = promisify(execFile);

/** Non-secret Codex timestamp retained to prevent a copied older auth store from rolling credentials back. */
export const CODEX_LAST_REFRESH_META = "codexLastRefresh";

/**
 * READ-ONLY importers for credentials another CLI already stored. The hard invariant (security
 * review must-have): these readers NEVER write, refresh, or mutate the foreign store — refreshing a
 * rotating token from a third process can revoke the official client's session and log the user out
 * everywhere. Connect reads the token and copies it into Omega's OWN store (`~/.omega/connect.json`);
 * provider startup may repeat that read to synchronize a reused copy, but never writes the foreign
 * store. The captured secret is wrapped in a
 * {@link RedactedSecret} the instant it is read, so it never appears in logs/argv/inspect.
 *
 * Grounded in the verified research (`09-connect-prd.md`/`10-connect-architecture.md`): OpenAI =
 * Codex's `~/.codex/auth.json`. The OpenAI OS-keyring fallback is NOT implemented (the keyring service
 * name is an unconfirmed open question — see the blocked note); we detect that case and tell the user
 * rather than guess.
 *
 * Claude Code credentials are imported read-only. On macOS the official CLI may keep the same
 * payload in the `Claude Code-credentials` Keychain item; the file store is preferred when present.
 *
 * Copilot imports are similarly read-only: Omega reads the GitHub Copilot editor app file but never
 * writes or refreshes it. A Copilot credential is copied into Omega's own Connect store and exchanged
 * for a short-lived Copilot API token only when a request is made.
 *
 * Qwen Code credentials are imported only from its documented local file, without refresh or mutation
 * of the foreign store.
 */

/** Read Gemini CLI's legacy file credential without touching or refreshing it. */
export async function readGeminiCredential(options: {
  readonly home?: string;
  readonly authPath?: string;
  readonly env?: NodeJS.ProcessEnv;
} = {}): Promise<ForeignCredentialResult> {
  const env = options.env;
  const home = options.home ?? (env?.HOME?.trim() || homedir());
  const file = options.authPath ?? path.join(env?.GEMINI_CONFIG_DIR?.trim() || path.join(home, ".gemini"), "oauth_creds.json");
  let rawJson: string;
  try {
    rawJson = await readFile(file, "utf8");
  } catch {
    return { ok: false, reason: `No Gemini CLI credentials at ${file}. Run Gemini CLI to sign in, or use \`omega login google --oauth\`.` };
  }
  let parsed: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(rawJson);
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return { ok: false, reason: "Gemini CLI oauth_creds.json has an unexpected format." };
    }
    parsed = value as Record<string, unknown>;
  } catch {
    return { ok: false, reason: "Gemini CLI oauth_creds.json is not valid JSON." };
  }
  const accessToken = nonEmptyString(parsed.access_token);
  const refreshToken = nonEmptyString(parsed.refresh_token);
  if (accessToken === undefined) {
    return { ok: false, reason: "Gemini CLI oauth_creds.json has no usable access token." };
  }
  return {
    ok: true,
    origin: file,
    credential: {
      vendor: "google",
      authMode: "oauth",
      secret: new RedactedSecret(accessToken ?? refreshToken!, "google-oauth"),
      ...(refreshToken !== undefined ? { refreshToken: new RedactedSecret(refreshToken, "google-refresh") } : {}),
      ...(typeof parsed.expiry_date === "number" && Number.isFinite(parsed.expiry_date) ? { expiresAt: parsed.expiry_date } : {}),
      source: "reuse"
    }
  };
}

export interface ForeignCredentialResult {
  readonly ok: boolean;
  /** The imported credential (ok=true). */
  readonly credential?: ConnectCredential;
  /** Where it came from, for the audit line. */
  readonly origin?: string;
  /** Why it could not be read (ok=false), as a user-facing message. */
  readonly reason?: string;
}

/** Read Codex's `~/.codex/auth.json`, read-only. */
export async function readCodexCredential(options: {
  readonly home?: string;
  readonly authPath?: string;
} = {}): Promise<ForeignCredentialResult> {
  const home = options.home ?? homedir();
  // An explicit home is a caller-controlled isolation boundary. Do not let the ambient process
  // CODEX_HOME silently redirect that probe to another profile.
  const codexHome = options.home === undefined ? process.env.CODEX_HOME?.trim() : undefined;
  const file = options.authPath ?? path.join(codexHome || path.join(home, ".codex"), "auth.json");

  let rawJson: string;
  try {
    rawJson = await readFile(file, "utf8");
  } catch {
    return {
      ok: false,
      reason:
        `No Codex credentials at ${file}. If Codex uses OS-keyring storage ` +
        "(cli_auth_credentials_store=keyring), Omega can't read it yet — run `codex` to refresh the " +
        "file store, or use an OpenAI API key."
    };
  }

  let parsed: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(rawJson);
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return { ok: false, reason: "Codex auth.json has an unexpected format." };
    }
    parsed = value as Record<string, unknown>;
  } catch {
    return { ok: false, reason: "Codex auth.json is not valid JSON." };
  }

  // Prefer a stored API key (the sanctioned path) when present.
  const apiKey = nonEmptyString(parsed.OPENAI_API_KEY);
  if (apiKey !== undefined) {
    return {
      ok: true,
      origin: file,
      credential: {
        vendor: "openai",
        authMode: "apiKey",
        secret: new RedactedSecret(apiKey, "openai-apiKey"),
        source: "reuse"
      }
    };
  }

  // A ChatGPT-subscription token: import as an oauth credential for the Codex-compatible backend.
  // It targets chatgpt.com/backend-api/codex, not api.openai.com/v1; that is deliberately confined
  // to connect/backend.ts so this reader stays read-only and only copies the credential into Omega's
  // own store. The account id is non-secret and is required as the chatgpt-account-id request header.
  const tokens = recordValue(parsed.tokens);
  const accessToken = nonEmptyString(tokens?.access_token);
  if ((parsed.auth_mode === "chatgpt" || parsed.auth_mode === "chatgptAuthTokens") && accessToken !== undefined) {
    const refreshToken = nonEmptyString(tokens?.refresh_token);
    const accountId = nonEmptyString(tokens?.account_id)?.trim()
      || parseChatGptAccountId(nonEmptyString(tokens?.id_token));
    if (!accountId) {
      return { ok: false, reason: "Codex auth.json has a ChatGPT token but no account binding." };
    }
    const lastRefresh = validTimestamp(parsed.last_refresh);
    const meta = {
      chatgptAccountId: accountId,
      ...(lastRefresh !== undefined ? { [CODEX_LAST_REFRESH_META]: lastRefresh } : {})
    };
    return {
      ok: true,
      origin: file,
      credential: {
        vendor: "openai",
        authMode: "oauth",
        secret: new RedactedSecret(accessToken, "openai-oauth"),
        ...(refreshToken !== undefined ? { refreshToken: new RedactedSecret(refreshToken, "openai-refresh") } : {}),
        source: "reuse",
        meta
      }
    };
  }

  return { ok: false, reason: "Codex auth.json has no usable API key or supported token." };
}

/** Read Claude Code's existing OAuth login, read-only. */
export async function readClaudeCodeCredential(options: {
  readonly home?: string;
  readonly authPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly keychainPayload?: () => Promise<string | undefined>;
} = {}): Promise<ForeignCredentialResult> {
  const env = options.env ?? process.env;
  const home = options.home ?? env.HOME?.trim() ?? env.USERPROFILE?.trim() ?? homedir();
  const configDir = env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, ".claude");
  const file = options.authPath ?? path.join(configDir, ".credentials.json");

  let rawJson: string | undefined;
  let origin = file;
  try {
    rawJson = await readFile(file, "utf8");
  } catch {
    const keychainAllowed =
      options.keychainPayload !== undefined || (options.home === undefined && options.authPath === undefined);
    if (keychainAllowed && (options.platform ?? process.platform) === "darwin") {
      try {
        const payload = await (options.keychainPayload ?? (async () => {
          const result = await execFileAsync("security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"]);
          return result.stdout;
        }))();
        if (payload !== undefined && payload.trim().length > 0) {
          rawJson = payload;
          origin = "macOS Keychain: Claude Code-credentials";
        }
      } catch {
        // Report the file path below when neither source is available.
      }
    }
  }
  if (rawJson === undefined) {
    return { ok: false, reason: `No Claude Code credentials at ${file} or the Claude Code Keychain item.` };
  }

  let parsed: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(rawJson);
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return { ok: false, reason: "Claude Code credentials have an unexpected format." };
    }
    parsed = value as Record<string, unknown>;
  } catch {
    return { ok: false, reason: "Claude Code credentials are not valid JSON." };
  }

  const oauth = recordValue(parsed.claudeAiOauth);
  const accessToken = nonEmptyString(oauth?.accessToken);
  if (accessToken === undefined) {
    return { ok: false, reason: "Claude Code credentials have no usable Claude OAuth access token." };
  }
  const refreshToken = nonEmptyString(oauth?.refreshToken);
  const expiresAt = typeof oauth?.expiresAt === "number" && Number.isFinite(oauth.expiresAt) ? oauth.expiresAt : undefined;
  return {
    ok: true,
    origin,
    credential: {
      vendor: "anthropic",
      authMode: "oauth",
      secret: new RedactedSecret(accessToken, "anthropic-oauth"),
      ...(refreshToken !== undefined ? { refreshToken: new RedactedSecret(refreshToken, "anthropic-refresh") } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      source: "reuse"
    }
  };
}

const COPILOT_GITHUB_APP_ID = "Iv1.b507a08c87ecfe98";

/** Read GitHub Copilot's editor login at `~/.config/github-copilot/apps.json`, read-only. */
export async function readCopilotAppsCredential(options: {
  readonly home?: string;
  readonly appsPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly enterpriseHost?: string;
} = {}): Promise<ForeignCredentialResult> {
  const env = options.env;
  const home = options.home ?? (env?.HOME?.trim() || env?.USERPROFILE?.trim() || process.env.HOME?.trim() || process.env.USERPROFILE?.trim() || homedir());
  const localAppData = env?.LOCALAPPDATA?.trim() || process.env.LOCALAPPDATA?.trim();
  const configHome = process.platform === "win32"
    ? localAppData || path.join(home, "AppData", "Local")
    : path.join(home, ".config");
  const file = options.appsPath ?? path.join(configHome, "github-copilot", "apps.json");

  let rawJson: string;
  try {
    rawJson = await readFile(file, "utf8");
  } catch {
    return {
      ok: false,
      reason: `No GitHub Copilot editor credentials at ${file}. Sign in with an editor or run \`omega login github-copilot --oauth\`.`
    };
  }

  let parsed: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(rawJson);
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return { ok: false, reason: "GitHub Copilot apps.json has an unexpected format." };
    }
    parsed = value as Record<string, unknown>;
  } catch {
    return { ok: false, reason: "GitHub Copilot apps.json is not valid JSON." };
  }

  const host = copilotHost(options.enterpriseHost ?? env?.GH_HOST ?? process.env.GH_HOST) ?? "github.com";
  const preferredKey = `${host}:${COPILOT_GITHUB_APP_ID}`;
  const entries = Object.entries(parsed);
  const preferred = parsed[preferredKey];
  const candidates = preferred !== undefined
    ? [[preferredKey, preferred] as const]
    : entries.filter(([key]) => key.endsWith(`:${COPILOT_GITHUB_APP_ID}`) && key.startsWith(`${host}:`));
  const entry = candidates.find(([, value]) => recordValue(value) !== undefined)?.[1];
  const oauthToken = nonEmptyString(recordValue(entry)?.oauth_token);
  if (oauthToken === undefined) {
    return {
      ok: false,
      reason: `GitHub Copilot apps.json has no usable ${host} editor login for app ${COPILOT_GITHUB_APP_ID}.`
    };
  }

  const meta = host !== "github.com" ? { enterpriseHost: host } : undefined;
  return {
    ok: true,
    origin: file,
    credential: {
      vendor: "github-copilot",
      authMode: "oauth",
      // This is a long-lived GitHub OAuth token, not a Copilot API token. The Copilot fetch exchange
      // reads it through the OAuth token manager and never sends it to the chat endpoint.
      secret: new RedactedSecret(oauthToken, "github-copilot-oauth"),
      source: "reuse",
      ...(meta !== undefined ? { meta } : {})
    }
  };
}

function copilotHost(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0) return undefined;
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    const host = parsed.hostname.toLowerCase();
    return host === "www.github.com" ? "github.com" : host;
  } catch {
    return trimmed.toLowerCase().replace(/\/+$/u, "");
  }
}

/** Read Qwen Code's `~/.qwen/oauth_creds.json`, read-only. */
export async function readQwenCredential(options: {
  readonly home?: string;
  readonly authPath?: string;
  readonly env?: NodeJS.ProcessEnv;
} = {}): Promise<ForeignCredentialResult> {
  const env = options.env;
  const home = options.home ?? (env?.HOME?.trim() || homedir());
  const qwenHome = options.home === undefined ? env?.QWEN_HOME?.trim() : undefined;
  const file = options.authPath ?? path.join(qwenHome || path.join(home, ".qwen"), "oauth_creds.json");
  let rawJson: string;
  try {
    rawJson = await readFile(file, "utf8");
  } catch {
    return { ok: false, reason: `No Qwen Code credentials at ${file}. Run \`omega login qwen --oauth\`.` };
  }
  let parsed: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(rawJson);
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return { ok: false, reason: "Qwen oauth_creds.json has an unexpected format." };
    }
    parsed = value as Record<string, unknown>;
  } catch {
    return { ok: false, reason: "Qwen oauth_creds.json is not valid JSON." };
  }
  const accessToken = nonEmptyString(parsed.access_token);
  if (accessToken === undefined) return { ok: false, reason: "Qwen oauth_creds.json has no usable access token." };
  const refreshToken = nonEmptyString(parsed.refresh_token);
  const expiresAt = typeof parsed.expiry_date === "number" && Number.isFinite(parsed.expiry_date) ? parsed.expiry_date : undefined;
  return {
    ok: true,
    origin: file,
    credential: {
      vendor: "qwen",
      authMode: "oauth",
      secret: new RedactedSecret(accessToken, "qwen-oauth"),
      ...(refreshToken !== undefined ? { refreshToken: new RedactedSecret(refreshToken, "qwen-refresh") } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      source: "reuse"
    }
  };
}

/** Read OpenCode's `~/.local/share/opencode/auth.json`, read-only. */
export async function readOpenCodeCredential(options: {
  readonly home?: string;
  readonly authPath?: string;
  readonly env?: NodeJS.ProcessEnv;
} = {}): Promise<ForeignCredentialResult> {
  const env = options.env;
  let file = options.authPath;
  if (file === undefined) {
    if (options.home !== undefined) {
      file = path.join(options.home, ".local", "share", "opencode", "auth.json");
    } else if (env !== undefined) {
      const xdgDataHome = env.XDG_DATA_HOME?.trim();
      const envHome = env.HOME?.trim() || env.USERPROFILE?.trim();
      if (xdgDataHome) {
        file = path.join(xdgDataHome, "opencode", "auth.json");
      } else if (envHome) {
        file = path.join(envHome, ".local", "share", "opencode", "auth.json");
      } else {
        return {
          ok: false,
          reason: "No HOME or XDG_DATA_HOME set to locate OpenCode credentials. Run `omega login opencode --oauth` or `omega login opencode --api-key`."
        };
      }
    } else {
      const xdgDataHome = process.env.XDG_DATA_HOME?.trim();
      file = path.join(xdgDataHome || path.join(homedir(), ".local", "share"), "opencode", "auth.json");
    }
  }

  let rawJson: string;
  try {
    rawJson = await readFile(file, "utf8");
  } catch {
    return {
      ok: false,
      reason: `No OpenCode credentials at ${file}. Run \`omega login opencode --oauth\` or \`omega login opencode --api-key\`.`
    };
  }

  let parsed: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(rawJson);
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return { ok: false, reason: "OpenCode auth.json has an unexpected format." };
    }
    parsed = value as Record<string, unknown>;
  } catch {
    return { ok: false, reason: "OpenCode auth.json is not valid JSON." };
  }

  const entry = recordValue(parsed.opencode);
  if (entry === undefined) {
    return { ok: false, reason: "OpenCode auth.json has no `opencode` entry." };
  }

  if (entry.type === "api") {
    const apiKey = nonEmptyString(entry.key);
    if (apiKey !== undefined) {
      return {
        ok: true,
        origin: file,
        credential: {
          vendor: "opencode",
          authMode: "apiKey",
          secret: new RedactedSecret(apiKey, "opencode-apiKey"),
          source: "reuse"
        }
      };
    }
  }

  if (entry.type === "oauth") {
    const accessToken = nonEmptyString(entry.access);
    if (accessToken !== undefined) {
      const refreshToken = nonEmptyString(entry.refresh);
      const expiresAt = typeof entry.expires === "number" && Number.isFinite(entry.expires) ? entry.expires : undefined;
      return {
        ok: true,
        origin: file,
        credential: {
          vendor: "opencode",
          authMode: "oauth",
          secret: new RedactedSecret(accessToken, "opencode-oauth"),
          ...(refreshToken !== undefined ? { refreshToken: new RedactedSecret(refreshToken, "opencode-refresh") } : {}),
          ...(expiresAt !== undefined ? { expiresAt } : {}),
          source: "reuse"
        }
      };
    }
  }

  return { ok: false, reason: "OpenCode auth.json has no usable API key or OAuth token." };
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function validTimestamp(value: unknown): string | undefined {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : undefined;
}
