import { awsUriEncode, signAwsRequestV4, type AwsCredentials } from "@omega/memory/backends";
import {
  loadDocx, loadHtml, loadPdf, loadPptx, parseCsvDocuments, parseJsonDocuments, DocumentLoaderError,
  type LoadedDocument, type WebPageResponse
} from "./document-loaders.js";
import { scanXml } from "./ooxml-xml.js";
import { isPathSegment } from "./path-segment.js";

/**
 * Document loaders over object storage: Amazon S3 (and S3-compatible stores such as MinIO and R2), Google Cloud
 * Storage and Azure Blob Storage. Each provider is a small {@link ObjectStorageClient} (list a prefix, get a key)
 * over an injected `fetch`; {@link loadObjectStorageDocuments} lists, filters, downloads under hard limits and parses
 * each object with the loaders of document-loaders.ts. No cloud SDK is used.
 *
 * Own-property reads, the byte-capped stream read and the per-request timeout are copied from document-loaders.ts
 * (`field`, `limitOption`, `boundedFetch`), whose helpers are private. S3 requests are signed with the SigV4 signer
 * of @omega/memory/backends, which encodes the path once, as S3 requires.
 */

/** The object stores this module can read. */
export type ObjectStorageProvider = "s3" | "gcs" | "azure-blob";
/** One listed object: its key (or blob name) and size in bytes. */
export interface ObjectStorageObject { key: string; size: number }
/** One page of a listing. `nextToken` is absent on the last page. */
export interface ObjectStorageListPage { objects: ObjectStorageObject[]; nextToken?: string }
/** The transport the built-in clients call: the global `fetch`, or any function with its shape (a proxy, a recording). */
export type ObjectStorageFetch = (url: string, init: { method: "GET"; headers: Record<string, string>; signal: AbortSignal }) => Promise<WebPageResponse>;

/** Read access to one bucket or container. SDK users can adapt a cloud SDK to this interface. */
export interface ObjectStorageClient {
  /** Which store this is; it labels documents and errors. */
  readonly provider: ObjectStorageProvider;
  /** List one page of the keys under `prefix`, resuming from `token` (a value an earlier page returned). */
  list(request: { prefix: string; token?: string; pageSize: number; signal: AbortSignal }): Promise<ObjectStorageListPage>;
  /** Download one object; a body longer than `maxBytes` must be refused with an {@link ObjectStorageLoaderError} of code `too_large`. */
  get(key: string, request: { maxBytes: number; signal: AbortSignal }): Promise<Uint8Array>;
  /** The URL-like name stored as `metadata.source`; it must carry no credential. */
  sourceOf(key: string): string;
}

/** Why an object was not loaded. */
export interface ObjectStorageSkip { source: string; reason: "unsupported_extension" | "too_large" | "unreadable" }

/** Limits, filters and reporting for {@link loadObjectStorageDocuments}. Only own properties are read. */
export interface ObjectStorageLoaderOptions {
  /** Load only keys starting with this prefix, 0-1,024 characters. Defaults to "". */
  prefix?: string;
  /**
   * Keys to load, by lower-cased suffix, never a pattern: 1-64 entries of 2-16 characters starting with ".".
   * Defaults to .txt, .md, .csv, .json, .jsonl, .html, .htm, .pdf, .docx and .pptx. An extension without a parser
   * is read as UTF-8 text.
   */
  extensions?: readonly string[];
  /** Most objects downloaded, 1-10,000. Defaults to 1,000. */
  maxObjects?: number;
  /** Largest object accepted, 1 byte to 32 MiB. Defaults to 8 MiB. */
  maxObjectBytes?: number;
  /** Most bytes downloaded in all. Defaults to 256 MiB. */
  maxTotalBytes?: number;
  /** Most `pageContent` characters in all. Defaults to 16,000,000. */
  maxChars?: number;
  /** Most listing pages read, 1-1,000. Defaults to 100. */
  maxListPages?: number;
  /** Keys requested per listing page, 1-1,000. Defaults to 1,000. */
  pageSize?: number;
  /**
   * When true (the default) an object that is too large or cannot be parsed goes to `onSkip` and loading goes on;
   * when false it fails the load with `too_large` or `unreadable`. A key outside `extensions` is always skipped.
   * Any value other than true or false throws a TypeError.
   */
  skipUnreadable?: boolean;
  /** Told of each skipped object. */
  onSkip?: (skip: ObjectStorageSkip) => void;
  /** Stops the load before its next request. */
  signal?: AbortSignal;
}

/** Why a load failed. */
export type ObjectStorageLoaderErrorCode =
  | "invalid_option" | "token_unavailable" | "list_failed" | "get_failed" | "invalid_response" | "too_large" | "unreadable" | "timeout" | "aborted";

