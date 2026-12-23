/**
 * sap-ai-core-auth.ts — the service key, OAuth token and orchestration deployment of an SAP AI Core
 * instance.
 *
 *  - service key: the JSON an SAP BTP service binding holds, `{ clientid, clientsecret, url,
 *    serviceurls: { AI_API_URL } }`, as the `AICORE_SERVICE_KEY` variable SAP's own SDKs read holds it.
 *  - token: `POST <url>/oauth/token` with the form body `grant_type=client_credentials`, `client_id`
 *    and `client_secret`, which answers `{ access_token, expires_in, ... }`; kept until five minutes
 *    before it expires.
 *  - deployment: `GET <AI_API_URL>/v2/lm/deployments?scenarioId=orchestration&status=RUNNING` with the
 *    `AI-Resource-Group` header; the first deployment listed is the one called, as SAP's SDK picks it.
 *
 * Wire facts from SAP's own clients: `@sap/xssec` (client credentials in the form body),
 * `@sap-ai-sdk/core` (the `AI_API_URL` root and the resource-group header) and `@sap-ai-sdk/ai-api`
 * (the deployment query), read 2026-10-03.
 *
 * @remarks Security: an error never quotes the service key's text, and the client secret lives only
 * in the token source's closure.
 */
import { createCachedAccessToken, isJsonObject, nativeRequestSignal, untilAborted, type CachedAccessToken } from "./native-provider-support.js";

/** The fields of an SAP AI Core service key the provider reads; a key's other fields are ignored. */
export interface SapAiCoreServiceKey {
  /** The OAuth client id. */
  readonly clientid: string;
  /** The OAuth client secret. */
  readonly clientsecret: string;
  /** The authentication server; the token is requested at `<url>/oauth/token`. */
  readonly url: string;
  /** The service's URLs; `AI_API_URL` is the API root. */
  readonly serviceurls: { readonly AI_API_URL: string };
}

/**
 * The service key as an object, from its JSON text or an object. Throws, naming the provider and the
 * missing field but never the key's text, when the key is not JSON, lacks a field, or holds
 * certificate credentials in place of a client secret.
 */
export function parseSapAiCoreServiceKey(value: string | SapAiCoreServiceKey, providerId: string): SapAiCoreServiceKey {
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value) as unknown;
    } catch {
      throw new Error(`${providerId}'s SAP AI Core service key is not valid JSON.`);
    }
  }
  if (!isJsonObject(parsed)) throw new Error(`${providerId}'s SAP AI Core service key is not a JSON object.`);
  const field = (name: string, text: unknown): string => {
    if (typeof text !== "string" || text.trim() === "") throw new Error(`${providerId}'s SAP AI Core service key has no ${name}.`);
    return text;
  };
  if (parsed.clientsecret === undefined && (parsed.certificate !== undefined || parsed["credential-type"] === "x509")) {
    throw new Error(
      `${providerId}'s SAP AI Core service key uses certificate (x509) credentials, which this provider cannot exchange: pass a token function and apiUrl instead.`
    );
  }
  const urls = isJsonObject(parsed.serviceurls) ? parsed.serviceurls : {};
  return {
    clientid: field("clientid", parsed.clientid),
    clientsecret: field("clientsecret", parsed.clientsecret),
    url: field("url", parsed.url),
    serviceurls: { AI_API_URL: field("serviceurls.AI_API_URL", urls.AI_API_URL) }
  };
}

/**
 * A cached OAuth token for `serviceKey`, from the client-credentials exchange at `<url>/oauth/token`.
 * An exchange is aborted after `timeoutMs` (300,000 ms when absent; 0 or less sets no deadline), and
 * only then: it is shared, so a caller whose own signal fires stops waiting without ending it.
 */
