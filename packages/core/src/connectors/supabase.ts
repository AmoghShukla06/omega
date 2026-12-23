/**
 * Native Supabase connector: tools an agent uses to read tables through PostgREST, to call database functions
 * the caller lists as read-only, to list and download text files from Storage and, behind approval, to insert,
 * update and delete rows, to call any other database function and to upload text files.
 *
 * Every request goes to the project's own API origin (`https://<ref>.supabase.co`) with the key in the `apikey`
 * and `Authorization: Bearer` headers only. The module does no OAuth: pass a user JWT, an anon key or a
 * service-role key as `token`, or return it from `getToken`. Row-level security applies to a user JWT and to the
 * anon key; a service-role key bypasses it, so give an agent that key only when you mean to. The key never
 * appears in a tool result, an error or a trace. Errors carry the HTTP status and the short error code Supabase
 * sends, never the message, the details, the body, the query or the key. Results are compact projections, bounded
 * in size, and made of whole items only.
 *
 * API references: PostgREST tables https://postgrest.org/en/stable/references/api/tables_views.html,
 * Supabase Storage https://supabase.com/docs/reference/javascript/storage-from-list.
 *
 * Read tools are `readOnly` and low risk. Every write tool is `destructive` with risk `"high"`, and
 * `supabase_delete` is `"critical"` and asks for approval on every call, so the runtime asks the `approveTool`
 * handler before each call and refuses the call when there is none.
 */

import { ownField } from "../own-fields.js";
import type { JsonObject, JsonValue, ToolAnnotations, ToolAuthRequirement, ToolDefinition, ToolExecutionContext, ToolRiskLevel } from "../types.js";

/** Milliseconds a request may take before it is aborted, unless `timeoutMs` overrides it. */
export const SUPABASE_DEFAULT_TIMEOUT_MS = 30_000;

/** The most records one tool call returns. `maxResults` can only lower it; it defaults to 100. */
export const SUPABASE_MAX_RESULTS = 500;

const DEFAULT_MAX_RESULTS = 100;
const DEFAULT_MAX_PAGES = 5;
const MAX_PAGES = 20;
const PAGE_SIZE = 100;
const MAX_RESULT_BYTES = 64 * 1024;
const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_DOWNLOAD_READ_BYTES = 1024 * 1024;
const MAX_UPLOAD_CHARS = 128 * 1024;
const MAX_FILTERS = 10;
const MAX_COLUMNS = 50;
const MAX_ORDER = 3;
const MAX_IN_VALUES = 50;
const MAX_ROWS_PER_INSERT = 100;
const MAX_ROW_COLUMNS = 100;
const MAX_CELL_CHARS = 1000;
const MAX_STRING_CHARS = 65_536;
const MAX_JSON_DEPTH = 6;
const MAX_TOKEN_CHARS = 4096;
const MAX_RETRY_AFTER_MS = 5_000;
const DEFAULT_RETRY_AFTER_MS = 500;
const MAX_READ_ONLY_RPC = 50;

/** The names of the tools {@link createSupabaseTools} returns. */
export type SupabaseToolName =
  | "supabase_select"
  | "supabase_rpc_read"
  | "supabase_storage_list"
  | "supabase_storage_download"
  | "supabase_insert"
  | "supabase_update"
  | "supabase_rpc"
  | "supabase_storage_upload"
  | "supabase_delete";

/**
 * The part of `fetch` the connector uses. The global `fetch` satisfies it; a test passes a stand-in that
 * records each request.
 */
export type SupabaseFetch = (
  url: string,
  init: { readonly method: string; readonly headers: Record<string, string>; readonly body?: string; readonly signal: AbortSignal }
) => Promise<{
  readonly status: number;
  readonly ok: boolean;
  readonly headers: { get(name: string): string | null };
  /** The body as a stream. A download is read through it, so no more than 1 MiB is read. */
  readonly body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}>;

/** Options for {@link createSupabaseTools}. Pass `projectUrl` and exactly one of `token` and `getToken`. */
export interface SupabaseToolsOptions {
  /** The project's API origin, `https://<ref>.supabase.co`. `http` is accepted on a loopback host only, for a local stack. */
  readonly projectUrl?: string;
  /** A user JWT, anon key or service-role key. Sent only in the `apikey` and `Authorization` headers. */
  readonly token?: string;
  /**
   * Returns the key for each request instead of a fixed `token`, for a token that rotates or lives in a secret
   * store. A rejection fails the call with code `credential_unavailable`, without its message.
   */
  readonly getToken?: () => string | Promise<string>;
  /** The `fetch` each request goes through. Default: `globalThis.fetch`, read when the request is made. */
  readonly fetch?: SupabaseFetch;
  /** Milliseconds before a request is aborted with code `timeout`. Default {@link SUPABASE_DEFAULT_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /** The most records one call returns, from 1 to {@link SUPABASE_MAX_RESULTS}. Default 100. */
  readonly maxResults?: number;
  /** The most pages one select or list call follows, from 1 to 20. Default 5. */
  readonly maxPages?: number;
  /**
   * Return only the read tools, so the agent cannot change anything in the project. Default `false`. Must be
   * `true` or `false`; any other value is a `TypeError`.
   */
  readonly readOnly?: boolean;
  /**
   * Set `false` to leave out `supabase_delete`. Deleting is on by default, with approval on every call. Must be
   * `true` or `false`; any other value is a `TypeError`.
   */
  readonly allowDelete?: boolean;
  /**
   * Database functions that change nothing. When it is not empty, `supabase_rpc_read` calls those functions as a
   * read tool, also with `readOnly`. Every other function goes through `supabase_rpc`, a write tool.
   */
  readonly readOnlyRpc?: readonly string[];
  /**
   * The API origin, for tests only: an `https` origin, or `http` on a loopback host, with no path, query or
   * credentials. It replaces `projectUrl`.
   */
  readonly baseUrl?: string;
}

/** Why a Supabase tool call failed. */
export type SupabaseToolErrorCode =
  | "invalid_input"
  | "credential_unavailable"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "rate_limited"
  | "timeout"
  | "aborted"
  | "http_error"
  | "invalid_response";

