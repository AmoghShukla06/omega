/**
 * Confluence Cloud tools and a page loader.
 *
 * - {@link createConfluenceTools} gives an agent five reads (search with CQL, list spaces, list pages, get a page as
 *   text, list a page's children) and two writes (create and update a page). A write tool is destructive and high
 *   risk, so the runtime holds each call for approval unless an approval handler allows it; `readOnly: true` leaves
 *   the writes out. There is no delete tool.
 * - {@link loadConfluencePages} reads pages into documents for retrieval, by space, by page ids or by a CQL query.
 * - {@link syncConfluencePages} incrementally reconciles a space into a knowledge-base target, retaining page markers
 *   and a completion cursor so a scheduler can run it repeatedly.
 *
 * Requests go to the Confluence Cloud REST API through an injected `fetch`, with a deadline and the run's abort
 * signal: the v2 API for spaces and pages
 * (https://developer.atlassian.com/cloud/confluence/rest/v2/intro/) and the v1 search endpoint
 * (https://developer.atlassian.com/cloud/confluence/rest/v1/api-group-search/). The credential is sent only in the
 * `Authorization` header: an Atlassian account email with an API token (Basic), or an OAuth 2.0 access token (Bearer)
 * through Atlassian's gateway with a `cloudId`. Errors are {@link ConfluenceToolError}s that hold a code and an HTTP
 * status, never the response, the CQL, the page text or the token. Pages are never retried.
 */
import { loadHtml } from "../document-loaders.js";
import { ownField, regExpTest } from "../own-fields.js";
import type { JsonObject, ToolAnnotations, ToolDefinition, ToolExecutionContext } from "../types.js";

/** How long one request may take, in milliseconds, unless `timeoutMs` says otherwise. */
export const CONFLUENCE_DEFAULT_TIMEOUT_MS = 30_000;
/** The most results one search or list call may ask for. */
export const CONFLUENCE_MAX_RESULTS = 250;

const MAX_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_MAX_RESULTS = 50, DEFAULT_MAX_PAGES = 5, DEFAULT_MAX_TEXT_CHARS = 20_000;
const MAX_LOADED_PAGES = 1000, LOADER_DEFAULT_PAGES = 100, MAX_PAGE_REQUESTS = 1000;
const MAX_CQL = 2000, MAX_TITLE = 255, MAX_BODY = 1_000_000, MAX_VERSION = 1_000_000_000, EXCERPT = 300;
const ID = /^[0-9]{1,32}$/u;
const CLOUD_ID = /^[A-Za-z0-9-]{1,64}$/u;
const GATEWAY = "https://api.atlassian.com/ex/confluence";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Why a Confluence call failed. */
export type ConfluenceToolErrorCode =
  | "invalid_input" | "credential_unavailable" | "unauthorized" | "forbidden" | "not_found" | "conflict"
  | "rate_limited" | "timeout" | "aborted" | "http_error" | "invalid_response";

/** The names of the tools {@link createConfluenceTools} returns. */
export type ConfluenceToolName =
  | "confluence_search" | "confluence_list_spaces" | "confluence_list_pages" | "confluence_get_page"
  | "confluence_get_page_children" | "confluence_create_page" | "confluence_update_page";

/** The parts of a `fetch` `Response` the tools read. */
export interface ConfluenceFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}
/** The `fetch` the tools call; `globalThis.fetch` fits it. */
export type ConfluenceFetch = (url: string, init: {
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: string;
  readonly signal?: AbortSignal;
}) => Promise<ConfluenceFetchResponse>;

/** A failed call: a code, the tool or loader that failed, and the HTTP status when Confluence answered. Nothing else. */
export class ConfluenceToolError extends Error {
  override readonly name = "ConfluenceToolError";
  /** Why the call failed. */
  readonly code: ConfluenceToolErrorCode;
  /** The tool (or `loadConfluencePages`) that failed. */
  readonly tool: string;
  /** The HTTP status, when Confluence answered. */
  readonly status: number | undefined;
  constructor(tool: string, code: ConfluenceToolErrorCode, status?: number) {
    super(`${tool} failed: ${code}${status === undefined ? "" : ` (HTTP ${status})`}`);
    this.tool = tool;
    this.code = code;
    this.status = status;
  }
}

/** Connection options shared by the tools and the loader. Only own properties are read. */
interface ConfluenceConnectionOptions {
  /** The Confluence Cloud site, such as `https://your-team.atlassian.net`: `https`, or `http` on a loopback host. */
  readonly siteUrl: string;
  /** The Atlassian account email. With it, `token` is an API token sent in a Basic header; without it, an OAuth 2.0 token sent as Bearer, which needs `cloudId`. */
  readonly email?: string;
  /** The site's cloud id. With it, requests go through `https://api.atlassian.com/ex/confluence/<cloudId>`; links still use `siteUrl`. */
  readonly cloudId?: string;
  /** The token. Give this or `getToken`, not both. */
  readonly token?: string;
  /** Called before each request for the token. Give this or `token`, not both. A failure is reported as `credential_unavailable` without its text. */
  readonly getToken?: () => string | Promise<string>;
  /** The HTTP client. @default globalThis.fetch */
  readonly fetch?: ConfluenceFetch;
  /** How long one request may take, in milliseconds. @default 30000 */
  readonly timeoutMs?: number;
  /** The most characters of page text returned for one page. @default 20000 */
  readonly maxTextChars?: number;
}

