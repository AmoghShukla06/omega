import { ownField } from "../own-fields.js";

/**
 * Exchanges a GitLab OAuth token for the short-lived AI Gateway token used by
 * Duo Agent Platform's OpenAI-compatible proxy.
 */
export interface GitLabTokenSource {
  readonly getToken: () => string;
  readonly ensureFresh: (signal?: AbortSignal) => Promise<void>;
  readonly refreshOnUnauthorized: (failedToken?: string, signal?: AbortSignal) => Promise<boolean>;
}

export interface GitLabOAuthFetchOptions {
  readonly tokenManager: GitLabTokenSource;
  readonly baseFetch: typeof fetch;
  readonly instanceUrl: string;
  readonly compatBaseUrl: string;
  readonly featureFlags?: Readonly<Record<string, boolean>>;
}

interface DirectAccessResponse {
  readonly token: string;
  readonly headers: Readonly<Record<string, string>>;
}

const DIRECT_TOKEN_REFRESH_LEEWAY_MS = 60_000;

function directAccessUrl(instanceUrl: string): string {
  return `${instanceUrl.replace(/\/+$/u, "")}/api/v4/ai/third_party_agents/direct_access`;
}

async function parseDirectAccess(response: Response): Promise<DirectAccessResponse | undefined> {
  if (!response.ok) return undefined;
  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null) return undefined;
  const token = ownField(raw, "token");
  const headers = ownField(raw, "headers");
  if (typeof token !== "string" || token.trim().length === 0) return undefined;
  if (typeof headers !== "object" || headers === null || Array.isArray(headers)) return undefined;
  const safeHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value === "string" && name.length > 0) safeHeaders[name] = value;
  }
  return { token: token.trim(), headers: safeHeaders };
}

/** Create a fetch that obtains and refreshes GitLab's short-lived AI Gateway credentials. */
export function createGitLabOAuthFetch(options: GitLabOAuthFetchOptions): typeof fetch {
  const { tokenManager, baseFetch, compatBaseUrl } = options;
  const featureFlags = options.featureFlags ?? {
    duo_agent_platform_agentic_chat: true,
    duo_agent_platform: true,
  };
  let direct: DirectAccessResponse | undefined;
  let directExpiresAt = 0;
  let directInFlight: Promise<boolean> | undefined;

  const exchangeDirectAccess = async (signal?: AbortSignal): Promise<boolean> => {
    await tokenManager.ensureFresh(signal);
    const attempted = tokenManager.getToken();
    const response = await baseFetch(directAccessUrl(options.instanceUrl), {
      method: "POST",
      headers: {
        authorization: `Bearer ${attempted}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ feature_flags: featureFlags }),
      ...(signal !== undefined ? { signal } : {}),
    });
    if (
      (response.status === 401 || response.status === 403) &&
      (await tokenManager.refreshOnUnauthorized(attempted, signal))
    ) {
      const refreshed = tokenManager.getToken();
      const retry = await baseFetch(directAccessUrl(options.instanceUrl), {
        method: "POST",
        headers: {
          authorization: `Bearer ${refreshed}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ feature_flags: featureFlags }),
        ...(signal !== undefined ? { signal } : {}),
      });
      direct = await parseDirectAccess(retry);
    } else {
      direct = await parseDirectAccess(response);
    }
    if (direct === undefined) {
      directExpiresAt = 0;
      return false;
    }
    directExpiresAt = Date.now() + 25 * 60_000;
    return true;
  };

  const ensureDirectAccess = async (
    forceRefresh: boolean,
    signal?: AbortSignal,
  ): Promise<DirectAccessResponse> => {
    if (
      !forceRefresh &&
      direct !== undefined &&
      Date.now() < directExpiresAt - DIRECT_TOKEN_REFRESH_LEEWAY_MS
    )
      return direct;
    direct = undefined;
    if (directInFlight === undefined) {
      directInFlight = exchangeDirectAccess(signal).finally(() => {
        directInFlight = undefined;
      });
    }
    if (!(await directInFlight) || direct === undefined) {
      throw new Error(
        "GitLab Duo Agent Platform access could not be established. Check that Duo is enabled for this GitLab account and sign in again with `omega login gitlab --oauth`.",
      );
    }
    return direct;
  };

  const rewriteTarget = (input: RequestInfo | URL): RequestInfo | URL => {
    if (compatBaseUrl.length === 0) return input;
    const target =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return target.startsWith(compatBaseUrl) ? target : input;
  };

  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal ?? undefined;
    const send = async (credentials: DirectAccessResponse): Promise<Response> => {
      const headers = new Headers(init?.headers);
      for (const [name, value] of Object.entries(credentials.headers)) {
        if (name.toLowerCase() !== "x-api-key") headers.set(name, value);
      }
      headers.set("authorization", `Bearer ${credentials.token}`);
      return await baseFetch(rewriteTarget(input), { ...(init ?? {}), headers });
    };
    let response = await send(await ensureDirectAccess(false, signal));
    if (response.status === 401) {
      response = await send(await ensureDirectAccess(true, signal));
    }
    return response;
  }) as typeof fetch;
}