/**
 * A failed Supabase call. The message names the tool, the HTTP status and Supabase's short error code; it never
 * holds the key, the request or the response body.
 */
export class SupabaseToolError extends Error {
  /** What failed. */
  readonly code: SupabaseToolErrorCode;
  /** The HTTP status Supabase answered with, when it answered. */
  readonly status: number | undefined;
  /** Supabase's short error code, such as `PGRST301` or `23505`, when it sent one. */
  readonly category: string | undefined;

  constructor(message: string, code: SupabaseToolErrorCode, status?: number, category?: string) {
    super(message);
    this.name = "SupabaseToolError";
    this.code = code;
    this.status = status;
    this.category = category;
  }
}

const SUPABASE_AUTH: ToolAuthRequirement = {
  type: "http",
  scheme: "bearer",
  name: "supabase",
  description: "A Supabase user JWT, anon key or service-role key."
};

const OPERATORS = ["eq", "neq", "gt", "gte", "lt", "lte", "like", "ilike", "in", "is"] as const;
const IS_VALUES = ["null", "true", "false", "unknown"] as const;
// Query parameters PostgREST reads itself: a column of these names would be taken for the parameter.
const RESERVED_COLUMNS = ["select", "order", "limit", "offset", "on_conflict", "columns", "and", "or", "not"] as const;
const UPLOAD_TYPES = ["text/plain", "application/json", "text/csv", "text/markdown"] as const;

interface Request {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  readonly path: string;
  readonly query?: ReadonlyArray<readonly [string, string]>;
  readonly body?: string;
  readonly contentType?: string;
  readonly headers?: Record<string, string>;
  /** A download: the body is read as text only when it is text and small. */
  readonly download?: boolean;
}

interface Answer {
  readonly json: unknown;
  readonly text: string | undefined;
  readonly contentType: string | undefined;
  readonly length: number | undefined;
}

interface Settings {
  readonly token: string | undefined;
  readonly getToken: (() => string | Promise<string>) | undefined;
  readonly fetch: SupabaseFetch | undefined;
  readonly origin: string;
  readonly timeoutMs: number;
  readonly maxResults: number;
  readonly maxPages: number;
  readonly readOnly: boolean;
  readonly allowDelete: boolean;
}

interface Page {
  readonly rows: JsonObject[];
  readonly truncated: boolean;
  readonly nextOffset: number | undefined;
}

/**
 * Create the Supabase tools: three read tools (and `supabase_rpc_read` when `readOnlyRpc` lists functions) and,
 * unless `readOnly` is set, four write tools that need approval, plus `supabase_delete` unless `allowDelete` is
 * `false`. Throws a `TypeError` when `projectUrl` is missing or not a Supabase origin, when neither or both of
 * `token` and `getToken` are given, when `readOnly` or `allowDelete` is not `true` or `false`, or an option is out of
 * range. Options are read as own properties only.
 */
