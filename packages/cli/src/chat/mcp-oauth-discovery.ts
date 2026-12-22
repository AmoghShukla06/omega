import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { McpServerOAuthConfig } from "./mcp-oauth.js";
import { ownField, splitLiteral } from "../own-fields.js";

/**
 * OAuth discovery for a URL-only remote MCP server, so `omega mcp add <name> --url <URL>`
 * followed by `omega mcp login <name>` reaches the consent page with no `--oauth-*` flags.
 *
 * Follows the MCP authorization spec:
 *   1. Probe the server without a token; a 401 `WWW-Authenticate: Bearer resource_metadata="…"` names the
 *      protected-resource metadata (RFC 9728). Without that header, try the `.well-known/oauth-protected-resource`
 *      URLs (path-suffixed first, then the origin).
 *   2. Read the authorization server metadata (RFC 8414, then OpenID Connect discovery) of the first
 *      `authorization_servers` entry. A server with no protected-resource metadata falls back to its origin as
 *      the authorization server (the 2025-03-26 MCP revision).
 *   3. Register a public client with dynamic client registration (RFC 7591) when the user gave no client id.
 *
 * Every field the user configured wins over a discovered one, so the manual `--oauth-*` flags stay an override
 * (for example `--oauth-client-id` for an authorization server that has no registration endpoint).
 *
 * Safety: endpoints must be https (http only on a loopback host); the metadata `issuer` must match the
 * authorization server it was fetched for; a protected-resource document must describe this server (same
 * origin, path prefix); PKCE S256 must be advertised; the registered client must be a public client (no
 * secret is ever stored). The access token stays bound to the server URL itself (`resource` is not taken from
 * the metadata), as `resolveMcpServerBinding` requires.
 */

export class McpOAuthDiscoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpOAuthDiscoveryError";
  }
}

export interface McpOAuthDiscoveryOptions {
  /** The server's transport URL (the entry's `url`). */
  readonly serverUrl: string;
  /** What the user already configured; each set field overrides discovery. */
  readonly configured?: McpServerOAuthConfig;
  readonly fetch?: typeof fetch;
  /** Picks the pinned loopback redirect registered with the authorization server (test seam). */
  readonly pickRedirectUri?: () => Promise<string>;
  readonly clientName?: string;
  readonly timeoutMs?: number;
}

export interface McpOAuthDiscoveryResult {
  /** The complete `oauth` block to persist on the server entry. */
  readonly oauth: McpServerOAuthConfig;
  /** The authorization server the endpoints came from. */
  readonly issuer: string;
  /** True when a client was registered dynamically during this discovery. */
  readonly registered: boolean;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

/** A URL Omega will talk OAuth to: https, or http on a loopback host; no credentials or fragment. */
function safeEndpoint(value: unknown, what: string, allowLoopbackHttp: boolean): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new McpOAuthDiscoveryError(`the authorization server metadata has no ${what}.`);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new McpOAuthDiscoveryError(`the authorization server's ${what} is not a URL.`);
  }
  if (url.username || url.password || url.hash) {
    throw new McpOAuthDiscoveryError(
      `the authorization server's ${what} carries credentials or a fragment; refusing it.`,
    );
  }
  // Plain http only for a server that is itself on loopback: remote metadata never points the CLI at local services.
  if (
    url.protocol !== "https:" &&
    !(allowLoopbackHttp && url.protocol === "http:" && isLoopbackHost(url.hostname))
  ) {
    throw new McpOAuthDiscoveryError(
      `the authorization server's ${what} is not https; refusing it.`,
    );
  }
  return url.href;
}

/** Parse the `resource_metadata` and `scope` parameters of a Bearer `WWW-Authenticate` challenge. */
export function parseBearerChallenge(header: string | null): {
  resourceMetadata?: string;
  scope?: string;
} {
  if (header === null) return {};
  const bearer = /(?:^|,)\s*Bearer\b(.*)$/i.exec(header);
  if (bearer === null) return {};
  const params: Record<string, string> = Object.create(null);
  const re = /([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(bearer[1] ?? "")) !== null) {
    const key = match[1]!.toLowerCase();
    if (!(key in params))
      params[key] = match[2] !== undefined ? match[2].replace(/\\(.)/g, "$1") : match[3]!;
  }
  return {
    ...(params.resource_metadata !== undefined
      ? { resourceMetadata: params.resource_metadata }
      : {}),
    ...(params.scope !== undefined ? { scope: params.scope } : {}),
  };
}