export function createSapAiCoreTokenSource(options: {
  readonly serviceKey: SapAiCoreServiceKey;
  readonly providerId: string;
  readonly fetch: typeof fetch;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}): CachedAccessToken {
  const { clientid, clientsecret, url } = options.serviceKey;
  return createCachedAccessToken(async () => {
    const signal = nativeRequestSignal(undefined, options.timeoutMs);
    const response = await sameHostFetch(options.fetch, { keyInBody: true })(`${url.replace(/\/+$/, "")}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientid, client_secret: clientsecret }).toString(),
      ...(signal !== undefined ? { signal } : {})
    });
    if (!response.ok) {
      const body = await screenedTokenErrorBody(response, [clientsecret]);
      throw Object.assign(
        new Error(`Model provider ${options.providerId} failed to get an SAP AI Core OAuth token: ${response.status} ${body}`),
        { status: response.status }
      );
    }
    const payload = (await tokenResponseJson(response, () => new Error(`Model provider ${options.providerId} got an SAP AI Core OAuth answer that is not JSON.`))) as { access_token?: unknown; expires_in?: unknown };
    if (typeof payload.access_token !== "string" || payload.access_token === "") {
      throw new Error(`Model provider ${options.providerId} got an SAP AI Core OAuth answer with no access_token.`);
    }
    return { token: payload.access_token, expiresInSeconds: typeof payload.expires_in === "number" ? payload.expires_in : 0 };
  }, options.now);
}

/**
 * The id of the first RUNNING deployment of the `orchestration` scenario in `resourceGroup`, looked
 * up once and kept; a failed lookup is not kept. Throws when there is none. When the lookup answers
 * 401 and `oauth` is given, the token is dropped and the lookup runs once more with a fresh one.
 *
 * The lookup is shared, so it runs under `timeoutMs` only: each caller stops waiting when its own
 * signal fires, and the others keep waiting.
 */
export function createSapOrchestrationDeploymentLookup(options: {
  readonly apiUrl: string;
  readonly resourceGroup: string;
  readonly bearer: () => string | Promise<string>;
  readonly oauth?: CachedAccessToken;
  readonly providerId: string;
  readonly fetch: typeof fetch;
  readonly timeoutMs?: number;
}): (signal?: AbortSignal) => Promise<string> {
  let found: Promise<string> | undefined;
  const list = async (): Promise<Response> => {
    const signal = nativeRequestSignal(undefined, options.timeoutMs);
    return sameHostFetch(options.fetch)(`${options.apiUrl}/v2/lm/deployments?scenarioId=orchestration&status=RUNNING`, {
      method: "GET",
      headers: { authorization: `Bearer ${await options.bearer()}`, "ai-resource-group": options.resourceGroup, accept: "application/json" },
      ...(signal !== undefined ? { signal } : {})
    });
  };
  const lookup = async (): Promise<string> => {
    let response = await list();
    if (response.status === 401 && options.oauth !== undefined) {
      await response.body?.cancel().catch(() => undefined);
      options.oauth.invalidate();
      response = await list();
    }
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw Object.assign(
        new Error(`Model provider ${options.providerId} failed to list SAP AI Core deployments: ${response.status} ${body}`),
        { status: response.status }
      );
    }
    const payload = (await tokenResponseJson(response, () => new Error(`Model provider ${options.providerId} got an SAP AI Core deployment list that is not JSON.`))) as { resources?: unknown };
    const first = Array.isArray(payload.resources) ? payload.resources.find((resource) => isJsonObject(resource) && typeof resource.id === "string") : undefined;
    if (!isJsonObject(first) || typeof first.id !== "string") {
      throw new Error(
        `Model provider ${options.providerId} found no RUNNING orchestration deployment in resource group '${options.resourceGroup}'. Deploy the orchestration scenario, or pass deploymentId.`
      );
    }
    return first.id;
  };
  return (signal) => {
    if (signal?.aborted === true) return Promise.reject(signal.reason);
    found ??= lookup().catch((error: unknown) => {
      found = undefined;
      throw error;
    });
    return untilAborted(found, signal);
  };
}

// The token endpoint's error body is screened for the client secret and secret shapes, then cut. Imported last (hoisted) so the lines above keep their numbers.
import { screenedTokenErrorBody, tokenResponseJson } from "./token-endpoint-error-body.js";
import { sameHostFetch } from "./same-host-fetch.js";