export function createSupabaseTools(options: SupabaseToolsOptions): ToolDefinition[] {
  const settings = readSettings(options);
  const readOnlyRpc = readRpcList(options);
  const call = (name: string, request: Request, context: ToolExecutionContext) => supabaseRequest(settings, name, request, context);
  const page = async (tool: string, context: ToolExecutionContext, target: number, start: number, load: (offset: number, size: number) => Promise<unknown>, project: (value: unknown) => JsonObject): Promise<Page> => {
    const rows: JsonObject[] = [];
    let truncated = false;
    for (let index = 0; index < settings.maxPages; index += 1) {
      const room = target - rows.length;
      const size = Math.min(room + 1, PAGE_SIZE);
      const answer = await load(start + rows.length, size);
      if (!Array.isArray(answer)) throw new SupabaseToolError(`Supabase ${tool} failed: the response is not a list.`, "invalid_response");
      rows.push(...answer.slice(0, room).map(project));
      if (answer.length < size) break;
      if (rows.length >= target || index === settings.maxPages - 1) {
        truncated = true;
        break;
      }
    }
    const fitted = fitWhole(rows);
    const more = truncated || fitted.length < rows.length;
    return { rows: fitted, truncated: more, nextOffset: more ? start + fitted.length : undefined };
  };
  const tools: ToolDefinition[] = [
    {
      name: "supabase_select",
      description: `Read rows from a Supabase table or view through PostgREST: named columns, filters (${OPERATORS.join(", ")} on named columns, at most ${MAX_FILTERS}, all must match) and an order. Returns at most ${settings.maxResults} rows; when truncated is true, pass nextOffset as offset for the next page.`,
      inputSchema: objectSchema({
        table: { type: "string", description: NAME_DESCRIPTION },
        columns: { type: "array", maxItems: MAX_COLUMNS, items: { type: "string" }, description: "Column names to return. Omitted: all columns." },
        filters: FILTERS_SCHEMA,
        order: {
          type: "array",
          maxItems: MAX_ORDER,
          items: objectSchema({ column: { type: "string" }, direction: { type: "string", enum: ["asc", "desc"] } }, ["column"])
        },
        limit: { type: "integer", minimum: 1, description: `Rows to return; more than ${settings.maxResults} is lowered to ${settings.maxResults}.` },
        offset: { type: "integer", minimum: 0, description: "The nextOffset of the previous result." }
      }, ["table"]),
      annotations: readAnnotations("Read Supabase rows"),
      async execute(input, context) {
        const tool = "supabase_select";
        const table = nameField(input, "table", tool);
        const columns = nameList(input, "columns", tool);
        const filters = filterList(input, tool, false);
        const order = orderList(input, tool);
        const target = limitField(input, settings, tool);
        const start = offsetField(input, tool);
        const result = await page(tool, context, target, start, async (offset, size) => (await call(tool, {
          method: "GET",
          path: `/rest/v1/${table}`,
          query: [["select", columns.length === 0 ? "*" : columns.join(",")], ...filters, ...(order === undefined ? [] : [["order", order] as const]), ["limit", String(size)], ...(offset > 0 ? [["offset", String(offset)] as const] : [])]
        }, context)).json, projectRow);
        return { rows: result.rows, truncated: result.truncated, ...(result.nextOffset === undefined ? {} : { nextOffset: result.nextOffset }) };
      }
    },
    {
      name: "supabase_storage_list",
      description: `List the files and folders directly under a Storage bucket's folder. Returns at most ${settings.maxResults} entries; when truncated is true, pass nextOffset as offset for the next page.`,
      inputSchema: objectSchema({
        bucket: { type: "string", description: BUCKET_DESCRIPTION },
        prefix: { type: "string", description: "The folder to list, such as reports/2024. Omitted: the bucket's root." },
        offset: { type: "integer", minimum: 0, description: "The nextOffset of the previous result." }
      }, ["bucket"]),
      annotations: readAnnotations("List Supabase Storage files"),
      async execute(input, context) {
        const tool = "supabase_storage_list";
        const bucket = bucketField(input, tool);
        const prefix = pathSegments(input, "prefix", tool, true).join("/");
        const start = offsetField(input, tool);
        const result = await page(tool, context, settings.maxResults, start, async (offset, size) => (await call(tool, {
          method: "POST",
          path: `/storage/v1/object/list/${bucket}`,
          body: JSON.stringify({ prefix, limit: size, offset, sortBy: { column: "name", order: "asc" } })
        }, context)).json, projectFile);
        return { files: result.rows, truncated: result.truncated, ...(result.nextOffset === undefined ? {} : { nextOffset: result.nextOffset }) };
      }
    },
    {
      name: "supabase_storage_download",
      description: "Download one Storage file as text, at most 64 KiB; a longer text file is cut and truncated is true. A binary file returns only its type and size.",
      inputSchema: objectSchema({ bucket: { type: "string", description: BUCKET_DESCRIPTION }, path: { type: "string", description: PATH_DESCRIPTION } }, ["bucket", "path"]),
      annotations: readAnnotations("Download Supabase Storage file"),
      async execute(input, context) {
        const tool = "supabase_storage_download";
        const bucket = bucketField(input, tool);
        const segments = pathSegments(input, "path", tool, false);
        const answer = await call(tool, { method: "GET", path: `/storage/v1/object/authenticated/${bucket}/${segments.map(encodeURIComponent).join("/")}`, download: true }, context);
        const type = answer.contentType;
        const base = { bucket, path: segments.join("/"), ...(type === undefined ? {} : { contentType: type }), ...(answer.length === undefined ? {} : { size: answer.length }) };
        if (answer.text === undefined) return { ...base, binary: type === undefined || !isTextType(type), truncated: type !== undefined && isTextType(type) };
        const cut = cutText(answer.text, MAX_RESULT_BYTES);
        return { ...base, content: cut, truncated: cut.length < answer.text.length };
      }
    }
  ];
  if (readOnlyRpc.length > 0) {
    tools.push({
      name: "supabase_rpc_read",
      description: `Call one of these database functions, which change nothing: ${readOnlyRpc.join(", ")}. Arguments are a JSON object of named parameters.`,
      inputSchema: objectSchema({ fn: { type: "string", enum: [...readOnlyRpc] }, args: ARGS_SCHEMA }, ["fn"]),
      annotations: readAnnotations("Call read-only Supabase function"),
      async execute(input, context) {
        const tool = "supabase_rpc_read";
        const fn = nameField(input, "fn", tool);
        if (!readOnlyRpc.includes(fn)) throw invalid(tool, "fn must be one of the functions listed as read-only");
        return rpcResult(await call(tool, { method: "POST", path: `/rest/v1/rpc/${fn}`, body: JSON.stringify(argsField(input, tool)) }, context), settings.maxResults);
      }
    });
  }
  if (settings.readOnly) return tools;
  tools.push(
    {
      name: "supabase_insert",
      description: `Insert 1 to ${MAX_ROWS_PER_INSERT} rows into a Supabase table and return them. Needs approval.`,
      inputSchema: objectSchema({
        table: { type: "string", description: NAME_DESCRIPTION },
        rows: { type: "array", minItems: 1, maxItems: MAX_ROWS_PER_INSERT, items: { type: "object", description: "Column names and their JSON values." } }
      }, ["table", "rows"]),
      annotations: writeAnnotations("Insert Supabase rows", "high"),
      async execute(input, context) {
        const tool = "supabase_insert";
        const table = nameField(input, "table", tool);
        const list = own(input, "rows");
        if (!Array.isArray(list) || list.length === 0 || list.length > MAX_ROWS_PER_INSERT) throw invalid(tool, `rows must hold 1 to ${MAX_ROWS_PER_INSERT} objects`);
        const rows = list.map((entry: unknown) => columnValues(entry, tool, "each row"));
        const answer = await call(tool, { method: "POST", path: `/rest/v1/${table}`, body: JSON.stringify(rows), headers: { Prefer: "return=representation" } }, context);
        return changed(answer.json, tool, settings.maxResults);
      }
    },
    {
      name: "supabase_update",
      description: "Update the rows of a Supabase table that match every filter, setting the named columns, and return them. A request without a filter is refused. Needs approval.",
      inputSchema: objectSchema({ table: { type: "string", description: NAME_DESCRIPTION }, filters: FILTERS_SCHEMA, values: { type: "object", description: "Column names and their new JSON values." } }, ["table", "filters", "values"]),
      annotations: writeAnnotations("Update Supabase rows", "high"),
      async execute(input, context) {
        const tool = "supabase_update";
        const table = nameField(input, "table", tool);
        const filters = filterList(input, tool, true);
        const values = columnValues(own(input, "values"), tool, "values");
        const answer = await call(tool, { method: "PATCH", path: `/rest/v1/${table}`, query: filters, body: JSON.stringify(values), headers: { Prefer: "return=representation" } }, context);
        return changed(answer.json, tool, settings.maxResults);
      }
    },
    {
      name: "supabase_rpc",
      description: "Call a database function (a PostgREST rpc) with named arguments. It may change data, so it needs approval; functions listed in the readOnlyRpc option are called with supabase_rpc_read instead.",
      inputSchema: objectSchema({ fn: { type: "string", description: NAME_DESCRIPTION }, args: ARGS_SCHEMA }, ["fn"]),
      annotations: writeAnnotations("Call Supabase function", "high"),
      async execute(input, context) {
        const tool = "supabase_rpc";
        const fn = nameField(input, "fn", tool);
        return rpcResult(await call(tool, { method: "POST", path: `/rest/v1/rpc/${fn}`, body: JSON.stringify(argsField(input, tool)) }, context), settings.maxResults);
      }
    },
    {
      name: "supabase_storage_upload",
      description: `Upload a text, JSON, CSV or Markdown file of at most ${MAX_UPLOAD_CHARS} characters to Storage. With upsert true an existing file is replaced. Needs approval.`,
      inputSchema: objectSchema({
        bucket: { type: "string", description: BUCKET_DESCRIPTION },
        path: { type: "string", description: PATH_DESCRIPTION },
        content: { type: "string", description: "The file's text." },
        contentType: { type: "string", enum: [...UPLOAD_TYPES], description: "Default text/plain." },
        upsert: { type: "boolean", description: "Replace an existing file. Default false: an existing file is an error." }
      }, ["bucket", "path", "content"]),
      annotations: writeAnnotations("Upload Supabase Storage file", "high"),
      async execute(input, context) {
        const tool = "supabase_storage_upload";
        const bucket = bucketField(input, tool);
        const segments = pathSegments(input, "path", tool, false);
        const content = own(input, "content");
        if (typeof content !== "string" || content.length > MAX_UPLOAD_CHARS) throw invalid(tool, `content must be a string of at most ${MAX_UPLOAD_CHARS} characters`);
        const contentType = own(input, "contentType") === undefined ? "text/plain" : enumField(input, "contentType", UPLOAD_TYPES, tool);
        const upsert = own(input, "upsert");
        if (upsert !== undefined && typeof upsert !== "boolean") throw invalid(tool, "upsert must be true or false");
        const answer = await call(tool, {
          method: "POST",
          path: `/storage/v1/object/${bucket}/${segments.map(encodeURIComponent).join("/")}`,
          body: content,
          contentType,
          headers: { "x-upsert": upsert === true ? "true" : "false" }
        }, context);
        const key = field(answer.json, "Key");
        return { bucket, path: segments.join("/"), ...(typeof key === "string" && key.length <= 1100 ? { key } : {}) };
      }
    }
  );
  if (settings.allowDelete) {
    tools.push({
      name: "supabase_delete",
      description: "Delete the rows of a Supabase table that match every filter and return them. A request without a filter is refused. A deleted row cannot be restored through this API. Needs approval on every call.",
      inputSchema: objectSchema({ table: { type: "string", description: NAME_DESCRIPTION }, filters: FILTERS_SCHEMA }, ["table", "filters"]),
      annotations: { ...writeAnnotations("Delete Supabase rows", "critical"), approval: { mode: "always", reason: "Deleting rows cannot be undone through this API." } },
      async execute(input, context) {
        const tool = "supabase_delete";
        const table = nameField(input, "table", tool);
        const filters = filterList(input, tool, true);
        const answer = await call(tool, { method: "DELETE", path: `/rest/v1/${table}`, query: filters, headers: { Prefer: "return=representation" } }, context);
        return changed(answer.json, tool, settings.maxResults);
      }
    });
  }
  return tools;
}