/** `.well-known` URLs for a resource or issuer URL: path-inserted first (RFC 8414 §3.1 / RFC 9728 §3.1), then origin. */
function wellKnownUrls(base: URL, suffix: string): string[] {
  const path = base.pathname.replace(/\/+$/, "");
  const urls = path.length > 0 ? [`${base.origin}/.well-known/${suffix}${path}`] : [];
  urls.push(`${base.origin}/.well-known/${suffix}`);
  return urls;
}

function sameIdentifier(a: string, b: string): boolean {
  return a.replace(/\/+$/, "") === b.replace(/\/+$/, "");
}

/** RFC 9728 §3.3 / MCP: the metadata's `resource` must be this server, or a same-origin path prefix of it. */
function resourceCovers(resource: unknown, server: URL): boolean {
  if (typeof resource !== "string") return false;
  let url: URL;
  try {
    url = new URL(resource);
  } catch {
    return false;
  }
  if (url.origin !== server.origin) return false;
  const prefix = url.pathname.replace(/\/+$/, "");
  const path = server.pathname.replace(/\/+$/, "");
  return path === prefix || path.startsWith(`${prefix}/`);
}

async function getJson(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
): Promise<Record<string, unknown> | undefined> {
  let response: Response;
  try {
    // Redirects are not followed: the origin and https checks apply to the URL actually read.
    response = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return undefined;
  }
  if (!response.ok || response.status >= 300) {
    try {
      await response.body?.cancel();
    } catch {
      // the body is not needed
    }
    return undefined;
  }
  try {
    const json = (await response.json()) as unknown;
    return json !== null && typeof json === "object" && !Array.isArray(json)
      ? (json as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Probe the MCP endpoint without a token, returning the Bearer challenge (if any). */
async function probeChallenge(
  fetchImpl: typeof fetch,
  serverUrl: string,
  timeoutMs: number,
): Promise<{ resourceMetadata?: string; scope?: string }> {
  try {
    const response = await fetchImpl(serverUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "omega", version: "0" },
        },
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    try {
      await response.body?.cancel();
    } catch {
      // the body is not needed
    }
    return response.status === 401
      ? parseBearerChallenge(response.headers.get("www-authenticate"))
      : {};
  } catch {
    return {};
  }
}

interface ResourceMetadata {
  readonly authorizationServer: string;
  readonly scopes?: readonly string[];
}

async function readResourceMetadata(
  fetchImpl: typeof fetch,
  server: URL,
  hinted: string | undefined,
  timeoutMs: number,
): Promise<ResourceMetadata | undefined> {
  const candidates: string[] = [];
  if (hinted !== undefined) {
    try {
      const url = new URL(hinted, server);
      // The hint comes from the server itself; it must stay on the server's origin.
      if (url.origin === server.origin) candidates.push(url.href);
    } catch {
      // ignore a malformed hint
    }
  }
  for (const url of wellKnownUrls(server, "oauth-protected-resource"))
    if (!candidates.includes(url)) candidates.push(url);
  for (const url of candidates) {
    const doc = await getJson(fetchImpl, url, timeoutMs);
    if (doc === undefined) continue;
    if (!resourceCovers(doc.resource, server)) {
      throw new McpOAuthDiscoveryError(
        `the protected-resource metadata at ${url} describes another resource; refusing it.`,
      );
    }
    const servers = Array.isArray(doc.authorization_servers)
      ? doc.authorization_servers.filter((s): s is string => typeof s === "string")
      : [];
    if (servers.length === 0) {
      throw new McpOAuthDiscoveryError(
        `the protected-resource metadata at ${url} names no authorization server.`,
      );
    }
    const scopes = Array.isArray(doc.scopes_supported)
      ? doc.scopes_supported.filter((s): s is string => typeof s === "string" && s.length > 0)
      : undefined;
    return {
      authorizationServer: servers[0]!,
      ...(scopes !== undefined && scopes.length > 0 ? { scopes } : {}),
    };
  }
  return undefined;
}

interface AuthorizationServerMetadata {
  readonly issuer: string;
  readonly authorizeUrl: string;
  readonly tokenUrl: string;
  readonly registrationUrl?: string;
}

async function readAuthorizationServerMetadata(
  fetchImpl: typeof fetch,
  issuer: string,
  timeoutMs: number,
  allowLoopbackHttp: boolean,
): Promise<AuthorizationServerMetadata> {
  const issuerUrl = new URL(safeEndpoint(issuer, "issuer", allowLoopbackHttp));
  const path = issuerUrl.pathname.replace(/\/+$/, "");
  // The MCP spec's order: for a path issuer, OAuth path-inserted, OIDC path-inserted, OIDC path-appended
  // (never the origin-level documents, which describe another issuer); otherwise the two origin documents.
  const candidates =
    path.length > 0
      ? [
          `${issuerUrl.origin}/.well-known/oauth-authorization-server${path}`,
          `${issuerUrl.origin}/.well-known/openid-configuration${path}`,
          `${issuerUrl.origin}${path}/.well-known/openid-configuration`,
        ]
      : [
          `${issuerUrl.origin}/.well-known/oauth-authorization-server`,
          `${issuerUrl.origin}/.well-known/openid-configuration`,
        ];
  let mismatched: string | undefined;
  for (const url of candidates) {
    const doc = await getJson(fetchImpl, url, timeoutMs);
    if (doc === undefined) continue;
    if (typeof doc.issuer !== "string" || !sameIdentifier(doc.issuer, issuerUrl.href)) {
      // A document for another issuer is never used; a later candidate may still be the right one.
      mismatched ??= url;
      continue;
    }
    const methods = doc.code_challenge_methods_supported;
    if (!Array.isArray(methods) || !methods.includes("S256")) {
      throw new McpOAuthDiscoveryError(
        `the authorization server ${issuerUrl.href} does not advertise PKCE S256; refusing it.`,
      );
    }
    return {
      issuer: issuerUrl.href,
      authorizeUrl: safeEndpoint(
        doc.authorization_endpoint,
        "authorization_endpoint",
        allowLoopbackHttp,
      ),
      tokenUrl: safeEndpoint(doc.token_endpoint, "token_endpoint", allowLoopbackHttp),
      ...(doc.registration_endpoint !== undefined
        ? {
            registrationUrl: safeEndpoint(
              doc.registration_endpoint,
              "registration_endpoint",
              allowLoopbackHttp,
            ),
          }
        : {}),
    };
  }
  if (mismatched !== undefined) {
    throw new McpOAuthDiscoveryError(
      `the authorization server metadata at ${mismatched} is for another issuer; refusing it.`,
    );
  }
  throw new McpOAuthDiscoveryError(
    `no OAuth authorization server metadata found for ${issuerUrl.href}.`,
  );
}

async function registerClient(
  fetchImpl: typeof fetch,
  registrationUrl: string,
  redirectUri: string,
  scopes: readonly string[],
  clientName: string,
  timeoutMs: number,
): Promise<string> {
  let response: Response;
  try {
    response = await fetchImpl(registrationUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_name: clientName,
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        ...(scopes.length > 0 ? { scope: scopes.join(" ") } : {}),
      }),
      // Not followed: a redirect could send the registration to a URL the https check never saw.
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new McpOAuthDiscoveryError(
      `client registration request failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!response.ok) {
    try {
      await response.body?.cancel();
    } catch {
      // ignore
    }
    throw new McpOAuthDiscoveryError(`client registration was refused (${response.status}).`);
  }
  let json: Record<string, unknown>;
  try {
    json = (await response.json()) as Record<string, unknown>;
  } catch {
    throw new McpOAuthDiscoveryError("client registration returned a response that is not JSON.");
  }
  if (
    json === null ||
    typeof json !== "object" ||
    typeof json.client_id !== "string" ||
    json.client_id.trim().length === 0
  ) {
    throw new McpOAuthDiscoveryError("client registration returned no client_id.");
  }
  const method = json.token_endpoint_auth_method;
  if (method !== undefined && method !== "none") {
    // Omega only runs public clients (PKCE, no secret on disk).
    throw new McpOAuthDiscoveryError(
      `the authorization server registered a confidential client (${String(method)}); Omega needs a public client.`,
    );
  }
  return json.client_id;
}

/** Bind 127.0.0.1:0 to learn a free port, then release it; the login binds that port again. */
export async function pickLoopbackRedirectUri(): Promise<string> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(`http://127.0.0.1:${port}/callback`));
    });
  });
}