/** Options for {@link createConfluenceTools}. */
export interface ConfluenceToolsOptions extends ConfluenceConnectionOptions {
  /**
   * `true` leaves the write tools out. By default the write tools are on, and the runtime asks for approval on every
   * write call. Give `true` or `false`; any other value throws a `TypeError` when the tools are created.
   * @default false
   */
  readonly readOnly?: boolean;
  /** The most results one call returns, and the cap on a call's own `limit`: 1 to {@link CONFLUENCE_MAX_RESULTS}. @default 50 */
  readonly maxResults?: number;
  /** The most pages of results one call reads by following next links: 1 to 100. @default 5 */
  readonly maxPages?: number;
}

/** Options for {@link loadConfluencePages}. Give exactly one of `spaceId`, `pageIds` and `cql`. */
export interface ConfluenceLoaderOptions extends ConfluenceConnectionOptions {
  /** Load the current pages of this space. */
  readonly spaceId?: string;
  /** Load these pages. */
  readonly pageIds?: readonly string[];
  /** Load the pages a CQL query finds (other content types are skipped). */
  readonly cql?: string;
  /** The most pages loaded: 1 to 1000. @default 100 */
  readonly maxPages?: number;
  /** Also load each page's descendants, up to `maxPages` in all. Give `true` or `false`; any other value throws a `TypeError`. @default false */
  readonly includeChildren?: boolean;
  /** Cancels the load. Anything other than an `AbortSignal` throws a `TypeError`. */
  readonly signal?: AbortSignal;
}

/** One plain-text Confluence page ready for a retrieval or ingestion pipeline. */
export interface ConfluenceDocument {
  readonly pageContent: string;
  readonly metadata: Record<string, unknown>;
}

/** The persisted state for one {@link syncConfluencePages} space. */
export interface ConfluenceSyncState {
  /** An opaque completion cursor. It is the timestamp returned by the last successful run. */
  readonly cursor: string | null;
  /** The last successful run's wall-clock time, also suitable for a status surface. */
  readonly lastSyncedAt: string | null;
  /** The last run status. A failed run never replaces the previous state. */
  readonly status: "success";
  /** Page ids and the version marker observed in the source listing. `null` means Confluence did not expose a marker. */
  readonly pages: Readonly<Record<string, string | null>>;
}

/** The knowledge-base operations a Confluence sync applies after fetching changed pages. */
export interface ConfluenceSyncTarget {
  /** Replace or insert one changed page, identified by `document.metadata.pageId`. */
  upsert(document: ConfluenceDocument): void | Promise<void>;
  /** Remove a page that is no longer current in the source space. */
  remove(pageId: string): void | Promise<void>;
}

/** Options for {@link syncConfluencePages}. `spaceId`, `state` and `target` are required. */
export interface ConfluenceSyncOptions extends ConfluenceLoaderOptions {
  /** The space to reconcile. */
  readonly spaceId: string;
  /** The state returned by the previous successful run. Omit for the first full sync. */
  readonly state?: ConfluenceSyncState;
  /** The retrieval/knowledge-base sink to update. */
  readonly target: ConfluenceSyncTarget;
  /** A clock used to record a completion cursor; defaults to the current UTC time. */
  readonly now?: () => string;
}

/** What one successful sync changed and the state to persist for its next run. */
export interface ConfluenceSyncResult {
  readonly status: "success";
  readonly changedPageIds: readonly string[];
  readonly removedPageIds: readonly string[];
  readonly documents: readonly ConfluenceDocument[];
  readonly state: ConfluenceSyncState;
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading data and options

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}
function str(value: unknown): string | null { return typeof value === "string" ? value : null; }
function invalid(tool: string): ConfluenceToolError { return new ConfluenceToolError(tool, "invalid_input"); }
function badResponse(tool: string): ConfluenceToolError { return new ConfluenceToolError(tool, "invalid_response"); }

/** A boolean option: `undefined` gives the default; anything but `true` or `false` throws, without echoing the value. */
function flag(value: unknown, name: string, fallback: boolean, factory: string): boolean {
  if (value === undefined) return fallback;
  if (value !== true && value !== false) throw new TypeError(`${factory}: ${name} must be true or false.`);
  return value;
}

function integer(value: unknown, name: string, fallback: number, max: number, factory: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max) throw new TypeError(`${factory}: ${name} must be a whole number from 1 to ${max}.`);
  return value;
}

/** The site URL with no trailing slash; the value is never echoed. */
function siteBase(value: unknown, factory: string): string {
  if (typeof value !== "string" || value.length === 0) throw new TypeError(`${factory}: siteUrl must be a URL string.`);
  let url: URL;
  try { url = new URL(value); } catch { throw new TypeError(`${factory}: siteUrl is not a valid URL.`); }
  if (!(url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)))) throw new TypeError(`${factory}: siteUrl must use https (http only for a loopback host).`);
  if (url.username !== "" || url.password !== "") throw new TypeError(`${factory}: siteUrl must not hold credentials.`);
  if (url.search !== "" || url.hash !== "" || value.includes("?") || value.includes("#")) throw new TypeError(`${factory}: siteUrl must not have a query or fragment.`);
  if (url.pathname !== "/") throw new TypeError(`${factory}: siteUrl must be the site root, such as https://your-team.atlassian.net, without /wiki or another path.`);
  return url.href.replace(/\/+$/u, "");
}