// ---------------------------------------------------------------------------------------------------------
// Options

/** A field the caller's object holds itself; inherited fields, even from an `Object.create` base, read as absent. */
function own(value: object, key: string): unknown {
  return Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Character checks are loops over a length-checked string, so no pattern runs over unbounded input.
function isPrintable(value: string, max: number): boolean {
  if (value.length === 0 || value.length > max) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

const isLetter = (code: number): boolean => (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
const isDigit = (code: number): boolean => code >= 0x30 && code <= 0x39;

/** A table, column or function name: a letter or underscore, then letters, digits and underscores, at most 63. */
function isName(value: string): boolean {
  if (value.length === 0 || value.length > 63) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (i === 0 ? !(isLetter(code) || code === 0x5f) : !(isLetter(code) || isDigit(code) || code === 0x5f)) return false;
  }
  return true;
}

/** A bucket name: letters and digits, with hyphens and underscores after the first character, at most 100. */
function isBucket(value: string): boolean {
  if (value.length === 0 || value.length > 100) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (i === 0 ? !(isLetter(code) || isDigit(code)) : !(isLetter(code) || isDigit(code) || code === 0x5f || code === 0x2d)) return false;
  }
  return true;
}

/** One path segment of a Storage object: letters, digits and a few punctuation marks, never `.` or `..`. */
function isSegment(value: string): boolean {
  if (value.length === 0 || value.length > 200 || value === "." || value === "..") return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const punctuation = " _-.()=+@,!~".includes(String.fromCharCode(code));
    if (!(isLetter(code) || isDigit(code) || punctuation)) return false;
  }
  return true;
}

function isCategory(value: string): boolean {
  if (value.length === 0 || value.length > 64) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (!(isLetter(code) || isDigit(code) || code === 0x5f)) return false;
  }
  return true;
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/** `<ref>.supabase.co`, where the ref is one label of lowercase letters and digits. */
function isSupabaseHost(hostname: string): boolean {
  const suffix = ".supabase.co";
  if (!hostname.endsWith(suffix)) return false;
  const ref = hostname.slice(0, hostname.length - suffix.length);
  if (ref.length === 0 || ref.length > 40) return false;
  for (let i = 0; i < ref.length; i += 1) {
    const code = ref.charCodeAt(i);
    if (!((code >= 0x61 && code <= 0x7a) || isDigit(code))) return false;
  }
  return true;
}