const MESSAGES: Readonly<Record<ObjectStorageLoaderErrorCode, string>> = {
  invalid_option: "an option is missing or out of range",
  token_unavailable: "no access token could be obtained",
  list_failed: "the listing request failed or returned a non-2xx status",
  get_failed: "the download request failed or returned a non-2xx status",
  invalid_response: "the store answered with something that is not a valid listing, or a listing over its limits",
  too_large: "an object or the total download exceeds a limit",
  unreadable: "an object could not be read as its format",
  timeout: "the request did not finish within timeoutMs",
  aborted: "the load was aborted"
};

/**
 * A load failed. The message is fixed per `code`; the error carries the `code`, `provider`, `stage` and, for a
 * non-2xx answer, `status`, and never a bucket, account, container, key, prefix, URL, token, SAS, response body or
 * parser message. An `invalid_option` has stage `list`, since nothing was requested yet.
 */
export class ObjectStorageLoaderError extends Error {
  /** Why the load failed. */
  readonly code: ObjectStorageLoaderErrorCode;
  /** The store that was being read. */
  readonly provider: ObjectStorageProvider;
  /** Where it failed: listing, downloading or parsing. */
  readonly stage: "list" | "get" | "parse";
  /** The HTTP status of a non-2xx answer. */
  declare readonly status?: number;

  constructor(code: ObjectStorageLoaderErrorCode, provider: ObjectStorageProvider, stage: "list" | "get" | "parse", status?: number) {
    super(`Object storage loader (${provider}, ${stage}): ${MESSAGES[code]}${status === undefined ? "" : ` (HTTP ${status})`}`);
    Object.defineProperty(this, "name", { value: "ObjectStorageLoaderError", enumerable: false, configurable: true, writable: true });
    this.code = code;
    this.provider = provider;
    this.stage = stage;
    if (status !== undefined) Object.defineProperty(this, "status", { value: status, enumerable: true });
  }
}

const MIB = 1024 * 1024;
const LISTING_BODY_CAP = 8 * MIB;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_EXTENSIONS: readonly string[] = [".txt", ".md", ".csv", ".json", ".jsonl", ".html", ".htm", ".pdf", ".docx", ".pptx"];
const PROVIDERS: ReadonlySet<string> = new Set(["s3", "gcs", "azure-blob"]);
const AZURE_VERSION = "2023-11-03";

function field(options: object, key: string): unknown {
  return Object.hasOwn(options, key) ? Reflect.get(options, key) : undefined;
}
function invalid(provider: ObjectStorageProvider): never { throw new ObjectStorageLoaderError("invalid_option", provider, "list"); }
function objectOf(value: unknown, provider: ObjectStorageProvider): object {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid(provider);
  return value;
}
function limit(options: object, key: string, fallback: number, min: number, max: number, provider: ObjectStorageProvider): number {
  const value = field(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) invalid(provider);
  return value;
}
function isNameChar(code: number): boolean {
  return (code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39) || code === 0x2d || code === 0x2e;
}
/** A bucket, region, account or container name: 1-63 characters of a-z 0-9 - . */
function nameOption(options: object, key: string, provider: ObjectStorageProvider): string {
  const value = field(options, key);
  if (typeof value !== "string" || !isPathSegment(value) || value.length > 63) invalid(provider);
  for (let i = 0; i < value.length; i++) if (!isNameChar(value.charCodeAt(i))) invalid(provider);
  return value;
}
/** An http(s) base URL with no query, fragment or userinfo, without a trailing slash. */
function endpointOption(options: object, provider: ObjectStorageProvider): string | undefined {
  const value = field(options, "endpoint");
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length < 1 || value.length > 2048) invalid(provider);
  let url: URL;
  try { url = new URL(value); } catch { return invalid(provider); }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== ""
    || value.includes("?") || value.includes("#")) invalid(provider);
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x2f) end--;
  return value.slice(0, end);
}
function isTokenText(value: unknown, max: number): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > max) return false;
  for (let i = 0; i < value.length; i++) { const code = value.charCodeAt(i); if (code < 0x21 || code > 0x7e) return false; }
  return true;
}
function fetchOption(options: object, provider: ObjectStorageProvider): ObjectStorageFetch {
  const injected = field(options, "fetch");
  if (injected !== undefined && typeof injected !== "function") invalid(provider);
  return sameHostFetch((injected ?? globalThis.fetch) as ObjectStorageFetch, { download: { allowed: staysPublic } });
}
type TokenSource = (signal: AbortSignal, stage: "list" | "get") => Promise<string>;
/** Exactly one of `accessToken` and `getAccessToken`, or neither when `optional`. */
function tokenOption(options: object, provider: ObjectStorageProvider, optional = false): TokenSource | undefined {
  const fixed = field(options, "accessToken"), getter = field(options, "getAccessToken");
  if (fixed === undefined && getter === undefined) return optional ? undefined : invalid(provider);
  if (fixed !== undefined && getter !== undefined) invalid(provider);
  if (fixed !== undefined) {
    if (!isTokenText(fixed, 8192)) invalid(provider);
    return () => Promise.resolve(fixed);
  }
  if (typeof getter !== "function") invalid(provider);
  const get = getter as (signal: AbortSignal) => string | Promise<string>;
  return async (signal, stage) => {
    let token: unknown;
    try { token = await get(signal); } catch { throw new ObjectStorageLoaderError(signal.aborted ? "aborted" : "token_unavailable", provider, stage); }
    if (!isTokenText(token, 8192)) throw new ObjectStorageLoaderError("token_unavailable", provider, stage);
    return token;
  };
}