interface Connection {
  readonly site: string;
  readonly api: string;
  readonly basic: boolean;
  readonly timeoutMs: number;
  readonly maxTextChars: number;
  readonly send: ConfluenceFetch;
  readonly authorization: (signal: AbortSignal) => Promise<string>;
}

function connect(options: ConfluenceConnectionOptions, factory: string): Connection {
  const site = siteBase(ownField(options, "siteUrl"), factory);
  const email = ownField(options, "email"), cloudId = ownField(options, "cloudId");
  if (email !== undefined && (typeof email !== "string" || email.length === 0)) throw new TypeError(`${factory}: email must be a non-empty string.`);
  if (cloudId !== undefined && (typeof cloudId !== "string" || !regExpTest(CLOUD_ID, cloudId))) throw new TypeError(`${factory}: cloudId must be a site's cloud id (letters, digits and dashes).`);
  if (email === undefined && cloudId === undefined) throw new TypeError(`${factory}: an OAuth 2.0 token (no email) needs cloudId.`);
  const token = ownField(options, "token"), getToken = ownField(options, "getToken");
  if ((token === undefined) === (getToken === undefined)) throw new TypeError(`${factory}: give exactly one of token and getToken.`);
  if (token !== undefined && (typeof token !== "string" || token.length === 0)) throw new TypeError(`${factory}: token must be a non-empty string.`);
  if (getToken !== undefined && typeof getToken !== "function") throw new TypeError(`${factory}: getToken must be a function.`);
  const custom = ownField(options, "fetch");
  if (custom !== undefined && typeof custom !== "function") throw new TypeError(`${factory}: fetch must be a function.`);
  const timeoutMs = integer(ownField(options, "timeoutMs"), "timeoutMs", CONFLUENCE_DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, factory);
  const maxTextChars = integer(ownField(options, "maxTextChars"), "maxTextChars", DEFAULT_MAX_TEXT_CHARS, 1_000_000, factory);
  const authorization = async (signal: AbortSignal): Promise<string> => {
    const value: unknown = token !== undefined ? token : await raced(() => Reflect.apply(getToken as () => unknown, undefined, []), signal);
    if (typeof value !== "string" || value.length === 0) throw new Error("no token");
    return email === undefined ? `Bearer ${value}` : `Basic ${Buffer.from(`${email as string}:${value}`, "utf8").toString("base64")}`;
  };
  return { site, api: cloudId === undefined ? site : `${GATEWAY}/${cloudId as string}`, basic: email !== undefined, timeoutMs, maxTextChars,
    send: (custom ?? globalThis.fetch) as ConfluenceFetch, authorization };
}

/** Wait for `work`, or for `signal` to abort, whichever comes first. */
async function raced(work: () => unknown, signal: AbortSignal): Promise<unknown> {
  let stop: (() => void) | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(work),
      new Promise<never>((_resolve, reject) => {
        stop = () => reject(new Error("stopped"));
        if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
      })
    ]);
  } finally { if (stop !== undefined) signal.removeEventListener("abort", stop); }
}

const STATUS_CODES: Record<number, ConfluenceToolErrorCode> = { 401: "unauthorized", 403: "forbidden", 404: "not_found", 409: "conflict", 429: "rate_limited" };