function readOrigin(value: unknown, option: string, projectOnly: boolean): string {
  if (typeof value !== "string" || value.length > 200) throw new TypeError(`createSupabaseTools: ${option} must be an origin.`);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new TypeError(`createSupabaseTools: ${option} must be an origin.`);
  }
  const secure = parsed.protocol === "https:" && (!projectOnly || isSupabaseHost(parsed.hostname) || isLoopback(parsed.hostname));
  const allowed = secure || (parsed.protocol === "http:" && isLoopback(parsed.hostname));
  if (!allowed || parsed.username !== "" || parsed.password !== "" || parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
    throw new TypeError(`createSupabaseTools: ${option} must be ${projectOnly ? "https://<ref>.supabase.co" : "an https origin"} (http only on a loopback host) with no path, query or credentials.`);
  }
  return parsed.origin;
}

function readSettings(options: SupabaseToolsOptions): Settings {
  if (typeof options !== "object" || options === null) throw new TypeError("createSupabaseTools: options are required.");
  const token = own(options, "token");
  const getToken = own(options, "getToken");
  if (token !== undefined && (typeof token !== "string" || !isPrintable(token, MAX_TOKEN_CHARS))) {
    throw new TypeError("createSupabaseTools: token must be a non-empty string of printable ASCII without spaces.");
  }
  if (getToken !== undefined && typeof getToken !== "function") throw new TypeError("createSupabaseTools: getToken must be a function.");
  if ((token === undefined) === (getToken === undefined)) throw new TypeError("createSupabaseTools: pass exactly one of token and getToken.");
  const fetchOption = own(options, "fetch");
  if (fetchOption !== undefined && typeof fetchOption !== "function") throw new TypeError("createSupabaseTools: fetch must be a function.");
  const baseUrl = own(options, "baseUrl");
  const projectUrl = own(options, "projectUrl");
  if (baseUrl === undefined && projectUrl === undefined) throw new TypeError("createSupabaseTools: projectUrl is required, such as https://<ref>.supabase.co.");
  const origin = baseUrl !== undefined ? readOrigin(baseUrl, "baseUrl", false) : readOrigin(projectUrl, "projectUrl", true);
  const timeoutMs = own(options, "timeoutMs") ?? SUPABASE_DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError("createSupabaseTools: timeoutMs must be a positive number.");
  const maxResults = own(options, "maxResults") ?? DEFAULT_MAX_RESULTS;
  if (typeof maxResults !== "number" || !Number.isInteger(maxResults) || maxResults < 1 || maxResults > SUPABASE_MAX_RESULTS) {
    throw new TypeError(`createSupabaseTools: maxResults must be an integer from 1 to ${SUPABASE_MAX_RESULTS}.`);
  }
  const maxPages = own(options, "maxPages") ?? DEFAULT_MAX_PAGES;
  if (typeof maxPages !== "number" || !Number.isInteger(maxPages) || maxPages < 1 || maxPages > MAX_PAGES) {
    throw new TypeError(`createSupabaseTools: maxPages must be an integer from 1 to ${MAX_PAGES}.`);
  }
  // undefined takes the default; null, strings and numbers are refused, so "false" cannot read as on or off.
  const readOnlyOption = own(options, "readOnly");
  const readOnly = readOnlyOption === undefined ? false : readOnlyOption;
  if (typeof readOnly !== "boolean") throw new TypeError("createSupabaseTools: readOnly must be true or false.");
  const allowDeleteOption = own(options, "allowDelete");
  const allowDelete = allowDeleteOption === undefined ? true : allowDeleteOption;
  if (typeof allowDelete !== "boolean") throw new TypeError("createSupabaseTools: allowDelete must be true or false.");
  return {
    token: token as string | undefined,
    getToken: getToken as (() => string | Promise<string>) | undefined,
    fetch: fetchOption as SupabaseFetch | undefined,
    origin,
    timeoutMs,
    maxResults,
    maxPages,
    readOnly,
    allowDelete
  };
}

function readRpcList(options: SupabaseToolsOptions): string[] {
  const value = own(options, "readOnlyRpc");
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_READ_ONLY_RPC) throw new TypeError(`createSupabaseTools: readOnlyRpc must be a list of at most ${MAX_READ_ONLY_RPC} function names.`);
  return value.map((name: unknown) => {
    if (typeof name !== "string" || !isName(name)) throw new TypeError("createSupabaseTools: readOnlyRpc must hold function names (a letter or underscore, then letters, digits and underscores, at most 63).");
    return name;
  });
}

// ---------------------------------------------------------------------------------------------------------
// Schemas and annotations

const NAME_DESCRIPTION = "A name: a letter or underscore, then letters, digits and underscores, at most 63 characters.";
const BUCKET_DESCRIPTION = "The bucket name: letters, digits, hyphens and underscores, at most 100 characters.";
const PATH_DESCRIPTION = "The file's path in the bucket, such as reports/2024/jan.csv: segments of letters, digits and _-.()=+@,!~ and spaces, joined by /.";

function objectSchema(properties: JsonObject, required: string[]): JsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

const FILTERS_SCHEMA: JsonObject = {
  type: "array",
  maxItems: MAX_FILTERS,
  description: "Every filter must match. Use * as the wildcard of like and ilike.",
  items: objectSchema({
    column: { type: "string" },
    operator: { type: "string", enum: [...OPERATORS] },
    value: { type: ["string", "number", "boolean", "null", "array"], description: "in takes a list; is takes null, true, false or unknown." }
  }, ["column", "operator", "value"])
};

const ARGS_SCHEMA: JsonObject = { type: "object", description: "The function's named arguments as a JSON object." };

function readAnnotations(title: string): ToolAnnotations {
  return { title, readOnly: true, idempotent: true, openWorld: true, risk: "low", dataClasses: ["database"], auth: [SUPABASE_AUTH] };
}

function writeAnnotations(title: string, risk: ToolRiskLevel): ToolAnnotations {
  return { title, destructive: true, openWorld: true, risk, dataClasses: ["database"], auth: [SUPABASE_AUTH] };
}

// ---------------------------------------------------------------------------------------------------------
// Input validation (own properties only, before any request)

function invalid(tool: string, problem: string): SupabaseToolError {
  return new SupabaseToolError(`Supabase ${tool} failed: ${problem}.`, "invalid_input");
}

function enumField<T extends string>(input: JsonObject, key: string, allowed: readonly T[], tool: string): T {
  const value = own(input, key);
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) throw invalid(tool, `${key} must be one of ${allowed.join(", ")}`);
  return value as T;
}