interface Transport { provider: ObjectStorageProvider; fetch: ObjectStorageFetch; timeoutMs: number }
function transportOf(options: object, provider: ObjectStorageProvider): Transport {
  return { provider, fetch: fetchOption(options, provider), timeoutMs: limit(options, "timeoutMs", DEFAULT_TIMEOUT_MS, 1, 120_000, provider) };
}

/**
 * One GET under the transport limits: the deadline covers the request and the body stream, a non-2xx answer is
 * refused before its body is read, and a body past `cap` bytes ends the read with `overflow`.
 */
async function request(
  transport: Transport, stage: "list" | "get", url: string, headers: (signal: AbortSignal) => Promise<Record<string, string>>,
  signal: AbortSignal, cap: number, overflow: ObjectStorageLoaderErrorCode
): Promise<Uint8Array> {
  const { provider } = transport;
  const fail = (code: ObjectStorageLoaderErrorCode, status?: number) => new ObjectStorageLoaderError(code, provider, stage, status);
  if (signal.aborted) throw fail("aborted");
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  // The deadline also settles a transport or body stream that ignores the abort signal.
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { timedOut = true; controller.abort(); reject(fail("timeout")); }, transport.timeoutMs);
  });
  deadline.catch(() => undefined);
  let pending: Promise<WebPageResponse> | undefined;
  try {
    const sent = await Promise.race([headers(controller.signal), deadline]);
    pending = transport.fetch(url, { method: "GET", headers: sent, signal: controller.signal });
    const response = await Promise.race([pending, deadline]);
    if (response === null || typeof response !== "object" || typeof response.status !== "number") throw fail("invalid_response");
    if (response.status < 200 || response.status >= 300) {
      response.body?.cancel().catch(() => undefined);
      throw fail(stage === "list" ? "list_failed" : "get_failed", response.status);
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = response.body?.getReader();
    if (reader !== undefined) {
      try {
        while (true) {
          const { done, value } = await Promise.race([reader.read(), deadline]);
          if (done) break;
          total += value.byteLength;
          if (total > cap) throw fail(overflow);
          chunks.push(value);
        }
      } finally { reader.cancel().catch(() => undefined); }
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bytes;
  } catch (error) {
    // A response that arrives after the deadline is not read; its body is cancelled so the transport can let it go.
    if (controller.signal.aborted && pending !== undefined) pending.then((late) => { late.body?.cancel().catch(() => undefined); }, () => undefined);
    if (error instanceof ObjectStorageLoaderError) throw error;
    if (signal.aborted) throw fail("aborted");
    throw withRedirectReason(fail(timedOut ? "timeout" : stage === "list" ? "list_failed" : "get_failed"), error);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

/** The resume token of a list request, read as an own property. */
function continuation(request: object): string | undefined {
  const value = field(request, "token");
  return typeof value === "string" ? value : undefined;
}
function sizeOf(text: string): number | undefined {
  if (text.length < 1 || text.length > 16) return undefined;
  for (let i = 0; i < text.length; i++) { const code = text.charCodeAt(i); if (code < 0x30 || code > 0x39) return undefined; }
  const size = Number(text);
  return Number.isSafeInteger(size) ? size : undefined;
}
function utf8(bytes: Uint8Array): string { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
function encodePath(key: string, encode: (segment: string) => string): string { return key.split("/").map(encode).join("/"); }

/** Read an XML listing: `open` and `close` see each element's slash-joined path, `close` with its text. */
function scanListing(bytes: Uint8Array, root: string, open: (path: string) => void, close: (path: string, text: string) => void): void {
  const stack: string[] = [];
  let text = "", rooted = false, closed = false;
  scanXml(bytes, {
    start(name) {
      if (stack.length === 0 && name !== root) throw new Error("unexpected root");
      stack.push(name); text = ""; rooted = true;
      open(stack.join("/"));
    },
    text(chunk) { text += chunk; },
    end() {
      close(stack.join("/"), text);
      stack.pop(); text = "";
      if (stack.length === 0) closed = true;
    }
  }, "object_storage_loader");
  if (!rooted || !closed) throw new Error("incomplete listing");
}

/** Parse a listing body with `parse`; any failure of the parser or of the entries is `invalid_response`. */
function parseListing(provider: ObjectStorageProvider, bytes: Uint8Array, parse: (bytes: Uint8Array) => ObjectStorageListPage): ObjectStorageListPage {
  try { return parse(bytes); } catch { throw new ObjectStorageLoaderError("invalid_response", provider, "list"); }
}
function entry(key: string | undefined, size: string | undefined): ObjectStorageObject {
  if (key === undefined || key === "" || size === undefined) throw new Error("entry");
  const bytes = sizeOf(size);
  if (bytes === undefined) throw new Error("size");
  return { key, size: bytes };
}

/** Options of {@link s3ObjectStorageClient}. */
export interface S3ClientOptions {
  /** The bucket: 1-63 characters of a-z 0-9 - . */
  bucket: string;
  /** The region the requests are signed for, such as `us-east-1`; same characters as `bucket`. Use `auto` for R2. */
  region: string;
  /** Access key id, secret and optional session token. */
  credentials: AwsCredentials;
  /** An S3-compatible base URL (MinIO, R2); requests then use path-style `<endpoint>/<bucket>/<key>`. */
  endpoint?: string;
  /** The transport. Defaults to the global `fetch`. */
  fetch?: ObjectStorageFetch;
  /** Time allowed for one request, body included, in milliseconds, 1-120,000. Defaults to 15,000. */
  timeoutMs?: number;
}

/**
 * An {@link ObjectStorageClient} for Amazon S3 or an S3-compatible store. Every request is a SigV4-signed
 * ListObjectsV2 or GetObject GET: virtual-hosted `https://<bucket>.s3.<region>.amazonaws.com/<key>`, or path-style
 * when `endpoint` is set or the bucket name holds a dot (`https://s3.<region>.amazonaws.com/<bucket>/<key>`, since the
 * `*.s3.<region>.amazonaws.com` certificate does not cover a dotted bucket host). `sourceOf` is `s3://<bucket>/<key>`.
 */
export function s3ObjectStorageClient(options: S3ClientOptions): ObjectStorageClient {
  const provider = "s3";
  const config = objectOf(options, provider);
  const bucket = nameOption(config, "bucket", provider), region = nameOption(config, "region", provider);
  const endpoint = endpointOption(config, provider);
  const rawCredentials = objectOf(field(config, "credentials"), provider);
  const accessKeyId = field(rawCredentials, "accessKeyId"), secretAccessKey = field(rawCredentials, "secretAccessKey"), sessionToken = field(rawCredentials, "sessionToken");
  if (typeof accessKeyId !== "string" || accessKeyId === "" || typeof secretAccessKey !== "string" || secretAccessKey === ""
    || (sessionToken !== undefined && (typeof sessionToken !== "string" || sessionToken === ""))) invalid(provider);
  const credentials: AwsCredentials = { accessKeyId, secretAccessKey, ...(sessionToken === undefined ? {} : { sessionToken }) };
  const transport = transportOf(config, provider);
  // A dotted bucket host is not covered by the *.s3.<region>.amazonaws.com certificate, so it goes path-style.
  const pathStyle = endpoint !== undefined || bucket.includes(".");
  const base = endpoint !== undefined ? `${endpoint}/${bucket}`
    : pathStyle ? `https://s3.${region}.amazonaws.com/${bucket}` : `https://${bucket}.s3.${region}.amazonaws.com`;
  const signed = (url: string) => (): Promise<Record<string, string>> => {
    const { headers } = signAwsRequestV4({ method: "GET", url, headers: {}, region, service: "s3", credentials, contentSha256Header: true });
    const sent: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers)) if (name.toLowerCase() !== "host") sent[name] = value;
    return Promise.resolve(sent);
  };
  return {
    provider,
    async list(asked) {
      const { prefix, pageSize, signal } = asked, token = continuation(asked);
      const query = [`list-type=2`, `max-keys=${pageSize}`, ...(prefix === "" ? [] : [`prefix=${awsUriEncode(prefix)}`]),
        ...(token === undefined ? [] : [`continuation-token=${awsUriEncode(token)}`])].join("&");
      const url = `${base}${pathStyle ? "" : "/"}?${query}`;
      const body = await request(transport, "list", url, signed(url), signal, LISTING_BODY_CAP, "invalid_response");
      return parseListing(provider, body, (bytes) => {
        const objects: ObjectStorageObject[] = [];
        let key: string | undefined, size: string | undefined, truncated = false, next: string | undefined;
        scanListing(bytes, "ListBucketResult", (path) => { if (path === "ListBucketResult/Contents") { key = undefined; size = undefined; } }, (path, text) => {
          if (path === "ListBucketResult/Contents/Key") key = text;
          else if (path === "ListBucketResult/Contents/Size") size = text;
          else if (path === "ListBucketResult/Contents") objects.push(entry(key, size));
          else if (path === "ListBucketResult/IsTruncated") truncated = text === "true";
          else if (path === "ListBucketResult/NextContinuationToken") next = text;
        });
        if (truncated && (next === undefined || next === "")) throw new Error("token");
        return { objects, ...(truncated ? { nextToken: next! } : {}) };
      });
    },
    async get(key, { maxBytes, signal }) {
      checkKey(key, provider);
      const url = `${base}/${encodePath(key, awsUriEncode)}`;
      return request(transport, "get", url, signed(url), signal, maxBytes, "too_large");
    },
    sourceOf: (key) => `s3://${bucket}/${key}`
  };
}

/** Options of {@link gcsObjectStorageClient}. Give exactly one of `accessToken` and `getAccessToken`. */
export interface GcsClientOptions {
  /** The bucket: 1-63 characters of a-z 0-9 - . */
  bucket: string;
  /** An OAuth 2 bearer token of 1-8,192 printable ASCII characters. */
  accessToken?: string;
  /** Called before every request; a throw becomes `token_unavailable` and the error is dropped. */
  getAccessToken?: (signal: AbortSignal) => string | Promise<string>;
  /** The transport. Defaults to the global `fetch`. */
  fetch?: ObjectStorageFetch;
  /** Time allowed for one request, body included, in milliseconds, 1-120,000. Defaults to 15,000. */
  timeoutMs?: number;
}

/**
 * An {@link ObjectStorageClient} for Google Cloud Storage over the JSON API with a bearer token: objects.list
 * (`pageToken`, `maxResults`) and objects.get with `alt=media`. `sourceOf` is `gs://<bucket>/<key>`.
 */
export function gcsObjectStorageClient(options: GcsClientOptions): ObjectStorageClient {
  const provider = "gcs";
  const config = objectOf(options, provider);
  const bucket = nameOption(config, "bucket", provider);
  const token = tokenOption(config, provider)!;
  const transport = transportOf(config, provider);
  const base = `https://storage.googleapis.com/storage/v1/b/${bucket}/o`;
  const call = (stage: "list" | "get", url: string, signal: AbortSignal, cap: number, overflow: ObjectStorageLoaderErrorCode) =>
    request(transport, stage, url, async (inner) => ({ authorization: `Bearer ${await token(inner, stage)}` }), signal, cap, overflow);
  return {
    provider,
    async list(asked) {
      const { prefix, pageSize, signal } = asked, page = continuation(asked);
      const query = [...(prefix === "" ? [] : [`prefix=${encodeURIComponent(prefix)}`]), ...(page === undefined ? [] : [`pageToken=${encodeURIComponent(page)}`]), `maxResults=${pageSize}`].join("&");
      const body = await call("list", `${base}?${query}`, signal, LISTING_BODY_CAP, "invalid_response");
      return parseListing(provider, body, (bytes) => {
        const parsed: unknown = JSON.parse(utf8(bytes));
        const root = objectOf(parsed, provider);
        const items = field(root, "items");
        if (items !== undefined && !Array.isArray(items)) throw new Error("items");
        const objects = (items ?? []).map((item: unknown) => {
          const record = objectOf(item, provider), name = field(record, "name"), size = field(record, "size");
          if (typeof name !== "string" || typeof size !== "string") throw new Error("item");
          return entry(name, size);
        });
        const next = field(root, "nextPageToken");
        if (next !== undefined && (typeof next !== "string" || next === "")) throw new Error("token");
        return { objects, ...(next === undefined ? {} : { nextToken: next }) };
      });
    },
    async get(key, { maxBytes, signal }) {
      if (!isPathSegment(key)) throw new ObjectStorageLoaderError("invalid_option", provider, "get");
      return call("get", `${base}/${encodeURIComponent(key)}?alt=media`, signal, maxBytes, "too_large");
    },
    sourceOf: (key) => `gs://${bucket}/${key}`
  };
}

/** Options of {@link azureBlobObjectStorageClient}. Give exactly one of `sasToken`, `accessToken` and `getAccessToken`. */
export interface AzureBlobClientOptions {
  /** The storage account: 1-63 characters of a-z 0-9 - . */
  account: string;
  /** The container: 1-63 characters of a-z 0-9 - . */
  container: string;
  /** A SAS token (`sv=...&sig=...`) with read and list permission; it is sent only in the request query. */
  sasToken?: string;
  /** An OAuth 2 bearer token of 1-8,192 printable ASCII characters. */
  accessToken?: string;
  /** Called before every request; a throw becomes `token_unavailable` and the error is dropped. */
  getAccessToken?: (signal: AbortSignal) => string | Promise<string>;
  /** A base URL replacing `https://<account>.blob.core.windows.net` (Azurite), which then holds the account itself. */
  endpoint?: string;
  /** The transport. Defaults to the global `fetch`. */
  fetch?: ObjectStorageFetch;
  /** Time allowed for one request, body included, in milliseconds, 1-120,000. Defaults to 15,000. */
  timeoutMs?: number;
}

/**
 * An {@link ObjectStorageClient} for Azure Blob Storage: List Blobs (`restype=container&comp=list`, `marker`,
 * `maxresults`) and Get Blob, always with `x-ms-version: 2023-11-03`. `sourceOf` is
 * `https://<account>.blob.core.windows.net/<container>/<key>`, never the SAS or any query.
 */
export function azureBlobObjectStorageClient(options: AzureBlobClientOptions): ObjectStorageClient {
  const provider = "azure-blob";
  const config = objectOf(options, provider);
  const account = nameOption(config, "account", provider), container = nameOption(config, "container", provider);
  const endpoint = endpointOption(config, provider);
  const sas = field(config, "sasToken");
  let query = "";
  if (sas !== undefined) {
    if (typeof sas !== "string" || field(config, "accessToken") !== undefined || field(config, "getAccessToken") !== undefined) invalid(provider);
    const text = sas.startsWith("?") ? sas.slice(1) : sas;
    if (!isTokenText(text, 4096) || text.includes("#")) invalid(provider);
    query = text;
  }
  const token = sas === undefined ? tokenOption(config, provider) : undefined;
  const transport = transportOf(config, provider);
  const base = `${endpoint ?? `https://${account}.blob.core.windows.net`}/${container}`;
  const call = (stage: "list" | "get", url: string, signal: AbortSignal, cap: number, overflow: ObjectStorageLoaderErrorCode) =>
    request(transport, stage, url, async (inner) => ({ "x-ms-version": AZURE_VERSION, ...(token === undefined ? {} : { authorization: `Bearer ${await token(inner, stage)}` }) }), signal, cap, overflow);
  return {
    provider,
    async list(asked) {
      const { prefix, pageSize, signal } = asked, marker = continuation(asked);
      const parts = ["restype=container", "comp=list", ...(prefix === "" ? [] : [`prefix=${encodeURIComponent(prefix)}`]),
        ...(marker === undefined ? [] : [`marker=${encodeURIComponent(marker)}`]), `maxresults=${pageSize}`, ...(query === "" ? [] : [query])];
      const body = await call("list", `${base}?${parts.join("&")}`, signal, LISTING_BODY_CAP, "invalid_response");
      return parseListing(provider, body, (bytes) => {
        const objects: ObjectStorageObject[] = [];
        let name: string | undefined, length: string | undefined, next: string | undefined;
        scanListing(bytes, "EnumerationResults", (path) => { if (path === "EnumerationResults/Blobs/Blob") { name = undefined; length = undefined; } }, (path, text) => {
          if (path === "EnumerationResults/Blobs/Blob/Name") name = text;
          else if (path === "EnumerationResults/Blobs/Blob/Properties/Content-Length") length = text;
          else if (path === "EnumerationResults/Blobs/Blob") objects.push(entry(name, length));
          else if (path === "EnumerationResults/NextMarker") next = text;
        });
        return { objects, ...(next === undefined || next === "" ? {} : { nextToken: next }) };
      });
    },
    async get(key, { maxBytes, signal }) {
      checkKey(key, provider);
      return call("get", `${base}/${encodePath(key, encodeURIComponent)}${query === "" ? "" : `?${query}`}`, signal, maxBytes, "too_large");
    },
    sourceOf: (key) => `${endpoint ?? `https://${account}.blob.core.windows.net`}/${container}/${key}`
  };
}

type Kind = "pdf" | "docx" | "pptx" | "html" | "csv" | "json" | "jsonl" | "text";
const KINDS: Readonly<Record<string, Kind>> = Object.assign(Object.create(null) as Record<string, Kind>, {
  ".pdf": "pdf", ".docx": "docx", ".pptx": "pptx", ".html": "html", ".htm": "html", ".csv": "csv", ".json": "json", ".jsonl": "jsonl"
});

function extensionsOption(options: object, provider: ObjectStorageProvider): string[] {
  const value = field(options, "extensions");
  if (value === undefined) return [...DEFAULT_EXTENSIONS];
  if (!Array.isArray(value) || value.length < 1 || value.length > 64) invalid(provider);
  const list: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const item: unknown = Object.hasOwn(value, i) ? value[i] : undefined;
    if (typeof item !== "string" || item.length < 2 || item.length > 16 || !item.startsWith(".")) invalid(provider);
    list.push(item.toLowerCase());
  }
  return list;
}
function hasDotSegment(key: string): boolean {
  for (const segment of key.split("/")) if (segment === "." || segment === "..") return true;
  return false;
}
/** Refuse a key the URL parser would resolve to another object: an empty key, or one with a "." or ".." segment. */
function checkKey(key: string, provider: ObjectStorageProvider): void {
  if (key === "" || hasDotSegment(key)) throw new ObjectStorageLoaderError("invalid_option", provider, "get");
}
function kindOf(key: string): Kind {
  const name = key.slice(key.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "text" : (KINDS[name.slice(dot).toLowerCase()] ?? "text");
}

async function parseObject(kind: Kind, bytes: Uint8Array, source: string, maxBytes: number, maxChars: number): Promise<LoadedDocument[]> {
  if (kind === "pdf") return loadPdf(bytes, { source, maxBytes, maxChars });
  if (kind === "docx") return loadDocx(bytes, { source, maxBytes, maxChars });
  if (kind === "pptx") return loadPptx(bytes, { source, maxBytes, maxChars });
  let text = utf8(bytes);
  if (text.startsWith("﻿")) text = text.slice(1);
  if (kind === "html") return loadHtml(text, { source, maxBytes, maxChars });
  if (kind === "csv") return parseCsvDocuments(text, { source });
  if (kind === "json") return parseJsonDocuments(text, { source });
  if (kind === "jsonl") return parseJsonDocuments(text, { source, jsonLines: true });
  return text === "" ? [] : [{ pageContent: text, metadata: { source } }];
}

/**
 * List `client` under `options.prefix` and load every object whose key ends in one of `options.extensions`.
 * `.pdf`, `.docx` and `.pptx` go through {@link loadPdf}, {@link loadDocx} and {@link loadPptx}, `.html`/`.htm` through
 * {@link loadHtml}, `.csv`, `.json` and `.jsonl` through {@link parseCsvDocuments} and {@link parseJsonDocuments}, and
 * the rest are one UTF-8 document each. Each document keeps its parser's metadata and gains `source`
 * (`client.sourceOf(key)`), `key`, `size` (bytes downloaded) and `provider`.
 *
 * Folder keys (ending "/") are dropped; a key outside `extensions` or with a `.` or `..` segment is skipped without a
 * download; an object listed over `maxObjectBytes`, or whose body runs past it, is `too_large`. An empty text object
 * yields no document. Pages are read until no token is left; a repeated token, more than `maxListPages` pages or a
 * malformed entry is `invalid_response`. Loading stops after `maxObjects` downloads; more than `maxTotalBytes` bytes or
 * `maxChars` characters in all is `too_large`. `signal` is checked before every request.
 *
 * @throws ObjectStorageLoaderError with a payload-free message; see its `code`.
 */
export async function loadObjectStorageDocuments(client: ObjectStorageClient, options: ObjectStorageLoaderOptions = {}): Promise<LoadedDocument[]> {
  const provider: ObjectStorageProvider = client !== null && typeof client === "object" && PROVIDERS.has(String(Reflect.get(client, "provider")))
    ? client.provider : "s3";
  if (client === null || typeof client !== "object" || provider !== Reflect.get(client, "provider")
    || typeof client.list !== "function" || typeof client.get !== "function" || typeof client.sourceOf !== "function") invalid(provider);
  const config = objectOf(options, provider);
  const prefix = field(config, "prefix") ?? "";
  if (typeof prefix !== "string" || prefix.length > 1024) invalid(provider);
  const extensions = extensionsOption(config, provider);
  const maxObjects = limit(config, "maxObjects", 1000, 1, 10_000, provider);
  const maxObjectBytes = limit(config, "maxObjectBytes", 8 * MIB, 1, 32 * MIB, provider);
  const maxTotalBytes = limit(config, "maxTotalBytes", 256 * MIB, 1, Number.MAX_SAFE_INTEGER, provider);
  const maxChars = limit(config, "maxChars", 16_000_000, 1, Number.MAX_SAFE_INTEGER, provider);
  const maxListPages = limit(config, "maxListPages", 100, 1, 1000, provider);
  const pageSize = limit(config, "pageSize", 1000, 1, 1000, provider);
  const skipOption = field(config, "skipUnreadable");
  if (skipOption !== undefined && skipOption !== true && skipOption !== false) {
    throw new TypeError("loadObjectStorageDocuments: skipUnreadable must be true or false.");
  }
  const skipUnreadable = skipOption ?? true;
  const onSkip = field(config, "onSkip");
  if (onSkip !== undefined && typeof onSkip !== "function") invalid(provider);
  const given = field(config, "signal");
  if (given !== undefined && !(given instanceof AbortSignal)) invalid(provider);
  const signal = (given as AbortSignal | undefined) ?? new AbortController().signal;

  const fail = (code: ObjectStorageLoaderErrorCode, stage: "list" | "get" | "parse") => new ObjectStorageLoaderError(code, provider, stage);
  const guarded = async <T>(stage: "list" | "get", run: () => Promise<T>): Promise<T> => {
    if (signal.aborted) throw fail("aborted", stage);
    try { return await run(); } catch (error) {
      if (error instanceof ObjectStorageLoaderError) throw error;
      throw fail(signal.aborted ? "aborted" : stage === "list" ? "list_failed" : "get_failed", stage);
    }
  };
  const skip = (key: string, reason: ObjectStorageSkip["reason"]): void => {
    (onSkip as ((skip: ObjectStorageSkip) => void) | undefined)?.({ source: client.sourceOf(key), reason });
  };

  const docs: LoadedDocument[] = [];
  const seen = new Set<string>();
  let token: string | undefined, pages = 0, downloads = 0, bytesLoaded = 0, chars = 0;
  do {
    if (pages >= maxListPages) throw fail("invalid_response", "list");
    pages++;
    const page = await guarded("list", () => client.list({ prefix, ...(token === undefined ? {} : { token }), pageSize, signal }));
    if (page === null || typeof page !== "object" || !Array.isArray(page.objects)) throw fail("invalid_response", "list");
    const next: unknown = Object.hasOwn(page, "nextToken") ? page.nextToken : undefined;
    if (next !== undefined && (typeof next !== "string" || next === "" || seen.has(next))) throw fail("invalid_response", "list");
    for (const listed of page.objects as unknown[]) {
      if (listed === null || typeof listed !== "object") throw fail("invalid_response", "list");
      const key: unknown = Reflect.get(listed, "key"), size: unknown = Reflect.get(listed, "size");
      if (typeof key !== "string" || key === "" || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) throw fail("invalid_response", "list");
      if (key.endsWith("/")) continue;
      const lower = key.toLowerCase();
      if (hasDotSegment(key) || !extensions.some((extension) => lower.endsWith(extension))) { skip(key, "unsupported_extension"); continue; }
      if (downloads >= maxObjects) return docs;
      const refuse = (reason: "too_large" | "unreadable", stage: "get" | "parse"): void => {
        if (!skipUnreadable) throw fail(reason, stage);
        skip(key, reason);
      };
      if (size > maxObjectBytes) { refuse("too_large", "get"); continue; }
      if (bytesLoaded + size > maxTotalBytes) throw fail("too_large", "get");
      downloads++;
      let bytes: Uint8Array;
      try { bytes = await guarded("get", () => client.get(key, { maxBytes: maxObjectBytes, signal })); } catch (error) {
        if (error instanceof ObjectStorageLoaderError && error.code === "too_large") { refuse("too_large", "get"); continue; }
        throw error;
      }
      if (!(bytes instanceof Uint8Array)) throw fail("invalid_response", "get");
      if (bytes.byteLength > maxObjectBytes) { refuse("too_large", "get"); continue; }
      bytesLoaded += bytes.byteLength;
      if (bytesLoaded > maxTotalBytes) throw fail("too_large", "get");
      let parsed: LoadedDocument[];
      try { parsed = await parseObject(kindOf(key), bytes, client.sourceOf(key), maxObjectBytes, maxChars); } catch (error) {
        refuse(error instanceof DocumentLoaderError && error.code === "too_large" ? "too_large" : "unreadable", "parse");
        continue;
      }
      for (const doc of parsed) chars += doc.pageContent.length;
      if (chars > maxChars) throw fail("too_large", "parse");
      for (const doc of parsed) docs.push({ pageContent: doc.pageContent, metadata: { ...doc.metadata, source: client.sourceOf(key), key, size: bytes.byteLength, provider } });
    }
    if (next !== undefined) seen.add(next);
    token = next;
  } while (token !== undefined);
  return docs;
}

/** Client options of {@link s3ObjectStorageClient} plus the loader options of {@link loadObjectStorageDocuments}. */
export interface S3LoaderOptions extends S3ClientOptions, ObjectStorageLoaderOptions {}
/** Client options of {@link gcsObjectStorageClient} plus the loader options of {@link loadObjectStorageDocuments}. */
export interface GcsLoaderOptions extends GcsClientOptions, ObjectStorageLoaderOptions {}
/** Client options of {@link azureBlobObjectStorageClient} plus the loader options of {@link loadObjectStorageDocuments}. */
export interface AzureBlobLoaderOptions extends AzureBlobClientOptions, ObjectStorageLoaderOptions {}

/** {@link loadObjectStorageDocuments} over {@link s3ObjectStorageClient}; one options object carries both. */
export async function loadS3Documents(options: S3LoaderOptions): Promise<LoadedDocument[]> {
  return loadObjectStorageDocuments(s3ObjectStorageClient(options), options);
}
/** {@link loadObjectStorageDocuments} over {@link gcsObjectStorageClient}; one options object carries both. */
export async function loadGcsDocuments(options: GcsLoaderOptions): Promise<LoadedDocument[]> {
  return loadObjectStorageDocuments(gcsObjectStorageClient(options), options);
}
/** {@link loadObjectStorageDocuments} over {@link azureBlobObjectStorageClient}; one options object carries both. */
export async function loadAzureBlobDocuments(options: AzureBlobLoaderOptions): Promise<LoadedDocument[]> {
  return loadObjectStorageDocuments(azureBlobObjectStorageClient(options), options);
}
import { sameHostFetch, withRedirectReason } from "./same-host-fetch.js";
import { staysPublic } from "./public-url-guard.js";