/** One request; resolves to the parsed JSON body. */
async function request(conn: Connection, tool: string, caller: AbortSignal | undefined, method: string, url: string, body?: JsonObject): Promise<unknown> {
  if (caller?.aborted === true) throw new ConfluenceToolError(tool, "aborted");
  const deadline = AbortSignal.timeout(conn.timeoutMs);
  const signal = caller === undefined ? deadline : AbortSignal.any([caller, deadline]);
  const stopped = (): ConfluenceToolError | undefined => caller?.aborted === true ? new ConfluenceToolError(tool, "aborted") : deadline.aborted ? new ConfluenceToolError(tool, "timeout") : undefined;
  let authorization: string;
  try { authorization = await conn.authorization(signal); } catch { throw stopped() ?? new ConfluenceToolError(tool, "credential_unavailable"); }
  if (signal.aborted) throw stopped() ?? new ConfluenceToolError(tool, "aborted");
  let response: ConfluenceFetchResponse;
  try {
    response = await raced(() => conn.send(url, { method, headers: { authorization, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal }), signal) as ConfluenceFetchResponse;
  } catch { throw stopped() ?? new ConfluenceToolError(tool, "http_error"); }
  const status = ownField(response, "status");
  if (ownField(response, "ok") !== true) {
    const code = typeof status === "number" ? STATUS_CODES[status] : undefined;
    throw new ConfluenceToolError(tool, code ?? "http_error", typeof status === "number" ? status : undefined);
  }
  try {
    const read = ownField(response, "json");
    if (typeof read !== "function") throw new TypeError("no reader");
    return await raced(() => Reflect.apply(read, response, []), signal);
  } catch { throw stopped() ?? badResponse(tool); }
}

/**
 * A `_links.next` value, checked: a plain path under `/wiki/` on the same origin. For the v1 search endpoint
 * (`search: true`), a link relative to `/wiki`, such as `/rest/api/search?cursor=...`, is also accepted, as Confluence
 * Cloud returns it.
 */
function nextUrl(conn: Connection, tool: string, next: unknown, search: boolean): string | undefined {
  if (next === undefined || next === null) return undefined;
  if (typeof next !== "string" || next.length > 2048 || next.startsWith("//") || /[\\\s\u0000-\u001f]/u.test(next) || next.includes("..") || /%2e/iu.test(next)) throw badResponse(tool);
  const path = next.startsWith("/wiki/") ? next : search && next.startsWith("/rest/api/search?") ? `/wiki${next}` : undefined;
  if (path === undefined) throw badResponse(tool);
  let url: URL;
  try { url = new URL(`${conn.api}${path}`); } catch { throw badResponse(tool); }
  if (url.origin !== new URL(conn.api).origin) throw badResponse(tool);
  return `${conn.api}${path}`;
}

/**
 * Read a list, following next links; stops at `limit` items or `pageCap` requests and says whether more remained.
 * Once `limit` items are in, the next link is not followed, so it is not checked either: it only sets `truncated`.
 */
async function collect(conn: Connection, tool: string, signal: AbortSignal | undefined, first: string, limit: number, pageCap: number, search = false): Promise<{ items: unknown[]; truncated: boolean }> {
  const items: unknown[] = [];
  let url: string | undefined = first;
  for (let requests = 1; url !== undefined; requests++) {
    const answer = await request(conn, tool, signal, "GET", url);
    const results = field(answer, "results");
    if (!Array.isArray(results)) throw badResponse(tool);
    items.push(...(results as unknown[]));
    const link = field(field(answer, "_links"), "next");
    if (items.length >= limit) return { items: items.slice(0, limit), truncated: items.length > limit || (link !== undefined && link !== null) };
    const next = nextUrl(conn, tool, link, search);
    if (next === undefined) return { items, truncated: false };
    if (requests >= pageCap) return { items, truncated: true };
    url = next;
  }
  return { items, truncated: false };
}

// ---------------------------------------------------------------------------------------------------------------------
// Inputs

function idInput(tool: string, input: unknown, key: string, optional = false): string | undefined {
  const value = field(input, key);
  if (value === undefined && optional) return undefined;
  if (typeof value !== "string" || !regExpTest(ID, value)) throw invalid(tool);
  return value;
}
function sizedText(tool: string, input: unknown, key: string, max: number, optional = false): string | undefined {
  const value = field(input, key);
  if (value === undefined && optional) return undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > max) throw invalid(tool);
  return value;
}
function limitInput(tool: string, input: unknown, fallback: number): number {
  const value = field(input, "limit");
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > fallback) throw invalid(tool);
  return value;
}
function cqlInput(tool: string, value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_CQL) throw invalid(tool);
  return value;
}

// ---------------------------------------------------------------------------------------------------------------------
// Results