function nameField(input: JsonObject, key: string, tool: string): string {
  const value = own(input, key);
  if (typeof value !== "string" || !isName(value)) throw invalid(tool, `${key} must be a name of a letter or underscore, then letters, digits and underscores, at most 63 characters`);
  return value;
}

function bucketField(input: JsonObject, tool: string): string {
  const value = own(input, "bucket");
  if (typeof value !== "string" || !isBucket(value)) throw invalid(tool, "bucket must be 1 to 100 letters, digits, hyphens and underscores");
  return value;
}

/** The segments of a Storage path. A prefix may be empty and may end in one `/`; a file path may not. */
function pathSegments(input: JsonObject, key: string, tool: string, prefix: boolean): string[] {
  const value = own(input, key);
  if (value === undefined && prefix) return [];
  if (typeof value !== "string" || value.length > 1024) throw invalid(tool, `${key} must be a path of at most 1024 characters`);
  const text = prefix && value.endsWith("/") ? value.slice(0, -1) : value;
  if (prefix && text === "") return [];
  const segments = text.split("/");
  if (segments.length > 20 || !segments.every(isSegment)) throw invalid(tool, `${key} must be segments of letters, digits and _-.()=+@,!~ and spaces, joined by /`);
  return segments;
}

function limitField(input: JsonObject, settings: Settings, tool: string): number {
  const value = own(input, "limit");
  if (value === undefined) return settings.maxResults;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw invalid(tool, "limit must be a positive integer");
  return Math.min(value, settings.maxResults);
}

function offsetField(input: JsonObject, tool: string): number {
  const value = own(input, "offset");
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw invalid(tool, "offset must be the nextOffset of a previous result");
  return value;
}

function nameList(input: JsonObject, key: string, tool: string): string[] {
  const value = own(input, key);
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_COLUMNS) throw invalid(tool, `${key} must be a list of at most ${MAX_COLUMNS} column names`);
  return value.map((name: unknown) => {
    if (typeof name !== "string" || !isName(name)) throw invalid(tool, `${key} must hold column names (a letter or underscore, then letters, digits and underscores, at most 63 characters)`);
    return name;
  });
}

function columnName(value: unknown, tool: string): string {
  if (typeof value !== "string" || !isName(value) || (RESERVED_COLUMNS as readonly string[]).includes(value)) {
    throw invalid(tool, "a filter's column must be a column name other than select, order, limit, offset, on_conflict, columns, and, or and not");
  }
  return value;
}

function quoted(value: string): string {
  let out = "\"";
  for (let i = 0; i < value.length; i += 1) {
    const char = value.charAt(i);
    out += char === "\"" || char === "\\" ? `\\${char}` : char;
  }
  return `${out}"`;
}

function scalarText(value: unknown): string | undefined {
  if (typeof value === "string") return value.length <= 500 ? value : undefined;
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : undefined;
  if (typeof value === "boolean") return String(value);
  return undefined;
}

/** Filters as `column=operator.value` query pairs. A value is encoded as a value, so it never adds a parameter. */
function filterList(input: JsonObject, tool: string, required: boolean): Array<readonly [string, string]> {
  const value = own(input, "filters");
  if (value === undefined && !required) return [];
  if (!Array.isArray(value) || value.length > MAX_FILTERS || (required && value.length === 0)) {
    throw invalid(tool, required ? `filters must hold 1 to ${MAX_FILTERS} filters; a request without a filter is refused` : `filters must be a list of at most ${MAX_FILTERS}`);
  }
  return value.map((entry: unknown) => {
    if (!isRecord(entry)) throw invalid(tool, "each filter must be an object");
    const filter = entry as JsonObject;
    const column = columnName(own(filter, "column"), tool);
    const operator = enumField(filter, "operator", OPERATORS, tool);
    const raw = own(filter, "value");
    let text: string | undefined;
    if (operator === "in") {
      if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_IN_VALUES) throw invalid(tool, `an in filter's value must be a list of 1 to ${MAX_IN_VALUES} strings or numbers`);
      const items = raw.map((item: unknown) => (typeof item === "string" || typeof item === "number" ? scalarText(item) : undefined));
      if (items.some((item) => item === undefined)) throw invalid(tool, "an in filter's value must hold strings (at most 500 characters) and numbers");
      text = `(${items.map((item) => quoted(item as string)).join(",")})`;
    } else if (operator === "is") {
      text = raw === null ? "null" : scalarText(raw);
      if (text === undefined || !(IS_VALUES as readonly string[]).includes(text)) throw invalid(tool, "an is filter's value must be null, true, false or unknown");
    } else {
      text = scalarText(raw);
      if (text === undefined) throw invalid(tool, "a filter's value must be a string of at most 500 characters, a number or a boolean");
    }
    return [column, `${operator}.${text}`] as const;
  });
}

function orderList(input: JsonObject, tool: string): string | undefined {
  const value = own(input, "order");
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ORDER) throw invalid(tool, `order must be a list of 1 to ${MAX_ORDER} entries`);
  return value.map((entry: unknown) => {
    if (!isRecord(entry)) throw invalid(tool, "each order entry must be an object");
    const item = entry as JsonObject;
    const column = own(item, "column");
    if (typeof column !== "string" || !isName(column)) throw invalid(tool, "an order entry's column must be a column name");
    const direction = own(item, "direction") === undefined ? "asc" : enumField(item, "direction", ["asc", "desc"] as const, tool);
    return `${column}.${direction}`;
  }).join(",");
}

/** A plain JSON value of own properties only, bounded in depth, length and size. */
function plainJson(value: unknown, tool: string, what: string, depth: number): JsonValue {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.length <= MAX_STRING_CHARS) return value;
  if (depth < MAX_JSON_DEPTH) {
    if (Array.isArray(value) && value.length <= 1000) return value.map((item: unknown) => plainJson(item, tool, what, depth + 1));
    if (isRecord(value)) {
      const proto = Object.getPrototypeOf(value) as unknown;
      const keys = Object.keys(value);
      if ((proto === Object.prototype || proto === null) && keys.length <= MAX_ROW_COLUMNS) {
        return Object.fromEntries(keys.map((key) => [key, plainJson(value[key], tool, what, depth + 1)])) as JsonObject;
      }
    }
  }
  throw invalid(tool, `${what} must be plain JSON: strings of at most ${MAX_STRING_CHARS} characters, finite numbers, booleans, null, and lists and objects of own properties, nested at most ${MAX_JSON_DEPTH} deep`);
}

