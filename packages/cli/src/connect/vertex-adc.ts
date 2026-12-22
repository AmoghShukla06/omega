import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_CLOUD_SCOPE = "https://www.googleapis.com/auth/cloud-platform";

export interface GoogleAdcAuthorizedUser {
  readonly type: "authorized_user";
  readonly clientId: string;
  readonly clientSecret: string;
  readonly refreshToken: string;
  readonly quotaProjectId?: string;
}

export type GoogleAdcReadResult =
  | { readonly ok: true; readonly credential: GoogleAdcAuthorizedUser; readonly path: string }
  | { readonly ok: false; readonly reason: string; readonly path: string };

export interface GoogleAdcTokenResult {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresAt: number;
}

export interface GoogleAdcCommandOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly adcPath?: string;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly execGcloud?: (args: readonly string[]) => Promise<string>;
  readonly initialAccessToken?: string;
  readonly initialExpiresAt?: number;
  readonly refreshToken?: string;
  readonly authorizedUser?: GoogleAdcAuthorizedUser;
}

/** The read-only ADC file used by gcloud and other Google Cloud CLIs. */
export function googleAdcPath(env: NodeJS.ProcessEnv = process.env): string {
  const config = env.CLOUDSDK_CONFIG?.trim();
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return `${config || `${home}/.config/gcloud`}/application_default_credentials.json`;
}

/** Read an authorized_user ADC file without modifying it or invoking gcloud. */
export function readGoogleAdcAuthorizedUser(
  env: NodeJS.ProcessEnv = process.env,
  adcPath = googleAdcPath(env),
): GoogleAdcReadResult {
  let raw: string;
  try {
    raw = readFileSync(adcPath, "utf8");
  } catch {
    return {
      ok: false,
      reason: "the Google Cloud ADC file was not found or could not be read.",
      path: adcPath,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "the Google Cloud ADC file is not valid JSON.", path: adcPath };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "the Google Cloud ADC file is not a JSON object.", path: adcPath };
  }
  const value = parsed as Record<string, unknown>;
  if (value.type !== "authorized_user") {
    return {
      ok: false,
      reason: "the Google Cloud ADC file is not an authorized-user credential.",
      path: adcPath,
    };
  }
  const clientId = typeof value.client_id === "string" ? value.client_id.trim() : "";
  const clientSecret = typeof value.client_secret === "string" ? value.client_secret.trim() : "";
  const refreshToken = typeof value.refresh_token === "string" ? value.refresh_token.trim() : "";
  if (!clientId || !clientSecret || !refreshToken) {
    return {
      ok: false,
      reason: "the Google Cloud ADC file is missing its client or refresh token.",
      path: adcPath,
    };
  }
  const quotaProjectId =
    typeof value.quota_project_id === "string" && value.quota_project_id.trim().length > 0
      ? value.quota_project_id.trim()
      : undefined;
  return {
    ok: true,
    credential: {
      type: "authorized_user",
      clientId,
      clientSecret,
      refreshToken,
      ...(quotaProjectId !== undefined ? { quotaProjectId } : {}),
    },
    path: adcPath,
  };
}

/** Exchange the refresh token embedded in application_default_credentials.json. */
export async function exchangeGoogleAdcRefreshToken(options: {
  readonly credential: GoogleAdcAuthorizedUser;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}): Promise<GoogleAdcTokenResult> {
  const response = await (options.fetch ?? fetch)(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      client_id: options.credential.clientId,
      client_secret: options.credential.clientSecret,
      refresh_token: options.credential.refreshToken,
      grant_type: "refresh_token",
    }).toString(),
  });
  if (!response.ok) {
    throw new Error(`Google ADC token exchange failed with HTTP ${response.status}.`);
  }
  const json = (await response.json()) as Record<string, unknown>;
  const accessToken = typeof json.access_token === "string" ? json.access_token.trim() : "";
  if (!accessToken) throw new Error("Google ADC token exchange returned no access token.");
  const expiresIn =
    typeof json.expires_in === "number" && Number.isFinite(json.expires_in) && json.expires_in > 0
      ? json.expires_in
      : 3600;
  return {
    accessToken,
    ...(typeof json.refresh_token === "string" && json.refresh_token.trim().length > 0
      ? { refreshToken: json.refresh_token.trim() }
      : {}),
    expiresAt: (options.now ?? (() => Date.now()))() + expiresIn * 1000,
  };
}

async function defaultGcloud(args: readonly string[]): Promise<string> {
  const result = await execFileAsync("gcloud", [...args], { encoding: "utf8", timeout: 15_000 });
  return typeof result.stdout === "string" ? result.stdout.trim() : "";
}