/**
 * Discover (and register, when needed) the OAuth configuration of a remote MCP server from its URL alone.
 * Throws {@link McpOAuthDiscoveryError} with a reason when the server does not support it.
 */
export async function discoverMcpOAuthConfig(
  options: McpOAuthDiscoveryOptions,
): Promise<McpOAuthDiscoveryResult> {
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const configured = options.configured ?? {};
  let server: URL;
  try {
    server = new URL(options.serverUrl);
  } catch {
    throw new McpOAuthDiscoveryError("the server URL is not a URL.");
  }
  const loopbackServer = server.protocol === "http:" && isLoopbackHost(server.hostname);
  if (server.protocol !== "https:" && !loopbackServer) {
    throw new McpOAuthDiscoveryError("OAuth discovery needs an https server URL.");
  }

  const challenge = await probeChallenge(fetchImpl, server.href, timeoutMs);
  const resource = await readResourceMetadata(
    fetchImpl,
    server,
    challenge.resourceMetadata,
    timeoutMs,
  );
  // No protected-resource metadata: the 2025-03-26 MCP revision puts the authorization server at the server's origin.
  const issuer = resource?.authorizationServer ?? server.origin;
  const metadata = await readAuthorizationServerMetadata(
    fetchImpl,
    issuer,
    timeoutMs,
    loopbackServer,
  );

  // RFC 6749 §3.3: scope tokens are separated by single spaces.
  const challengeScope = ownField(challenge, "scope");
  const challengeScopes =
    challengeScope !== undefined ? splitLiteral(challengeScope, " ").filter(Boolean) : [];
  const scopes =
    configured.scopes !== undefined && configured.scopes.length > 0
      ? [...configured.scopes]
      : challengeScopes.length > 0
        ? challengeScopes
        : [...(resource?.scopes ?? [])];

  let clientId = configured.clientId;
  let redirectUri = configured.redirectUri;
  let registered = false;
  if (clientId === undefined) {
    if (metadata.registrationUrl === undefined) {
      throw new McpOAuthDiscoveryError(
        `the authorization server ${metadata.issuer} does not support dynamic client registration. ` +
          "Register an OAuth app with the vendor and pass its id with --oauth-client-id <ID> (and its redirect with --oauth-redirect <URL>).",
      );
    }
    redirectUri ??= await (options.pickRedirectUri ?? pickLoopbackRedirectUri)();
    clientId = await registerClient(
      fetchImpl,
      metadata.registrationUrl,
      redirectUri,
      scopes,
      options.clientName ?? "Omega CLI",
      timeoutMs,
    );
    registered = true;
  }

  const oauth: McpServerOAuthConfig = {
    authorizeUrl: configured.authorizeUrl ?? metadata.authorizeUrl,
    tokenUrl: configured.tokenUrl ?? metadata.tokenUrl,
    clientId,
    ...(scopes.length > 0 ? { scopes } : {}),
    ...(configured.resource !== undefined ? { resource: configured.resource } : {}),
    ...(redirectUri !== undefined ? { redirectUri } : {}),
  };
  return { oauth, issuer: metadata.issuer, registered };
}