/** An object of column names to JSON values. */
function columnValues(value: unknown, tool: string, what: string): JsonObject {
  if (!isRecord(value)) throw invalid(tool, `${what} must be an object`);
  const keys = Object.keys(value);
  if (keys.length === 0 || keys.length > MAX_ROW_COLUMNS) throw invalid(tool, `${what} must hold 1 to ${MAX_ROW_COLUMNS} columns`);
  if (!keys.every(isName)) throw invalid(tool, `${what} must use column names (a letter or underscore, then letters, digits and underscores, at most 63 characters)`);
  const out = plainJson(value, tool, what, 0) as JsonObject;
  if (new TextEncoder().encode(JSON.stringify(out)).length > MAX_REQUEST_BYTES) throw invalid(tool, `${what} are too large`);
  return out;
}

function argsField(input: JsonObject, tool: string): JsonObject {
  const value = own(input, "args");
  if (value === undefined) return {};
  if (!isRecord(value)) throw invalid(tool, "args must be an object of named arguments");
  const out = plainJson(value, tool, "args", 0) as JsonObject;
  if (new TextEncoder().encode(JSON.stringify(out)).length > MAX_REQUEST_BYTES) throw invalid(tool, "args are too large");
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// HTTP

async function resolveToken(settings: Settings, tool: string, settle: <T>(work: Promise<T>) => Promise<T>): Promise<string> {
  let token: unknown = settings.token;
  const getToken = settings.getToken;
  if (getToken !== undefined) {
    try {
      token = await settle(Promise.resolve().then(() => getToken()));
    } catch (error) {
      if (error instanceof SupabaseToolError) throw error;
      throw new SupabaseToolError(`Supabase ${tool} failed: the token could not be read.`, "credential_unavailable");
    }
  }
  if (typeof token !== "string" || !isPrintable(token, MAX_TOKEN_CHARS)) {
    throw new SupabaseToolError(`Supabase ${tool} failed: the token could not be read.`, "credential_unavailable");
  }
  return token;
}

function statusCode(status: number): SupabaseToolErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 429) return "rate_limited";
  return "http_error";
}

/** Milliseconds to wait before the one retry of a 429: the `Retry-After` seconds, capped. */
function retryDelay(header: string | null): number {
  if (header === null || header.length === 0 || header.length > 10) return DEFAULT_RETRY_AFTER_MS;
  const seconds = Number(header);
  if (!Number.isFinite(seconds) || seconds < 0) return DEFAULT_RETRY_AFTER_MS;
  return Math.min(Math.ceil(seconds * 1000), MAX_RETRY_AFTER_MS);
}

function isTextType(contentType: string): boolean {
  return contentType.startsWith("text/") || contentType === "application/json" || contentType === "application/xml" || contentType.endsWith("+json") || contentType.endsWith("+xml");
}

/** A header's media type without parameters, lowercased: `Text/Plain; charset=utf-8` is `text/plain`. */
function mediaType(header: string | null): string | undefined {
  if (header === null || header.length === 0 || header.length > 200) return undefined;
  const end = header.indexOf(";");
  return (end === -1 ? header : header.slice(0, end)).trim().toLowerCase();
}

async function supabaseRequest(settings: Settings, tool: string, request: Request, context: ToolExecutionContext): Promise<Answer> {
  const outer = ownField(context ?? {}, "signal") as AbortSignal | undefined;
  const cancelled = (): boolean => outer?.aborted === true;
  const fail = (problem: string, code: SupabaseToolErrorCode, status?: number, category?: string): SupabaseToolError =>
    new SupabaseToolError(`Supabase ${tool} failed: ${problem}`, code, status, category);
  if (cancelled()) throw fail("the call was cancelled.", "aborted");
  // One deadline covers the token lookup, the requests and reading the answers, and so does the run's signal,
  // even when the injected fetch ignores `signal`.
  const timeout = AbortSignal.timeout(settings.timeoutMs);
  const signal = outer === undefined ? timeout : AbortSignal.any([outer, timeout]);
  const stopped = (): SupabaseToolError => cancelled() ? fail("the call was cancelled.", "aborted") : fail(`no answer within ${settings.timeoutMs} ms.`, "timeout");
  const settle = <T>(work: Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(stopped());
      return;
    }
    const onAbort = (): void => reject(stopped());
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", onAbort); reject(error); }
    );
  });
  const pause = (ms: number): Promise<void> => settle(new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const token = await resolveToken(settings, tool, settle);
  const params = new URLSearchParams();
  for (const [key, value] of request.query ?? []) params.append(key, value);
  const query = params.toString();
  const url = `${settings.origin}${request.path}${query === "" ? "" : `?${query}`}`;
  if (request.body !== undefined && new TextEncoder().encode(request.body).length > MAX_REQUEST_BYTES) throw fail("the request is too large.", "invalid_input");
  const headers: Record<string, string> = {
    apikey: token,
    Authorization: `Bearer ${token}`,
    Accept: request.download === true ? "*/*" : "application/json",
    ...(request.body === undefined ? {} : { "Content-Type": request.contentType ?? "application/json" }),
    ...request.headers
  };
  const fetchImpl = sameHostFetch(settings.fetch ?? (globalThis.fetch as unknown as SupabaseFetch | undefined), { download: { allowed: staysPublic } });
  if (typeof fetchImpl !== "function") throw fail("no fetch is available.", "http_error");
  for (let attempt = 0; ; attempt += 1) {
    let status: number;
    let ok: boolean;
    let retryAfter: string | null = null;
    let contentType: string | undefined;
    let length: number | undefined;
    let text: string | undefined;
    try {
      const response = await settle(Promise.resolve().then(() => fetchImpl(url, {
        method: request.method,
        headers,
        ...(request.body === undefined ? {} : { body: request.body }),
        signal
      })));
      status = response.status;
      ok = response.ok;
      if (status === 429) retryAfter = response.headers.get("Retry-After");
      contentType = mediaType(response.headers.get("Content-Type"));
      const declared = response.headers.get("Content-Length");
      const parsedLength = declared === null || declared.length > 15 ? Number.NaN : Number(declared);
      length = Number.isSafeInteger(parsedLength) && parsedLength >= 0 ? parsedLength : undefined;
      // A successful download is read only when it is text and small; anything else is described by its headers.
      // The body stream is read up to MAX_DOWNLOAD_READ_BYTES whatever Content-Length says; without a stream, a
      // body of unknown length is not read.
      const download = ok && request.download === true;
      const stream = download ? response.body ?? undefined : undefined;
      const skip = download && (contentType === undefined || !isTextType(contentType) || (length !== undefined && length > MAX_DOWNLOAD_READ_BYTES) || (stream === undefined && length === undefined));
      if (skip) text = undefined;
      else if (stream !== undefined) text = await settle(readCapped(stream, MAX_DOWNLOAD_READ_BYTES));
      else text = await settle(Promise.resolve().then(() => response.text()));
    } catch (error) {
      if (error instanceof SupabaseToolError) throw error;
      if (signal.aborted) throw stopped();
      throw withRedirectReason(fail("the request did not complete.", "http_error"), error);
    }
    if (status === 429 && request.method === "GET" && attempt === 0) {
      await pause(retryDelay(retryAfter));
      continue;
    }
    let parsed: unknown;
    if (text !== undefined && !(ok && request.download === true)) {
      try {
        parsed = text === "" ? undefined : JSON.parse(text);
      } catch {
        parsed = undefined;
        if (ok) throw fail("the response is not JSON.", "invalid_response");
      }
    }
    if (!ok) {
      const raw = field(parsed, "code") ?? field(parsed, "error");
      const category = typeof raw === "string" && isCategory(raw) ? raw : undefined;
      throw fail(`HTTP ${status}${category === undefined ? "" : ` (${category})`}.`, statusCode(status), status, category);
    }
    return { json: parsed, text, contentType, length };
  }
}