/** Plain text from a page's storage-format XHTML, cut at `max` characters. */
function storageText(conn: Connection, tool: string, page: unknown): { text: string; truncated: boolean } {
  const value = field(field(field(page, "body"), "storage"), "value");
  if (typeof value !== "string") throw badResponse(tool);
  let text = "";
  if (value !== "") {
    try { text = loadHtml(value).map((document) => document.pageContent).join("\n").trim(); } catch { throw badResponse(tool); }
  }
  if (text.length <= conn.maxTextChars) return { text, truncated: false };
  const last = text.charCodeAt(conn.maxTextChars - 1);
  return { text: text.slice(0, last >= 0xd800 && last <= 0xdbff ? conn.maxTextChars - 1 : conn.maxTextChars), truncated: true };
}
function webUrl(conn: Connection, path: unknown): string | null {
  return typeof path === "string" && path.startsWith("/") && !path.startsWith("//") ? `${conn.site}/wiki${path}` : null;
}
function pageSummary(conn: Connection, tool: string, page: unknown): JsonObject {
  const id = field(page, "id"), version = field(field(page, "version"), "number");
  if (typeof id !== "string" || id === "") throw badResponse(tool);
  return { id, title: str(field(page, "title")), spaceId: str(field(page, "spaceId")), version: typeof version === "number" ? version : null,
    url: webUrl(conn, field(field(page, "_links"), "webui")) };
}
function plain(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.split("@@@hl@@@").join("").split("@@@endhl@@@").join("").slice(0, EXCERPT);
}
function searchHit(conn: Connection, hit: unknown): JsonObject {
  const content = field(hit, "content");
  return { id: str(field(content, "id")), type: str(field(content, "type")), title: str(field(hit, "title")) ?? str(field(content, "title")),
    url: webUrl(conn, field(hit, "url")), excerpt: plain(field(hit, "excerpt")), lastModified: str(field(hit, "lastModified")) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Tools

function annotations(title: string, write: boolean, basic: boolean): ToolAnnotations {
  const auth: NonNullable<ToolAnnotations["auth"]> = [basic
    ? { type: "http", scheme: "basic", name: "Authorization", description: "An Atlassian account email and API token, sent as a Basic header." }
    : { type: "http", scheme: "bearer", name: "Authorization", description: "A Confluence Cloud OAuth 2.0 access token, sent as a bearer token." }];
  return write
    ? { title, destructive: true, idempotent: false, openWorld: true, risk: "high", auth, dataClasses: ["workspace-content"],
      permissions: [{ id: "confluence.write", label: "Change Confluence pages", surface: "document", grants: ["write", "network"], scope: "account",
        reason: "Creates or changes pages in Confluence.", risk: "high", duration: "per-call" }] }
    : { title, readOnly: true, idempotent: true, openWorld: true, risk: "low", auth, dataClasses: ["workspace-content"],
      permissions: [{ id: "confluence.read", label: "Read Confluence pages", surface: "document", grants: ["read", "network"], scope: "account",
        reason: "Reads the spaces and pages the account can see.", risk: "low", duration: "per-call" }] };
}
const object = (properties: JsonObject, required: string[] = []): JsonObject => ({ type: "object", properties, ...(required.length === 0 ? {} : { required }), additionalProperties: false });
const idProperty = (what: string): JsonObject => ({ type: "string", pattern: "^[0-9]{1,32}$", description: `The ${what}: digits only.` });

/**
 * Creates the Confluence tools: `confluence_search`, `confluence_list_spaces`, `confluence_list_pages`,
 * `confluence_get_page` and `confluence_get_page_children` read; `confluence_create_page` and `confluence_update_page`
 * write (omitted with `readOnly: true`). Ids are digits only, a title is 1 to 255 characters, and a body is
 * storage-format XHTML of at most 1,000,000 characters; CQL is at most 2,000 characters. All of it is checked before
 * any request. `confluence_update_page` takes the `versionNumber` the caller read (from `confluence_get_page`) and
 * sends the next one, so a page changed in between fails with `conflict`; without a `title` it keeps the current one.
 * A list follows `_links.next` only when it is a path under `/wiki/` on the same origin (for search, also the v1 link
 * relative to `/wiki`), up to `maxPages` requests. The write tools are on unless `readOnly: true`, and the runtime asks
 * for approval on every write call.
 *
 * @throws TypeError when `siteUrl` is not the root of an `https` site (or `http` on loopback), when neither or both of
 * `token` and `getToken` are given, when neither `email` nor `cloudId` is given, or when `readOnly` is not `true` or
 * `false`.
 */
export function createConfluenceTools(options: ConfluenceToolsOptions): ToolDefinition[] {
  const factory = "createConfluenceTools";
  const conn = connect(options, factory);
  const readOnly = flag(ownField(options, "readOnly"), "readOnly", false, factory);
  const maxResults = integer(ownField(options, "maxResults"), "maxResults", DEFAULT_MAX_RESULTS, CONFLUENCE_MAX_RESULTS, factory);
  const maxPages = integer(ownField(options, "maxPages"), "maxPages", DEFAULT_MAX_PAGES, 100, factory);
  const signalOf = (context: ToolExecutionContext): AbortSignal | undefined => {
    const signal = field(context, "signal");
    return signal instanceof AbortSignal ? signal : undefined;
  };
  const api = (path: string): string => `${conn.api}/wiki${path}`;
  const read = (title: string) => annotations(title, false, conn.basic);
  const write = (title: string) => annotations(title, true, conn.basic);
  const limitProperty: JsonObject = { type: "integer", minimum: 1, maximum: maxResults, description: `How many results to return, at most ${maxResults}.` };
  const pageSize = (limit: number): number => Math.min(limit, 100);

  const tools: ToolDefinition[] = [
    {
      name: "confluence_search",
      description: "Search Confluence with a CQL query, such as `type = page AND text ~ \"launch\"`. Returns ids, titles, URLs and excerpts; truncated is true when there are more results.",
      inputSchema: object({ cql: { type: "string", minLength: 1, maxLength: MAX_CQL, description: `The CQL query, at most ${MAX_CQL} characters.` }, limit: limitProperty }, ["cql"]),
      annotations: read("Search Confluence"),
      async execute(input, context) {
        const tool = "confluence_search";
        const cql = cqlInput(tool, field(input, "cql"));
        const limit = limitInput(tool, input, maxResults);
        const { items, truncated } = await collect(conn, tool, signalOf(context), api(`/rest/api/search?cql=${encodeURIComponent(cql)}&limit=${pageSize(limit)}`), limit, maxPages, true);
        return { results: items.map((hit) => searchHit(conn, hit)), truncated };
      }
    },
    {
      name: "confluence_list_spaces",
      description: "List the Confluence spaces the account can see: id, key, name and type.",
      inputSchema: object({ limit: limitProperty }),
      annotations: read("List Confluence spaces"),
      async execute(input, context) {
        const tool = "confluence_list_spaces";
        const limit = limitInput(tool, input, maxResults);
        const { items, truncated } = await collect(conn, tool, signalOf(context), api(`/api/v2/spaces?limit=${pageSize(limit)}`), limit, maxPages);
        return { spaces: items.map((space) => ({ id: str(field(space, "id")), key: str(field(space, "key")), name: str(field(space, "name")), type: str(field(space, "type")) })), truncated };
      }
    },
    {
      name: "confluence_list_pages",
      description: "List the current pages of a Confluence space: id and title.",
      inputSchema: object({ spaceId: idProperty("space id"), limit: limitProperty }, ["spaceId"]),
      annotations: read("List Confluence pages"),
      async execute(input, context) {
        const tool = "confluence_list_pages";
        const spaceId = idInput(tool, input, "spaceId")!;
        const limit = limitInput(tool, input, maxResults);
        const { items, truncated } = await collect(conn, tool, signalOf(context), api(`/api/v2/spaces/${spaceId}/pages?limit=${pageSize(limit)}&status=current`), limit, maxPages);
        return { pages: items.map((item) => ({ id: str(field(item, "id")), title: str(field(item, "title")), spaceId: str(field(item, "spaceId")) })), truncated };
      }
    },
    {
      name: "confluence_get_page",
      description: "Read a Confluence page: title, space, version number, URL and its content as plain text. truncated is true when the text was cut.",
      inputSchema: object({ pageId: idProperty("page id") }, ["pageId"]),
      annotations: read("Read a Confluence page"),
      async execute(input, context) {
        const tool = "confluence_get_page";
        const pageId = idInput(tool, input, "pageId")!;
        const page = await request(conn, tool, signalOf(context), "GET", api(`/api/v2/pages/${pageId}?body-format=storage`));
        return { ...pageSummary(conn, tool, page), ...storageText(conn, tool, page) };
      }
    },
    {
      name: "confluence_get_page_children",
      description: "List the child pages of a Confluence page: id and title.",
      inputSchema: object({ pageId: idProperty("page id"), limit: limitProperty }, ["pageId"]),
      annotations: read("List a Confluence page's children"),
      async execute(input, context) {
        const tool = "confluence_get_page_children";
        const pageId = idInput(tool, input, "pageId")!;
        const limit = limitInput(tool, input, maxResults);
        const { items, truncated } = await collect(conn, tool, signalOf(context), api(`/api/v2/pages/${pageId}/children?limit=${pageSize(limit)}`), limit, maxPages);
        return { children: items.map((item) => ({ id: str(field(item, "id")), title: str(field(item, "title")), spaceId: str(field(item, "spaceId")) })), truncated };
      }
    }
  ];
  if (readOnly) return tools;

  tools.push(
    {
      name: "confluence_create_page",
      description: "Create a Confluence page in a space, optionally under a parent page. body is storage-format XHTML, such as `<p>Hello</p>`.",
      inputSchema: object({
        spaceId: idProperty("space id"),
        title: { type: "string", minLength: 1, maxLength: MAX_TITLE, description: "The page title, 1 to 255 characters." },
        body: { type: "string", minLength: 1, maxLength: MAX_BODY, description: "The page content as storage-format XHTML." },
        parentId: idProperty("parent page id")
      }, ["spaceId", "title", "body"]),
      annotations: write("Create a Confluence page"),
      async execute(input, context) {
        const tool = "confluence_create_page";
        const spaceId = idInput(tool, input, "spaceId")!, parentId = idInput(tool, input, "parentId", true);
        const title = sizedText(tool, input, "title", MAX_TITLE)!, body = sizedText(tool, input, "body", MAX_BODY)!;
        const page = await request(conn, tool, signalOf(context), "POST", api("/api/v2/pages"),
          { spaceId, status: "current", title, ...(parentId === undefined ? {} : { parentId }), body: { representation: "storage", value: body } });
        return pageSummary(conn, tool, page);
      }
    },
    {
      name: "confluence_update_page",
      description: "Replace a Confluence page's content (and optionally its title). versionNumber is the page's current version number, from confluence_get_page; "
        + "a page changed since then is refused with a conflict. body is storage-format XHTML.",
      inputSchema: object({
        pageId: idProperty("page id"),
        title: { type: "string", minLength: 1, maxLength: MAX_TITLE, description: "The new title. Leave it out to keep the current one." },
        body: { type: "string", minLength: 1, maxLength: MAX_BODY, description: "The new content as storage-format XHTML." },
        versionNumber: { type: "integer", minimum: 1, maximum: MAX_VERSION, description: "The page's current version number." }
      }, ["pageId", "body", "versionNumber"]),
      annotations: write("Update a Confluence page"),
      async execute(input, context) {
        const tool = "confluence_update_page";
        const pageId = idInput(tool, input, "pageId")!, signal = signalOf(context);
        const body = sizedText(tool, input, "body", MAX_BODY)!, given = sizedText(tool, input, "title", MAX_TITLE, true);
        const version = field(input, "versionNumber");
        if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1 || version > MAX_VERSION) throw invalid(tool);
        let title = given;
        if (title === undefined) {
          const current = str(field(await request(conn, tool, signal, "GET", api(`/api/v2/pages/${pageId}`)), "title"));
          if (current === null || current === "") throw badResponse(tool);
          title = current;
        }
        const page = await request(conn, tool, signal, "PUT", api(`/api/v2/pages/${pageId}`),
          { id: pageId, status: "current", title, body: { representation: "storage", value: body }, version: { number: version + 1 } });
        return pageSummary(conn, tool, page);
      }
    }
  );
  return tools;
}

// ---------------------------------------------------------------------------------------------------------------------
// Loader

/**
 * Loads Confluence pages as documents for retrieval, one per page: `pageContent` is the page's text and `metadata`
 * holds `source` (the page URL), `pageId`, `title`, `spaceId`, `version` and `lastModified`. Give exactly one of
 * `spaceId`, `pageIds` and `cql`; `includeChildren` adds descendants. At most `maxPages` pages are loaded. Ids and
 * CQL are checked before any request. Failures are {@link ConfluenceToolError}s.
 */
export async function loadConfluencePages(options: ConfluenceLoaderOptions): Promise<ConfluenceDocument[]> {
  const tool = "loadConfluencePages";
  const conn = connect(options, tool);
  const givenSignal: unknown = ownField(options, "signal");
  if (givenSignal !== undefined && !(givenSignal instanceof AbortSignal)) throw new TypeError(`${tool}: signal must be an AbortSignal.`);
  const signal = givenSignal as AbortSignal | undefined;
  const maxPages = integer(ownField(options, "maxPages"), "maxPages", LOADER_DEFAULT_PAGES, MAX_LOADED_PAGES, tool);
  const includeChildren = flag(ownField(options, "includeChildren"), "includeChildren", false, tool);
  const spaceId: unknown = ownField(options, "spaceId"), pageIds: unknown = ownField(options, "pageIds"), cql: unknown = ownField(options, "cql");
  if ([spaceId, pageIds, cql].filter((selector) => selector !== undefined).length !== 1) throw invalid(tool);
  if (spaceId !== undefined && !(typeof spaceId === "string" && regExpTest(ID, spaceId))) throw invalid(tool);
  if (pageIds !== undefined && !(Array.isArray(pageIds) && pageIds.length >= 1 && pageIds.length <= MAX_LOADED_PAGES && pageIds.every((id) => typeof id === "string" && regExpTest(ID, id)))) throw invalid(tool);
  if (cql !== undefined) cqlInput(tool, cql);
  const api = (path: string): string => `${conn.api}/wiki${path}`;

  let ids: string[] = [];
  if (spaceId !== undefined) {
    const { items } = await collect(conn, tool, signal, api(`/api/v2/spaces/${spaceId as string}/pages?limit=100&status=current`), maxPages, MAX_PAGE_REQUESTS);
    ids = items.map((item) => field(item, "id")).filter((id): id is string => typeof id === "string" && regExpTest(ID, id));
  } else if (pageIds !== undefined) {
    ids = [...(pageIds as string[])];
  } else {
    const { items } = await collect(conn, tool, signal, api(`/rest/api/search?cql=${encodeURIComponent(cql as string)}&limit=100`), maxPages, MAX_PAGE_REQUESTS, true);
    ids = items.filter((hit) => field(field(hit, "content"), "type") === "page").map((hit) => field(field(hit, "content"), "id"))
      .filter((id): id is string => typeof id === "string" && regExpTest(ID, id));
  }
  ids = [...new Set(ids)].slice(0, maxPages);
  if (includeChildren) {
    const seen = new Set(ids);
    for (let at = 0; at < ids.length && ids.length < maxPages; at++) {
      const { items } = await collect(conn, tool, signal, api(`/api/v2/pages/${ids[at]!}/children?limit=100`), maxPages - ids.length, MAX_PAGE_REQUESTS);
      for (const item of items) {
        const id = field(item, "id");
        if (typeof id === "string" && regExpTest(ID, id) && !seen.has(id) && ids.length < maxPages) { seen.add(id); ids.push(id); }
      }
    }
  }
  const documents: ConfluenceDocument[] = [];
  for (const id of ids) {
    const page = await request(conn, tool, signal, "GET", api(`/api/v2/pages/${id}?body-format=storage`));
    const summary = pageSummary(conn, tool, page);
    const created = field(field(page, "version"), "createdAt");
    documents.push({
      pageContent: storageText(conn, tool, page).text,
      metadata: { source: field(summary, "url"), pageId: field(summary, "id"), title: field(summary, "title"), spaceId: field(summary, "spaceId"), version: field(summary, "version"), lastModified: str(created) }
    });
  }
  return documents;
}

interface ConfluenceSyncPage {
  readonly id: string;
  readonly marker: string | null;
}

function syncPageMarker(value: unknown): string | null {
  const version = field(field(value, "version"), "number");
  if (typeof version === "number" && Number.isSafeInteger(version) && version >= 1) return `version:${version}`;
  const createdAt = str(field(field(value, "version"), "createdAt"));
  if (createdAt !== null) return `modified:${createdAt}`;
  const updatedAt = str(field(value, "updatedAt")) ?? str(field(value, "lastModified"));
  return updatedAt === null ? null : `modified:${updatedAt}`;
}

function syncStatePages(value: unknown, tool: string): Map<string, string | null> {
  if (value === undefined) return new Map();
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${tool}: state must be an object.`);
  const status = field(value, "status"), cursor = field(value, "cursor"), lastSyncedAt = field(value, "lastSyncedAt");
  if (status !== "success" || (cursor !== null && typeof cursor !== "string") || (lastSyncedAt !== null && typeof lastSyncedAt !== "string")) {
    throw new TypeError(`${tool}: state is not a successful sync state.`);
  }
  const pages = field(value, "pages");
  if (pages === null || typeof pages !== "object" || Array.isArray(pages)) throw new TypeError(`${tool}: state.pages must be an object.`);
  const result = new Map<string, string | null>();
  for (const [id, marker] of Object.entries(pages)) {
    if (!regExpTest(ID, id) || (marker !== null && typeof marker !== "string")) throw new TypeError(`${tool}: state.pages is invalid.`);
    result.set(id, marker as string | null);
  }
  return result;
}

function syncTarget(value: unknown, tool: string): ConfluenceSyncTarget {
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || typeof ownField(value, "upsert") !== "function" || typeof ownField(value, "remove") !== "function") {
    throw new TypeError(`${tool}: target must provide upsert and remove functions.`);
  }
  return value as ConfluenceSyncTarget;
}

function syncPageList(items: unknown[], tool: string): ConfluenceSyncPage[] {
  const pages: ConfluenceSyncPage[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const id = field(item, "id");
    if (typeof id !== "string" || !regExpTest(ID, id)) throw badResponse(tool);
    if (seen.has(id)) continue;
    seen.add(id);
    pages.push({ id, marker: syncPageMarker(item) });
  }
  return pages;
}

/**
 * Reconciles the current pages in one space with a caller-owned knowledge-base target.
 *
 * The Confluence space listing supplies the incremental marker (normally its version number), so unchanged pages are
 * not downloaded again. Pages absent from the listing are removed from the target. Persist the returned `state` and
 * pass it to the next run; a failed run throws before returning a replacement state. The completion cursor is an
 * opaque timestamp for scheduling/status displays because the Confluence v2 listing has no `updated-since` parameter.
 * The target is updated only after the listing succeeds, and its upserts run before removals. A target failure can leave
 * a partial target update; do not persist the returned state unless this function resolves.
 */
export async function syncConfluencePages(options: ConfluenceSyncOptions): Promise<ConfluenceSyncResult> {
  const tool = "syncConfluencePages";
  const conn = connect(options, tool);
  const spaceId = ownField(options, "spaceId");
  if (typeof spaceId !== "string" || !regExpTest(ID, spaceId)) throw invalid(tool);
  const signalValue = ownField(options, "signal");
  if (signalValue !== undefined && !(signalValue instanceof AbortSignal)) throw new TypeError(`${tool}: signal must be an AbortSignal.`);
  const signal = signalValue as AbortSignal | undefined;
  const maxPages = integer(ownField(options, "maxPages"), "maxPages", MAX_LOADED_PAGES, MAX_LOADED_PAGES, tool);
  const previous = syncStatePages(ownField(options, "state"), tool);
  const target = syncTarget(ownField(options, "target"), tool);
  const now = ownField(options, "now");
  if (now !== undefined && typeof now !== "function") throw new TypeError(`${tool}: now must be a function.`);
  const completedAt = now === undefined ? new Date().toISOString() : Reflect.apply(now as () => unknown, undefined, []);
  if (typeof completedAt !== "string" || completedAt.length === 0) throw new TypeError(`${tool}: now must return a non-empty string.`);

  const api = (path: string): string => `${conn.api}/wiki${path}`;
  const listed = await collect(conn, tool, signal, api(`/api/v2/spaces/${spaceId}/pages?limit=100&status=current`), maxPages, MAX_PAGE_REQUESTS);
  // Never turn a capped listing into deletions: the caller must raise maxPages or split the space.
  if (listed.truncated) throw badResponse(tool);
  const current = syncPageList(listed.items, tool);
  const currentIds = new Set(current.map((page) => page.id));
  const changedPageIds = current.filter((page) => previous.get(page.id) !== page.marker || page.marker === null).map((page) => page.id);
  const removedPageIds = [...previous.keys()].filter((id) => !currentIds.has(id));

  let documents: ConfluenceDocument[] = [];
  if (changedPageIds.length > 0) {
    const loaderOptions = {
      siteUrl: ownField(options, "siteUrl"), email: ownField(options, "email"), cloudId: ownField(options, "cloudId"),
      token: ownField(options, "token"), getToken: ownField(options, "getToken"), fetch: ownField(options, "fetch"),
      timeoutMs: ownField(options, "timeoutMs"), maxTextChars: ownField(options, "maxTextChars"),
      pageIds: changedPageIds, maxPages: changedPageIds.length, signal
    } as unknown as ConfluenceLoaderOptions;
    documents = await loadConfluencePages(loaderOptions);
    for (const document of documents) await target.upsert(document);
  }
  for (const pageId of removedPageIds) await target.remove(pageId);

  const pages: Record<string, string | null> = {};
  for (const page of current) pages[page.id] = page.marker;
  const state: ConfluenceSyncState = { cursor: completedAt, lastSyncedAt: completedAt, status: "success", pages };
  return { status: "success", changedPageIds, removedPageIds, documents, state };
}