async function gcloudValue(
  args: readonly string[],
  execGcloud: (args: readonly string[]) => Promise<string>,
): Promise<string | undefined> {
  try {
    const value = (await execGcloud(args)).trim();
    return value.length > 0 && value !== "(unset)" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Read the current ADC access token and project, preferring the file and falling back to gcloud. */
export async function resolveGoogleAdcCredential(
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly fetch?: typeof fetch;
    readonly now?: () => number;
    readonly execGcloud?: (args: readonly string[]) => Promise<string>;
  } = {},
): Promise<
  | {
      readonly ok: true;
      readonly path: string;
      readonly token: GoogleAdcTokenResult;
      readonly authorizedUser?: GoogleAdcAuthorizedUser;
      readonly projectId?: string;
    }
  | { readonly ok: false; readonly reason: string }
> {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => Date.now());
  const execGcloud = options.execGcloud ?? defaultGcloud;
  const path = googleAdcPath(env);
  const file = readGoogleAdcAuthorizedUser(env, path);
  if (file.ok) {
    try {
      const token = await exchangeGoogleAdcRefreshToken({
        credential: file.credential,
        ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
        now,
      });
      const projectId =
        (await gcloudValue(["config", "get-value", "project"], execGcloud)) ??
        file.credential.quotaProjectId;
      return {
        ok: true,
        path,
        token,
        authorizedUser: file.credential,
        ...(projectId !== undefined ? { projectId } : {}),
      };
    } catch (error) {
      // A stale/revoked file is not fatal when gcloud can still mint the same ADC identity.
      const fallback = await gcloudValue(
        ["auth", "application-default", "print-access-token"],
        execGcloud,
      );
      if (fallback !== undefined) {
        const projectId =
          (await gcloudValue(["config", "get-value", "project"], execGcloud)) ??
          file.credential.quotaProjectId;
        return {
          ok: true,
          path,
          token: { accessToken: fallback, expiresAt: now() + 300_000 },
          ...(projectId !== undefined ? { projectId } : {}),
        };
      }
      return {
        ok: false,
        reason: error instanceof Error ? error.message : "Google ADC authentication failed.",
      };
    }
  }

  const accessToken = await gcloudValue(
    ["auth", "application-default", "print-access-token"],
    execGcloud,
  );
  if (accessToken === undefined) {
    return { ok: false, reason: file.reason };
  }
  const projectId = await gcloudValue(["config", "get-value", "project"], execGcloud);
  return {
    ok: true,
    path,
    token: { accessToken, expiresAt: now() + 300_000 },
    ...(projectId !== undefined ? { projectId } : {}),
  };
}

/** A cached bearer-token source for Vertex requests; refreshes from the read-only ADC file at expiry. */
export function createGoogleAdcTokenSource(
  options: GoogleAdcCommandOptions = {},
): () => Promise<string> {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => Date.now());
  const fetchImpl = options.fetch ?? fetch;
  const execGcloud = options.execGcloud ?? defaultGcloud;
  let cached =
    options.initialAccessToken !== undefined
      ? {
          accessToken: options.initialAccessToken,
          expiresAt: options.initialExpiresAt ?? now() + 300_000,
        }
      : undefined;
  let inFlight: Promise<string> | undefined;
  const refresh = async (): Promise<string> => {
    const file = readGoogleAdcAuthorizedUser(env, options.adcPath ?? googleAdcPath(env));
    const sourceCredential = file.ok ? file.credential : options.authorizedUser;
    if (
      sourceCredential !== undefined &&
      (options.refreshToken !== undefined || sourceCredential.refreshToken.length > 0)
    ) {
      const credential =
        options.refreshToken === undefined || options.refreshToken === sourceCredential.refreshToken
          ? sourceCredential
          : { ...sourceCredential, refreshToken: options.refreshToken };
      const token = await exchangeGoogleAdcRefreshToken({ credential, fetch: fetchImpl, now });
      cached = { accessToken: token.accessToken, expiresAt: token.expiresAt };
      return token.accessToken;
    }
    const token = await gcloudValue(
      ["auth", "application-default", "print-access-token"],
      execGcloud,
    );
    if (token === undefined) throw new Error("Google ADC access token could not be refreshed.");
    cached = { accessToken: token, expiresAt: now() + 300_000 };
    return token;
  };
  return async () => {
    if (cached !== undefined && now() < cached.expiresAt - 60_000) return cached.accessToken;
    if (inFlight === undefined)
      inFlight = refresh().finally(() => {
        inFlight = undefined;
      });
    return await inFlight;
  };
}