/** The stream's text, or `undefined` once it holds more than `max` bytes; the rest is not read. */
async function readCapped(stream: ReadableStream<Uint8Array>, max: number): Promise<string | undefined> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    total += next.value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(next.value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

// ---------------------------------------------------------------------------------------------------------
// Projections: bounded, whole items only.

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
  return ownField(value, key);
}

function cutText(text: string, maxBytes: number): string {
  if (text.length <= maxBytes / 4 || new TextEncoder().encode(text).length <= maxBytes) return text;
  let end = Math.min(text.length, maxBytes);
  while (end > 0 && new TextEncoder().encode(text.slice(0, end)).length > maxBytes) end = Math.floor(end * 0.9);
  const last = text.charCodeAt(end - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end);
}

function fitWhole<T extends JsonValue>(items: T[]): T[] {
  const kept: T[] = [];
  let bytes = 2;
  for (const item of items) {
    bytes += new TextEncoder().encode(JSON.stringify(item)).length + 1;
    if (bytes > MAX_RESULT_BYTES) break;
    kept.push(item);
  }
  return kept;
}

/** One cell: short strings and scalars as they are, a nested value as itself when short and as cut JSON text when not. */
function cell(value: unknown): JsonValue {
  if (typeof value === "string") return value.length > MAX_CELL_CHARS ? value.slice(0, MAX_CELL_CHARS) : value;
  if (typeof value === "boolean" || value === null) return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "object") {
    const text = JSON.stringify(value);
    return text.length <= MAX_CELL_CHARS ? (JSON.parse(text) as JsonValue) : text.slice(0, MAX_CELL_CHARS);
  }
  return null;
}

function projectRow(value: unknown): JsonObject {
  if (!isRecord(value)) throw new SupabaseToolError("Supabase request failed: a row is not an object.", "invalid_response");
  return Object.fromEntries(Object.keys(value).slice(0, MAX_ROW_COLUMNS).map((key) => [key, cell(value[key])])) as JsonObject;
}

function projectFile(value: unknown): JsonObject {
  const name = field(value, "name");
  if (typeof name !== "string") throw new SupabaseToolError("Supabase request failed: an entry has no name.", "invalid_response");
  const id = field(value, "id");
  const updated = field(value, "updated_at");
  const metadata = field(value, "metadata");
  const size = field(metadata, "size");
  const mimetype = field(metadata, "mimetype");
  return {
    name: name.length > 1024 ? name.slice(0, 1024) : name,
    ...(typeof id === "string" && id.length <= 100 ? { id } : {}),
    ...(typeof updated === "string" && updated.length <= 40 ? { updatedAt: updated } : {}),
    ...(typeof size === "number" && Number.isSafeInteger(size) ? { size } : {}),
    ...(typeof mimetype === "string" && mimetype.length <= 100 ? { mimetype } : {})
  };
}

/** The rows a write returned. */
function changed(value: unknown, tool: string, max: number): JsonObject {
  if (!Array.isArray(value)) throw new SupabaseToolError(`Supabase ${tool} failed: the response is not a list.`, "invalid_response");
  const rows = fitWhole(value.slice(0, max).map(projectRow));
  return { rows, count: value.length, truncated: rows.length < value.length };
}

function rpcResult(answer: Answer, max: number): JsonObject {
  const value = answer.json;
  if (Array.isArray(value)) {
    const items = fitWhole(value.slice(0, max).map((item: unknown) => (isRecord(item) ? projectRow(item) : cell(item))));
    return { result: items, truncated: items.length < value.length };
  }
  if (isRecord(value)) return { result: projectRow(value), truncated: false };
  return { result: cell(value), truncated: false };
}
import { sameHostFetch, withRedirectReason } from "../same-host-fetch.js";
import { staysPublic } from "../public-url-guard.js";
