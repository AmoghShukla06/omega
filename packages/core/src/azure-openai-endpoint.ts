/**
 * azure-openai-endpoint.ts — where an Azure OpenAI request goes and how it authenticates.
 *
 * Shared by the chat provider (`azure-openai-provider.ts`) and the embedder (`azure-openai-embedder.ts`), so
 * the two can never disagree about a URL or a header. Azure differs from a plain OpenAI-compatible
 * server in three wire facts, all handled here:
 *
 *  - THE DEPLOYMENT IS A PATH SEGMENT. The classic data-plane API is
 *    `<endpoint>/openai/deployments/<deployment>/<operation>?api-version=<version>`; the model the
 *    deployment serves is chosen in the Azure portal, not by the request body.
 *  - THE v1 API IS A SECOND SHAPE. An endpoint whose path ends in `/openai/v1` (Azure OpenAI or Azure
 *    AI Foundry) takes `<endpoint>/<operation>` with the deployment name in the body's `model` field,
 *    and needs no `api-version`.
 *  - THE KEY IS NOT A BEARER. An API key travels in an `api-key` header; only a Microsoft Entra ID
 *    access token travels as `Authorization: Bearer`.
 */

import { pathSegment } from "./path-segment.js";

/**
 * The `api-version` sent to the deployments API when none is configured. The v1 API sends none by
 * default.
 */
export const AZURE_OPENAI_DEFAULT_API_VERSION = "2024-10-21";

/** Which Azure OpenAI data-plane API a request uses. */
export type AzureOpenAIApi = "deployments" | "v1";

/** Where an Azure OpenAI deployment lives. */
export interface AzureOpenAIEndpointOptions {
  /**
   * The resource endpoint, such as `https://<resource>.openai.azure.com`, or a v1 endpoint ending in
   * `/openai/v1`, such as `https://<resource>.services.ai.azure.com/openai/v1`. A path in front of
   * `/openai` (an API Management gateway's prefix, for example) is kept. It must not carry a query, a
   * fragment, or an `/openai` path segment other than a trailing `/openai/v1`: the portal's Target URI,
   * which already holds `/openai/deployments/<deployment>/…`, is refused.
   */
  readonly endpoint: string;
  /**
   * The deployment name you gave the model in Azure. The deployments API puts it in the URL path; the
   * v1 API sends it as the request's `model` field.
   */
  readonly deployment: string;
  /**
   * `"deployments"` for `<endpoint>/openai/deployments/<deployment>/…?api-version=…`, `"v1"` for
   * `<endpoint>/openai/v1/…`. When absent, an endpoint whose path ends in `/openai/v1` means `"v1"`,
   * and any other endpoint means `"deployments"`.
   */
  readonly api?: AzureOpenAIApi;
  /**
   * The `api-version` query sent on every request. When absent, the deployments API sends
   * {@link AZURE_OPENAI_DEFAULT_API_VERSION} and the v1 API sends none. An empty string sends none.
   */
  readonly apiVersion?: string;
}

/** A resolved Azure OpenAI endpoint. */
export interface AzureOpenAIEndpoint {
  /** The API the endpoint resolved to. */
  readonly api: AzureOpenAIApi;
  /** The URL each operation (`/chat/completions`, `/embeddings`) is appended to. */
  readonly baseUrl: string;
  /** The `api-version` query value, or `undefined` to send none. */
  readonly apiVersion: string | undefined;
}

/** How an Azure OpenAI request authenticates. A token wins over a key. */
export interface AzureOpenAIAuth {
  /** An Azure OpenAI API key, sent as the `api-key` header. */
  readonly apiKey?: string;
  /**
   * Returns a Microsoft Entra ID access token (scope `https://cognitiveservices.azure.com/.default`),
   * called before every request and sent as `Authorization: Bearer <token>`.
   */
  readonly token?: () => string | Promise<string>;
}

const V1_SUFFIX = "/openai/v1";

/**
 * Resolve an endpoint and a deployment into the URL operations are appended to. Throws, naming
 * `label`, for an endpoint that is not an http(s) URL, that carries a query or fragment, whose path
 * already holds an `/openai` segment other than a trailing `/openai/v1`, or that is a v1 endpoint
 * while `api` asks for deployments, and for an empty deployment name.
 */
export function resolveAzureOpenAIEndpoint(options: AzureOpenAIEndpointOptions, label: string): AzureOpenAIEndpoint {
  const deployment = options.deployment.trim();
  if (deployment.length === 0) {
    throw new Error(`${label}: the Azure OpenAI deployment name is empty.`);
  }
  let url: URL;
  try {
    url = new URL(options.endpoint.trim());
  } catch {
    throw new Error(`${label}: the Azure OpenAI endpoint must be an http(s) URL, such as https://<resource>.openai.azure.com; got '${options.endpoint}'.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`${label}: the Azure OpenAI endpoint must be an http(s) URL, such as https://<resource>.openai.azure.com; got '${options.endpoint}'.`);
  }
  if (url.search !== "" || url.hash !== "") {
    throw new Error(`${label}: the Azure OpenAI endpoint must not carry a query or fragment; set the api-version with apiVersion instead.`);
  }
  const path = url.pathname.replace(/\/+$/, "");
  const isV1Endpoint = path.toLowerCase().endsWith(V1_SUFFIX);
  const api = options.api ?? (isV1Endpoint ? "v1" : "deployments");
  if (api === "deployments" && isV1Endpoint) {
    throw new Error(`${label}: the endpoint ends in ${V1_SUFFIX}, which serves the v1 API; give the resource root for the deployments API, or leave api unset.`);
  }
  const rootPath = isV1Endpoint ? path.slice(0, -V1_SUFFIX.length) : path;
  if (rootPath.split("/").some((segment) => segment.toLowerCase() === "openai")) {
    throw new Error(
      `${label}: the Azure OpenAI endpoint already holds '/openai' (path '${url.pathname}'); give the resource root, such as https://<resource>.openai.azure.com, and Omega adds /openai/deployments/<deployment> itself, or a v1 endpoint ending in ${V1_SUFFIX}.`
    );
  }
  const root = `${url.origin}${rootPath}`;
  const baseUrl = api === "v1"
    ? `${root}${V1_SUFFIX}`
    : `${root}/openai/deployments/${pathSegment(deployment, `${label}: the Azure OpenAI deployment name`)}`;
  const configured = options.apiVersion;
  const apiVersion = configured !== undefined
    ? (configured.length > 0 ? configured : undefined)
    : (api === "deployments" ? AZURE_OPENAI_DEFAULT_API_VERSION : undefined);
  return { api, baseUrl, apiVersion };
}

/** `url` with `api-version` set when there is one; unchanged otherwise. */
export function withAzureApiVersion(url: string, apiVersion: string | undefined): string {
  if (apiVersion === undefined) return url;
  const parsed = new URL(url);
  parsed.searchParams.set("api-version", apiVersion);
  return parsed.toString();
}

/**
 * The headers that authenticate one request: `Authorization: Bearer` from `token` when it is set and
 * returns a value, else `api-key` from a non-empty `apiKey`, else none (Azure then answers 401).
 */
export async function azureOpenAIAuthHeaders(auth: AzureOpenAIAuth): Promise<Record<string, string>> {
  if (auth.token !== undefined) {
    const token = await auth.token();
    return token ? { authorization: `Bearer ${token}` } : {};
  }
  return auth.apiKey ? { "api-key": auth.apiKey } : {};
}
