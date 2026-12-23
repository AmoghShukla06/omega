import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { extname } from "node:path";
import {
  crawlSite as crawlMemorySite, MemoryIngestError, normalizeCrawlUrl, pdfConnector, PDF_DOCUMENT_MAX_EXTRACTED_CHARS,
  PDF_DOCUMENT_MAX_SOURCE_BYTES, readHtmlNodes, renderRow, sanitizeHtml
} from "@omega/memory/ingest";
import { DOCUMENT_TEXT_MAX_CHARS, normalizeDocumentText, OFFICE_DOCUMENT_MAX_SOURCE_BYTES } from "./document-text.js";
import { extractDocxText, WORD_MAIN_CONTENT_TYPES } from "./docx-text.js";
import { htmlTagScanner } from "./html-tags.js";
import { openOfficePackage } from "./ooxml-package.js";
import { namespacedAttribute, scanNamespacedXml } from "./ooxml-xml.js";
import { extractPptxText, PRESENTATION_MAIN_CONTENT_TYPES } from "./pptx-text.js";
import {
  assertPublicHttpUrl,
  assertPublicHttpUrlSync,
  PUBLIC_URL_MAX_REDIRECTS,
  PublicUrlRefusedError,
  redirectTargetOf
} from "./public-url-guard.js";

/** Plain document with parser-specific provenance. */
export interface LoadedDocument { pageContent: string; metadata: Record<string, unknown> }
/** CSV selection; row metadata is zero-based, excluding the header. Metadata columns are excluded from default content and cannot be named source or row. */
export interface CsvDocumentOptions { source?: string; contentColumns?: string[]; metadataColumns?: string[]; delimiter?: string }
/** JSON selection; seq is zero-based across all selected values, including JSON Lines. */
export interface JsonDocumentOptions { source?: string; pointer?: string; contentKey?: string; jsonLines?: boolean }
/** ATX header markers and metadata keys. */
export interface MarkdownHeaderOptions { headers: [string, string][]; stripHeaders?: boolean }
/** Local decoding and hard byte limit, defaulting to UTF-8 and 50 MiB. */
export interface TextFileOptions { encoding?: BufferEncoding; maxBytes?: number }
/** Dispatch options; parser options apply only to the corresponding extension. */
export interface DocumentLoaderOptions extends TextFileOptions, CsvDocumentOptions, JsonDocumentOptions {}

function field(options: object, key: string): unknown {
  if (!options || typeof options !== "object" || Array.isArray(options)) throw new TypeError("Options must be an object");
  return Object.hasOwn(options, key) ? Reflect.get(options, key) : undefined;
}
function stringOption(options: object, key: string): string | undefined {
  const value = field(options, key);
  if (value !== undefined && typeof value !== "string") throw new TypeError(`${key} must be a string`);
  return value;
}
function boolOption(options: object, key: string, fallback: boolean): boolean {
  const value = field(options, key);
  if (value !== undefined && typeof value !== "boolean") throw new TypeError(`${key} must be boolean`);
  return value ?? fallback;
}
function assertText(text: string): void { if (typeof text !== "string") throw new TypeError("text must be a string"); }
function provenance(source: string | undefined): Record<string, unknown> { return source === undefined ? {} : { source }; }

/** Parse strict quoted CSV. Empty input and header-only input yield no documents; blank records are not skipped. */
export function parseCsvDocuments(text: string, options: CsvDocumentOptions = {}): LoadedDocument[] {
  assertText(text);
  const source = stringOption(options, "source");
  const delimiter = stringOption(options, "delimiter") ?? ",";
  if (delimiter.length !== 1 || /["\r\n]/u.test(delimiter)) throw new Error("delimiter must be one non-quote, non-newline character");
  const selection = (key: string): string[] | undefined => {
    const value = field(options, key);
    if (value === undefined) return undefined;
    if (!Array.isArray(value)) throw new Error(`${key} must contain unique column names`);
    const copy: string[] = [];
    for (let i = 0; i < value.length; i++) {
      if (!Object.hasOwn(value, i)) throw new Error(`${key} must contain own column names`);
      const name: unknown = value[i];
      if (typeof name !== "string" || copy.includes(name)) throw new Error(`${key} must contain unique column names`);
      copy.push(name);
    }
    return copy;
  };
  const content = selection("contentColumns"), meta = selection("metadataColumns") ?? [];
  if (meta.some(key => key === "source" || key === "row")) throw new Error("metadataColumns cannot overwrite source or row");
  const rows: string[][] = [];
  let row: string[] = [], value = "", state: "start" | "plain" | "quoted" | "closed" = "start";
  const cell = () => { row.push(value); value = ""; state = "start"; };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (state === "quoted") {
      if (ch === '"') { if (text[i + 1] === '"') { value += '"'; i++; } else state = "closed"; }
      else value += ch;
      continue;
    }
    if (ch === delimiter) { cell(); continue; }
    if (ch === "\n" || ch === "\r") {
      if (ch === "\r") { if (text[i + 1] !== "\n") throw new Error(`Invalid CSV newline at row ${rows.length}`); i++; }
      cell(); rows.push(row); row = []; continue;
    }
    if (state === "closed" || (ch === '"' && state !== "start")) throw new Error(`Malformed CSV at row ${rows.length}`);
    if (ch === '"') state = "quoted";
    else { state = "plain"; value += ch; }
  }
  if (state === "quoted") throw new Error(`Unclosed CSV quote at row ${rows.length}`);
  if (state !== "start" || row.length) { cell(); rows.push(row); }
  const headers = rows.shift();
  if (!headers) return [];
  if (new Set(headers).size !== headers.length) throw new Error("CSV requires unique headers");
  for (const key of [...(content ?? []), ...meta]) if (!headers.includes(key)) throw new Error(`Unknown CSV column ${key}`);
  const chosen = content ?? headers.filter(h => !meta.includes(h));
  return rows.map((values, index) => {
    if (values.length !== headers.length) throw new Error(`Ragged CSV row ${index} (data rows are zero-based)`);
    return { pageContent: chosen.map(key => `${key}: ${values[headers.indexOf(key)]}`).join("\n"), metadata: { ...provenance(source), row: index, ...Object.fromEntries(meta.map(key => [key, values[headers.indexOf(key)]])) } };
  });
}

/** Parse JSON or nonblank JSON Lines, then apply an RFC 6901 pointer to each root. Arrays yield one document per element. */
export function parseJsonDocuments(text: string, options: JsonDocumentOptions = {}): LoadedDocument[] {
  assertText(text);
  const source = stringOption(options, "source"), pointer = stringOption(options, "pointer") ?? "", key = stringOption(options, "contentKey");
  const lines = boolOption(options, "jsonLines", false);
  if (pointer !== "" && !pointer.startsWith("/") || /~(?![01])/u.test(pointer)) throw new Error("Invalid JSON pointer");
  const tokens = pointer === "" ? [] : pointer.slice(1).split("/").map(t => t.replace(/~1/gu, "/").replace(/~0/gu, "~"));
  const roots: unknown[] = lines ? text.split(/\r?\n/u).filter(line => line.trim()).map(line => JSON.parse(line) as unknown) : [JSON.parse(text) as unknown];
  const docs: LoadedDocument[] = [];
  for (let root of roots) {
    for (const token of tokens) {
      if (root === null || typeof root !== "object" || !Object.hasOwn(root, token) || (Array.isArray(root) && !/^(0|[1-9]\d*)$/u.test(token))) throw new Error(`Missing or invalid JSON pointer path: ${pointer}`);
      root = Reflect.get(root, token);
    }
    for (const value of Array.isArray(root) ? root : [root]) {
      const selected: unknown = key !== undefined && value !== null && typeof value === "object" && Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;
      docs.push({ pageContent: typeof selected === "string" ? selected : JSON.stringify(value), metadata: { ...provenance(source), seq: docs.length } });
    }
  }
  return docs;
}

/** Split ATX sections, ignoring fenced code and aggregating adjacent identical header contexts. Blank paragraphs are preserved. */
export function splitMarkdownByHeaders(text: string, options: MarkdownHeaderOptions): LoadedDocument[] {
  assertText(text);
  const headers = field(options, "headers");
  if (!Array.isArray(headers)) throw new Error("headers must contain unique ATX marker/key pairs");
  const pairs: [string, string][] = [];
  for (let i = 0; i < headers.length; i++) {
    if (!Object.hasOwn(headers, i)) throw new Error("headers must contain own ATX marker/key pairs");
    const pair: unknown = headers[i];
    if (!Array.isArray(pair) || pair.length !== 2 || !Object.hasOwn(pair, 0) || !Object.hasOwn(pair, 1)) throw new Error("headers must contain own ATX marker/key pairs");
    const marker: unknown = pair[0], key: unknown = pair[1];
    if (typeof marker !== "string" || !/^#{1,6}$/u.test(marker) || typeof key !== "string" || !key || pairs.some(([m, k]) => m === marker || k === key)) throw new Error("headers must contain unique ATX marker/key pairs");
    pairs.push([marker, key]);
  }
  const mapping = new Map<string, string>(pairs);
  const strip = boolOption(options, "stripHeaders", true);
  const active = new Map<number, [string, string]>();
  const docs: LoadedDocument[] = [];
  let buffer: string[] = [], fence = "", fenceLength = 0;
  const flush = () => {
    const pageContent = buffer.join("\n").trim(); buffer = [];
    if (!pageContent) return;
    const metadata = Object.fromEntries(active.values());
    const last = docs.at(-1);
    if (last && JSON.stringify(last.metadata) === JSON.stringify(metadata)) last.pageContent += `\n\n${pageContent}`;
    else docs.push({ pageContent, metadata });
  };
  for (const line of text.split(/\r?\n/u)) {
    const marker = /^ {0,3}(`{3,}(?!`)|~{3,}(?!~))(.*)$/u.exec(line);
    if (fence) {
      buffer.push(line);
      if (marker && marker[1]![0] === fence && marker[1]!.length >= fenceLength && !marker[2]!.trim()) fence = "";
      continue;
    }
    if (marker && !(marker[1]![0] === "`" && marker[2]!.includes("`"))) { fence = marker[1]![0]!; fenceLength = marker[1]!.length; buffer.push(line); continue; }
    const match = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/u.exec(line);
    if (match && mapping.has(match[1]!)) {
      flush();
      const level = match[1]!.length;
      for (const depth of active.keys()) if (depth >= level) active.delete(depth);
      active.set(level, [mapping.get(match[1]!)!, (match[2] ?? "").replace(/(?:^|(?<![ \t])[ \t]+)#+[ \t]*$/u, "").trim()]);
      if (!strip) buffer.push(line);
    } else buffer.push(line);
  }
  flush(); return docs;
}

/** Read one regular local file into a document array. Reject final symlinks and nonregular files; cap actual bytes even if the file grows. */
export async function loadTextFile(path: string, options: TextFileOptions = {}): Promise<LoadedDocument[]> {
  const encoding = stringOption(options, "encoding") ?? "utf8";
  const cap = field(options, "maxBytes") ?? 50 * 1024 * 1024;
  if (!Buffer.isEncoding(encoding)) throw new Error("Invalid encoding");
  if (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap < 0) throw new Error("maxBytes must be a nonnegative safe integer");
  const before = await lstat(path);
  if (!before.isFile()) throw new Error("Expected a regular file");
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino) throw new Error("File changed or is not regular");
    if (stat.size > cap) throw new Error("File exceeds maxBytes limit");
    const chunks: Buffer[] = []; let total = 0;
    while (true) {
      const chunk = Buffer.alloc(Math.min(65536, cap - total + 1));
      const { bytesRead } = await handle.read(chunk);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > cap) throw new Error("File exceeds maxBytes limit");
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return [{ pageContent: Buffer.concat(chunks).toString(encoding), metadata: { source: path } }];
  } finally { await handle.close(); }
}

/**
 * Dispatch .txt/.md as text, .csv, .json and .jsonl as structured documents, and .pdf, .html/.htm, .docx and .pptx
 * through {@link loadPdf}, {@link loadHtml}, {@link loadDocx} and {@link loadPptx}; never access a network resource.
 */
export async function loadDocuments(path: string, options: DocumentLoaderOptions = {}): Promise<LoadedDocument[]> {
  const extension = extname(path).toLowerCase();
  if (Object.hasOwn(BINARY_LOADERS, extension)) return BINARY_LOADERS[extension]!(path, options);
  if (![".txt", ".md", ".csv", ".json", ".jsonl"].includes(extension)) throw new Error(`Unsupported extension ${extension}`);
  const [document] = await loadTextFile(path, options);
  const source = stringOption(options, "source") ?? path;
  const forward = (keys: string[]) => {
    const forwarded = { source };
    // Preserve lazy own-property reads, including nonenumerable accessors.
    for (const key of keys) Object.defineProperty(forwarded, key, { get: () => field(options, key) });
    return forwarded;
  };
  if (extension === ".csv") return parseCsvDocuments(document!.pageContent, forward(["delimiter", "contentColumns", "metadataColumns"]));
  if (extension === ".json" || extension === ".jsonl") {
    const forwarded = forward(["pointer", "contentKey"]);
    Object.defineProperty(forwarded, "jsonLines", { get: () => extension === ".jsonl" || boolOption(options, "jsonLines", false) });
    return parseJsonDocuments(document!.pageContent, forwarded);
  }
  document!.metadata.source = source;
  return [document!];
}

// ---------------------------------------------------------------------------------------------------------------
// PDF, HTML, web page, DOCX and PPTX loaders. The extractors are the ones memory ingestion and `file_read` already
// use: the PDF and HTML connectors and the crawler of @omega/memory/ingest, and core's Office package readers.

/** Why a PDF, HTML, web page or Office loader refused its input. */
export type DocumentLoaderErrorCode =
  | "too_large" | "unreadable" | "empty" | "unsupported_url" | "unsupported_content" | "fetch_failed" | "timeout";
/** The format a {@link DocumentLoaderError} concerns. */
export type DocumentLoaderFormat = "pdf" | "html" | "web" | "docx" | "pptx";

const LOADER_MESSAGES: Readonly<Record<DocumentLoaderErrorCode, string>> = {
  too_large: "input or extracted text exceeds the loader's limit",
  unreadable: "input could not be read as this format (it may be damaged, encrypted or another format)",
  empty: "input yielded no text",
  unsupported_url: "only absolute http: and https: URLs can be loaded",
  unsupported_content: "the response is not an HTML page",
  fetch_failed: "the request failed or returned a non-2xx status",
  timeout: "the request did not finish within timeoutMs"
};

/**
 * A loader refused its input. The message is fixed per `code` and `format` and never contains document text,
 * response bodies or extractor messages; `status` is set for an HTTP status that is not 2xx.
 */
export class DocumentLoaderError extends Error {
  /** Why the input was refused. */
  readonly code: DocumentLoaderErrorCode;
  /** The format the loader was reading. */
  readonly format: DocumentLoaderFormat;
  /** The HTTP status, for a `fetch_failed` response. */
  declare readonly status?: number;

  constructor(code: DocumentLoaderErrorCode, format: DocumentLoaderFormat, status?: number) {
    super(`${format.toUpperCase()} loader: ${LOADER_MESSAGES[code]}${status === undefined ? "" : ` (HTTP ${status})`}`);
    this.name = "DocumentLoaderError";
    this.code = code;
    this.format = format;
    if (status !== undefined) Object.defineProperty(this, "status", { value: status, enumerable: true });
  }
}

/** Source and limits for a PDF, DOCX or PPTX loader. */
export interface BinaryDocumentOptions {
  /** `metadata.source`; defaults to the path, or is omitted for bytes. */
  source?: string;
  /** Largest input accepted, in bytes. Defaults to 8 MiB for PDF and 32 MiB for DOCX and PPTX; it can only lower the extractor's own bound. */
  maxBytes?: number;
  /**
   * Largest total `pageContent` across the returned documents, in characters. Defaults to 8,388,608 for PDF (the
   * extractor's text budget, which it can only lower) and 16,000,000 for DOCX and PPTX.
   */
  maxChars?: number;
}
/** Source and limits for {@link loadHtml}. */
export interface HtmlDocumentOptions {
  /** The page's URL: `metadata.source` when `source` is not given. */
  url?: string;
  /** `metadata.source`. */
  source?: string;
  /** Largest HTML accepted, in UTF-8 bytes. Defaults to 8 MiB. */
  maxBytes?: number;
  /** Largest `pageContent`, in characters. Defaults to 16,000,000. */
  maxChars?: number;
}
/** The part of a WHATWG `Response` a web loader reads. */
export interface WebPageResponse {
  readonly status: number;
  readonly url: string;
  readonly headers: { get(name: string): string | null };
  readonly body: ReadableStream<Uint8Array> | null;
}
/** The transport a web loader calls: the global `fetch`, or any function with its shape (a proxy, a recording). */
export type WebPageFetch = (url: string, init: { signal: AbortSignal; redirect: "follow"; headers: Record<string, string> }) => Promise<WebPageResponse>;
/** Transport and limits for {@link loadWebPage} and {@link loadWebPages}. */
export interface WebPageOptions {
  /** The transport. Defaults to the global `fetch`. */
  fetch?: WebPageFetch;
  /** Time allowed for one request, body included, in milliseconds. Defaults to 15,000. */
  timeoutMs?: number;
  /** Largest response body, in bytes; a longer body is refused. Defaults to 2,000,000. */
  maxBytes?: number;
  /** Largest `pageContent` of one page, in characters. Defaults to 16,000,000. */
  maxChars?: number;
  /** Sent as `user-agent`. Defaults to `omega-document-loader`. */
  userAgent?: string;
}
/** Scope, pacing and limits for {@link crawlWebSite}, on top of the transport and per-page limits. */
export interface WebCrawlOptions extends WebPageOptions {
  /** Most pages kept. Defaults to 10. */
  maxPages?: number;
  /** Link depth from the start URL; 0 loads only the start URL. Defaults to 1. */
  maxDepth?: number;
  /** Follow only links on the start URL's scheme, host and port. Defaults to true. */
  sameOrigin?: boolean;
  /** Hosts a crawl with `sameOrigin: false` may fetch. Defaults to the start URL's host. */
  allowHosts?: string[];
  /** Wait between requests, in milliseconds; a larger robots.txt `Crawl-delay` wins. Defaults to 200. */
  delayMs?: number;
  /** Read robots.txt once per host and skip what it disallows. Defaults to true. */
  respectRobots?: boolean;
  /** Longest wait between requests, in milliseconds, whatever robots.txt asks for. Defaults to 10,000. */
  maxDelayMs?: number;
}

const DEFAULT_MAX_CHARS = DOCUMENT_TEXT_MAX_CHARS;
const DEFAULT_HTML_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_WEB_MAX_BYTES = 2_000_000;
const DEFAULT_WEB_TIMEOUT_MS = 15_000;
const DEFAULT_CRAWL_PAGES = 10;
const DEFAULT_CRAWL_DEPTH = 1;
const DEFAULT_CRAWL_DELAY = 200;
const DEFAULT_CRAWL_MAX_DELAY = 10_000;
const DEFAULT_USER_AGENT = "omega-document-loader";
const PDF_READER = pdfConnector();

function limitOption(options: object, key: string, fallback: number, ceiling = Number.MAX_SAFE_INTEGER): number {
  const value = field(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new TypeError(`${key} must be a positive safe integer`);
  return Math.min(value, ceiling);
}
function failWith(format: DocumentLoaderFormat, error: unknown): never {
  if (error instanceof DocumentLoaderError) throw error;
  throw new DocumentLoaderError(error instanceof MemoryIngestError && error.code === "MEMING_EMPTY_SOURCE" ? "empty" : "unreadable", format);
}
function capChars(docs: LoadedDocument[], maxChars: number, format: DocumentLoaderFormat): LoadedDocument[] {
  let total = 0;
  for (const doc of docs) if ((total += doc.pageContent.length) > maxChars) throw new DocumentLoaderError("too_large", format);
  return docs;
}

/** Read one regular local file as bytes, with loadTextFile's checks: no final symlink, no growth past the cap. */
async function readRegularFile(path: string, cap: number, format: DocumentLoaderFormat): Promise<Uint8Array> {
  const before = await lstat(path);
  if (!before.isFile()) throw new Error("Expected a regular file");
  if (before.size > cap) throw new DocumentLoaderError("too_large", format);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino) throw new Error("File changed or is not regular");
    if (stat.size > cap) throw new DocumentLoaderError("too_large", format);
    const chunks: Buffer[] = []; let total = 0;
    while (true) {
      const chunk = Buffer.alloc(Math.min(65536, cap - total + 1));
      const { bytesRead } = await handle.read(chunk);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > cap) throw new DocumentLoaderError("too_large", format);
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks);
  } finally { await handle.close(); }
}

async function binaryInput(pathOrBytes: string | Uint8Array, options: object, format: DocumentLoaderFormat, hardMax: number, charsMax = DEFAULT_MAX_CHARS) {
  const maxBytes = limitOption(options, "maxBytes", hardMax, hardMax);
  const maxChars = limitOption(options, "maxChars", charsMax, charsMax);
  const named = stringOption(options, "source");
  let bytes: Uint8Array;
  if (typeof pathOrBytes === "string") bytes = await readRegularFile(pathOrBytes, maxBytes, format);
  else if (pathOrBytes instanceof Uint8Array) {
    if (pathOrBytes.byteLength > maxBytes) throw new DocumentLoaderError("too_large", format);
    bytes = pathOrBytes;
  } else throw new TypeError("Expected a path or a Uint8Array");
  const source = named ?? (typeof pathOrBytes === "string" ? pathOrBytes : undefined);
  return { bytes, maxBytes, maxChars, source };
}

/**
 * Load a text PDF: one document per page that has text, with `metadata.page` (1-based) and `metadata.totalPages`.
 * Image-only pages yield no document, so `page` can skip numbers. Text comes from the content stream's text
 * operators in the producer's order (no OCR, no layout analysis); a scanned or font-garbled PDF is refused.
 */
export async function loadPdf(pathOrBytes: string | Uint8Array, options: BinaryDocumentOptions = {}): Promise<LoadedDocument[]> {
  const { bytes, maxBytes, maxChars, source } = await binaryInput(pathOrBytes, options, "pdf", PDF_DOCUMENT_MAX_SOURCE_BYTES, PDF_DOCUMENT_MAX_EXTRACTED_CHARS);
  let parsed: ReturnType<typeof PDF_READER.parse>;
  try {
    parsed = (maxBytes === PDF_DOCUMENT_MAX_SOURCE_BYTES ? PDF_READER : pdfConnector({ maxSourceBytes: maxBytes }))
      .parse({ uri: "document.pdf", filename: "document.pdf", mediaType: "application/pdf", bytes });
  } catch (error) {
    // The extractor's text budget names itself in the error details; more text than it allows is too large, not unreadable.
    const details = error instanceof MemoryIngestError ? error.details : undefined;
    if (details !== undefined && (Object.hasOwn(details, "maxExtractedChars") || Object.hasOwn(details, "maxDecodedWorkChars"))) {
      throw new DocumentLoaderError("too_large", "pdf");
    }
    failWith("pdf", error);
  }
  let totalPages = 0;
  for (const segment of parsed.segments) if (segment.unit.type === "page" && segment.unit.ordinal > totalPages) totalPages = segment.unit.ordinal;
  for (const dropped of parsed.dropped) {
    const match = /^page\s+(\d+)$/iu.exec(dropped.sample.trim());
    if (match !== null && Number(match[1]) > totalPages) totalPages = Number(match[1]);
  }
  const docs = parsed.segments.filter((segment) => segment.unit.type === "page")
    .map((segment) => ({ pageContent: segment.text, metadata: { ...provenance(source), page: segment.unit.ordinal, totalPages } }));
  return capChars(docs, maxChars, "pdf");
}

/** The end tag of a `<title>`: ASCII letters in any case, since lowercasing can change a string's length. */
const TITLE_END = /<\/[Tt][Ii][Tt][Ll][Ee](?=[\s/>])/g;

/**
 * `html` with every `<title>...</title>` element removed: the title is metadata, not page text. One pass of
 * {@link htmlTagScanner} over the original string finds each start tag named exactly `title` (in any letter case),
 * so `<titlebar>` and `<title-card>` keep their text. Title text is raw text, where a `<` starts no tag, so the
 * element ends at the first `</title` after it; an unclosed `<title>` removes nothing.
 */
function withoutTitles(html: string): string {
  let out = "", cursor = 0;
  const nextTag = htmlTagScanner(html);
  for (let tag = nextTag(); tag !== null; tag = nextTag()) {
    if (tag.index < cursor || tag.closing || tag.name.toLowerCase() !== "title") continue;
    TITLE_END.lastIndex = tag.end;
    const close = TITLE_END.exec(html);
    const end = close === null ? -1 : html.indexOf(">", close.index);
    if (end === -1) break;
    out += html.slice(cursor, tag.index);
    cursor = end + 1;
  }
  return out + html.slice(cursor);
}

/**
 * For each table row readHtmlNodes reads, in order: whether it opened inside `<thead>`, the table it belongs to
 * (a number per `<table>`, 0 outside any table) and each cell's tag.
 */
interface RowShape { readonly inHead: boolean; readonly table: number; readonly cells: readonly string[] }

/**
 * One pass of {@link htmlTagScanner} over `html`. It reports the tags readHtmlNodes (@omega/memory, connector-html.ts)
 * tokenizes, in the same order, with quoted attribute values (which may hold "<" or ">") kept inside their tag, so
 * the rows and cells here line up with the row nodes:
 * a row opens at `<tr>`, a cell ends at `</td>` or `</th>` and the row's last cell at the row's end. A cell's tag
 * is the last `<td>`/`<th>` opened in it (else the end tag's name). `<thead>` opens the head region; `</thead>`,
 * `<tbody>`, `<tfoot>` and `</table>` end it (the `</thead>` end tag may be omitted). A table nested in a cell has
 * its own number and region: its `</table>` restores the enclosing table's.
 */
function tableRowShapes(html: string): RowShape[] {
  const rows: RowShape[] = [];
  let inHead = false, table = 0, tables = 0;
  const enclosing: { readonly inHead: boolean; readonly table: number }[] = [];
  let row: { inHead: boolean; table: number; cells: string[]; opened: string | undefined } | undefined;
  const closeRow = (): void => {
    if (row === undefined) return;
    row.cells.push(row.opened ?? "");
    rows.push({ inHead: row.inHead, table: row.table, cells: row.cells });
    row = undefined;
  };
  const nextTag = htmlTagScanner(html);
  for (let tag = nextTag(); tag !== null; tag = nextTag()) {
    const closing = tag.closing;
    const name = tag.name.toLowerCase();
    if (name === "thead") inHead = !closing;
    else if ((name === "tbody" || name === "tfoot") && !closing) inHead = false;
    else if (name === "table") {
      if (closing) {
        const outer = enclosing.pop();
        inHead = outer?.inHead ?? false;
        table = outer?.table ?? 0;
      } else {
        enclosing.push({ inHead, table });
        inHead = false;
        table = tables += 1;
      }
    }
    else if (name === "tr") {
      closeRow();
      if (!closing) row = { inHead, table, cells: [], opened: undefined };
    } else if ((name === "td" || name === "th") && row !== undefined) {
      if (closing) { row.cells.push(row.opened ?? name); row.opened = undefined; }
      else row.opened = name;
    }
  }
  closeRow();
  return rows;
}

/**
 * The main text of an HTML page: each heading starts a block with its own text as the first line, blocks are
 * separated by a blank line, a table row reads `header: value` under its own table's header row (a `<thead>` row
 * with text, or one whose non-empty cells are all `<th>`) and `cell | cell` without one. A header row that a later
 * header row of its table replaces before any row is read under it stays in the text as `cell | cell`. Short blocks
 * are kept, whatever their length.
 */
function htmlMainText(html: string): { text: string; title: string | undefined } {
  const sanitized = sanitizeHtml(html);
  const blocks: string[][] = [[]];
  // The current header row of each table, and the line kept free for it in case it is replaced unused.
  const headers = new Map<number, { readonly cells: readonly string[]; readonly block: string[]; readonly line: number; used: boolean }>();
  const body = withoutTitles(sanitized.html);
  const shapes = tableRowShapes(body);
  let rowIndex = 0;
  for (const node of readHtmlNodes(body)) {
    if (node.kind === "heading") {
      blocks.push(node.text === "" ? [] : [node.text]);
      headers.clear();
    } else if (node.kind === "text") blocks[blocks.length - 1]!.push(node.text);
    else if (node.kind === "row") {
      // A header row (in <thead>, or <th> cells only) names the columns of the rows after it in the same table; a
      // row with no text never does. A row with both <th> and <td> cells (a key/value table, a row header) is data,
      // even when its <td> is empty; only an empty corner <td> before the column names is allowed. A row with no
      // header to read it by is its cells joined by " | ". A header row replaced by the next one of its table before
      // any row was read under it is written that way too, in its own place, so an earlier head row is not lost.
      const shape = shapes[rowIndex++];
      const filled = node.cells.flatMap((cell, index) => (cell === "" ? [] : [index]));
      const headerCells = shape !== undefined && filled.every((index) => shape.cells[index] === "th")
        && shape.cells.every((tag, index) => tag !== "td" || (index === 0 && node.cells[0] === ""));
      const block = blocks[blocks.length - 1]!;
      if (shape !== undefined && filled.length > 0 && (shape.inHead || headerCells)) {
        const replaced = headers.get(shape.table);
        if (replaced !== undefined && !replaced.used) replaced.block[replaced.line] = replaced.cells.filter((cell) => cell !== "").join(" | ");
        headers.set(shape.table, { cells: node.cells, block, line: block.push("") - 1, used: false });
        continue;
      }
      const header = shape === undefined ? undefined : headers.get(shape.table);
      const row = header === undefined ? node.cells.filter((cell) => cell !== "").join(" | ") : renderRow(header.cells, node.cells);
      if (row === "") continue;
      if (header !== undefined) header.used = true;
      block.push(row);
    }
  }
  const text = blocks.map((block) => block.filter((line) => line !== "")).filter((block) => block.length > 0)
    .map((block) => block.join("\n")).join("\n\n");
  if (text.trim() === "") throw new DocumentLoaderError("empty", "html");
  return { text, title: sanitized.title };
}

/**
 * Load an HTML page as one document: the main text with navigation, headers, footers, scripts and other page
 * chrome removed, headings kept as their own lines, and table rows as `header: value` lines under their own table's
 * header row or `cell | cell` lines without one. `metadata.title` is the `<title>`, when the page has one.
 */
export function loadHtml(html: string, options: HtmlDocumentOptions = {}): LoadedDocument[] {
  assertText(html);
  const source = stringOption(options, "source") ?? stringOption(options, "url");
  const maxBytes = limitOption(options, "maxBytes", DEFAULT_HTML_MAX_BYTES);
  const maxChars = limitOption(options, "maxChars", DEFAULT_MAX_CHARS);
  if (html.length > maxBytes || Buffer.byteLength(html, "utf8") > maxBytes) throw new DocumentLoaderError("too_large", "html");
  let pageContent: string, title: string | undefined;
  try {
    ({ text: pageContent, title } = htmlMainText(html));
  } catch (error) { failWith("html", error); }
  return capChars([{ pageContent, metadata: { ...provenance(source), ...(title === undefined || title === "" ? {} : { title }) } }], maxChars, "html");
}

/** `url` when it is an absolute http(s) URL, else undefined. The string is returned as given, not rewritten. */
function httpUrl(url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  try {
    const { protocol } = new URL(url);
    return protocol === "http:" || protocol === "https:" ? url : undefined;
  } catch { return undefined; }
}
function webUrl(url: unknown): string {
  const checked = httpUrl(url);
  if (checked === undefined) throw new DocumentLoaderError("unsupported_url", "web");
  return checked;
}
/**
 * Decode a body: a byte-order mark decides first, then the charset its content type names; an unknown or missing
 * charset reads as UTF-8.
 */
function decodeBody(bytes: Uint8Array, contentType: string | null): string {
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? "utf-8"
    : bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : undefined;
  if (bom !== undefined) return new TextDecoder(bom).decode(bytes);
  const charset = /;\s*charset\s*=\s*"?([^";\s]+)"?/iu.exec(contentType ?? "")?.[1];
  let decoder: TextDecoder | undefined;
  if (charset !== undefined) {
    try { decoder = new TextDecoder(charset); } catch { /* an unknown label falls back to UTF-8 */ }
  }
  return (decoder ?? new TextDecoder()).decode(bytes);
}

/** The transport limits every web request runs under; the crawler calls this for robots.txt too. */
function boundedFetch(options: object): (url: string) => Promise<{ url: string; status: number; contentType?: string; body: string }> {
  const injected = field(options, "fetch");
  if (injected !== undefined && typeof injected !== "function") throw new TypeError("fetch must be a function");
  const isDefaultTransport = injected === undefined;
  const transport = (injected ?? globalThis.fetch) as WebPageFetch;
  const timeoutMs = limitOption(options, "timeoutMs", DEFAULT_WEB_TIMEOUT_MS);
  const maxBytes = limitOption(options, "maxBytes", DEFAULT_WEB_MAX_BYTES);
  const userAgent = stringOption(options, "userAgent") ?? DEFAULT_USER_AGENT;
  return async (url) => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The deadline also settles a transport or body stream that ignores the abort signal.
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new DocumentLoaderError("timeout", "web")); }, timeoutMs);
    });
    deadline.catch(() => undefined);
    let pending: Promise<WebPageResponse> | undefined;
    try {
      let currentUrl = url;
      let response!: WebPageResponse;
      for (let hop = 0; ; hop += 1) {
        const checked = await Promise.race([
          assertPublicHttpUrl(currentUrl, { resolveDns: isDefaultTransport }),
          deadline
        ]);
        pending = transport(currentUrl, {
          signal: controller.signal,
          redirect: "manual" as "follow",
          headers: { "user-agent": userAgent, accept: "text/html,application/xhtml+xml" }
        });
        response = await Promise.race([pending, deadline]);
        const nextUrl = redirectTargetOf(response.status, response.headers, checked);
        if (nextUrl !== undefined) {
          response.body?.cancel().catch(() => undefined);
          if (hop >= PUBLIC_URL_MAX_REDIRECTS) throw new DocumentLoaderError("fetch_failed", "web", response.status);
          currentUrl = nextUrl;
          continue;
        }
        break;
      }
      const landedUrl = response.url === "" ? currentUrl : response.url;
      if (landedUrl !== currentUrl) assertPublicHttpUrlSync(landedUrl);
      const chunks: Uint8Array[] = []; let total = 0;
      const reader = response.body?.getReader();
      if (reader !== undefined) {
        try {
          while (true) {
            const { done, value } = await Promise.race([reader.read(), deadline]);
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) throw new DocumentLoaderError("too_large", "web");
            chunks.push(value);
          }
        } finally { reader.cancel().catch(() => undefined); }
      }
      const contentType = response.headers.get("content-type");
      return { url: landedUrl, status: response.status, ...(contentType === null ? {} : { contentType }),
        body: decodeBody(Buffer.concat(chunks), contentType) };
    } catch (error) {
      // A response that arrives after the deadline is not read; its body is cancelled so the transport can let it go.
      if (controller.signal.aborted && pending !== undefined) {
        pending.then((late) => { late.body?.cancel().catch(() => undefined); }, () => undefined);
      }
      if (error instanceof PublicUrlRefusedError) {
        throw new DocumentLoaderError(error.reason === "dns" ? "fetch_failed" : "unsupported_url", "web");
      }
      if (error instanceof DocumentLoaderError) throw error;
      throw new DocumentLoaderError(controller.signal.aborted ? "timeout" : "fetch_failed", "web");
    } finally { clearTimeout(timer); }
  };
}

function isHtmlType(contentType: string | undefined, body: string): boolean {
  const type = contentType?.split(";")[0]?.trim().toLowerCase();
  return type === undefined ? /<!doctype\s+html|<html\b|<body\b/iu.test(body.slice(0, 2048)) : type === "text/html" || type === "application/xhtml+xml";
}
function pageDocument(html: string, url: string, maxChars: number): LoadedDocument[] {
  try { return loadHtml(html, { url, maxBytes: Number.MAX_SAFE_INTEGER, maxChars }); } catch (error) {
    if (error instanceof DocumentLoaderError && error.format === "html") throw new DocumentLoaderError(error.code, "web");
    throw error;
  }
}

/**
 * Fetch one web page and load it with {@link loadHtml}; `metadata.source` is the URL that answered (after redirects).
 * Only absolute http(s) URLs are fetched, exactly as given, and the body is decoded with the response's charset
 * (UTF-8 when it names none). Private and loopback addresses are not refused here: give an untrusted URL a `fetch`
 * that refuses them.
 */
export async function loadWebPage(url: string, options: WebPageOptions = {}): Promise<LoadedDocument[]> {
  const target = webUrl(url);
  const maxChars = limitOption(options, "maxChars", DEFAULT_MAX_CHARS);
  const response = await boundedFetch(options)(target);
  if (response.status < 200 || response.status >= 300) throw new DocumentLoaderError("fetch_failed", "web", response.status);
  if (!isHtmlType(response.contentType, response.body)) throw new DocumentLoaderError("unsupported_content", "web");
  return pageDocument(response.body, httpUrl(response.url) ?? target, maxChars);
}

/** Load several web pages one after another, in the order given, with {@link loadWebPage}; the first failure rejects. */
export async function loadWebPages(urls: readonly string[], options: WebPageOptions = {}): Promise<LoadedDocument[]> {
  if (!Array.isArray(urls)) throw new TypeError("urls must be an array");
  const docs: LoadedDocument[] = [];
  for (let index = 0; index < urls.length; index++) {
    if (!Object.hasOwn(urls, index)) throw new TypeError("urls must contain own entries");
    docs.push(...await loadWebPage(urls[index]!, options));
  }
  return docs;
}

/**
 * Whether a start URL that redirected to `landed` stays on its own site: the same host once a leading `www.` is
 * dropped, the same port (an upgrade from `http:` on 80 to `https:` on 443 included), and never a downgrade to `http:`.
 */
function sameSite(given: URL, landed: URL): boolean {
  const bare = (host: string) => host.toLowerCase().replace(/^www\./u, "");
  const port = (url: URL) => url.port === "" ? (url.protocol === "https:" ? "443" : "80") : url.port;
  if (bare(given.hostname) !== bare(landed.hostname)) return false;
  if (given.protocol === "https:" && landed.protocol === "http:") return false;
  return port(given) === port(landed) || (given.protocol === "http:" && landed.protocol === "https:" && port(given) === "80" && port(landed) === "443");
}

/**
 * Crawl a site breadth-first from `startUrl` and load each HTML page with {@link loadHtml}, adding `metadata.depth`.
 * It keeps at most `maxPages` pages, follows links to `maxDepth`, stays on the start URL's origin by default and
 * honours robots.txt (a `Crawl-delay` is capped at `maxDelayMs`). The start URL is fetched as given. When it
 * redirects off the crawl's scope to the same site (same port, `http:` upgraded to `https:`, or `www.` added or
 * dropped), the crawl starts again from where it landed, with the scope taken from that URL. A start URL that
 * redirects anywhere else, to plain `http:` from `https:`, or outside an explicit `allowHosts`, rejects with
 * `fetch_failed`. A later page that redirects off the scope, fails, is not HTML, has no text or is
 * over `maxChars` is skipped. Links found on pages are fetched in normalized form (fragment and tracking
 * parameters dropped, query sorted). Every request runs under the transport limits of {@link loadWebPage};
 * `maxChars` applies to each page.
 */
export async function crawlWebSite(startUrl: string, options: WebCrawlOptions = {}): Promise<LoadedDocument[]> {
  const given = webUrl(startUrl);
  const maxChars = limitOption(options, "maxChars", DEFAULT_MAX_CHARS);
  const sameOrigin = boolOption(options, "sameOrigin", true);
  const hosts = field(options, "allowHosts");
  if (hosts !== undefined && (!Array.isArray(hosts) || !hosts.every((host, index) => Object.hasOwn(hosts, index) && typeof host === "string"))) {
    throw new TypeError("allowHosts must contain own host names");
  }
  const fetchAny = boundedFetch(options);
  const maxPages = limitOption(options, "maxPages", DEFAULT_CRAWL_PAGES);
  const maxDepth = field(options, "maxDepth") === 0 ? 0 : limitOption(options, "maxDepth", DEFAULT_CRAWL_DEPTH);
  const delayMs = field(options, "delayMs") === 0 ? 0 : limitOption(options, "delayMs", DEFAULT_CRAWL_DELAY);
  const respectRobots = boolOption(options, "respectRobots", true);
  const userAgent = stringOption(options, "userAgent") ?? DEFAULT_USER_AGENT;
  const maxDelayMs = limitOption(options, "maxDelayMs", DEFAULT_CRAWL_MAX_DELAY);

  /** One crawl from `seed`; `landed` is set when the seed itself redirected off this crawl's scope. */
  const crawlFrom = async (seed: string): Promise<{ docs: LoadedDocument[]; landed?: string }> => {
    const origin = new URL(seed).origin;
    const allowed = sameOrigin ? undefined : new Set((hosts as string[] | undefined ?? [new URL(seed).host]).map((host) => host.toLowerCase()));
    const inScope = (url: string) => {
      try {
        const parsed = new URL(url);
        return allowed === undefined ? parsed.origin === origin : allowed.has(parsed.host.toLowerCase());
      } catch { return false; }
    };
    // The crawler queues the seed in normalized form; that request goes out as the caller wrote it.
    const seedKey = normalizeCrawlUrl(seed);
    let landed: string | undefined;
    // A redirect is followed, so the answering URL is checked again: a page off the crawl's scope is skipped.
    const fetchPage = async (url: string) => {
      const response = await fetchAny(url === seedKey ? seed : url);
      if (!inScope(response.url)) {
        if (url === seedKey) landed = response.url;
        throw new Error("redirected outside the crawl scope");
      }
      return response;
    };
    const escaped = origin.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    // Every option the crawler reads is an own property of a prototype-free object, so nothing is inherited.
    const crawlOptions: Parameters<typeof crawlMemorySite>[0] = Object.assign(Object.create(null) as object, {
      seeds: [seed],
      fetch: fetchPage,
      maxPages,
      maxDepth,
      delayMs,
      respectRobots,
      userAgent,
      sleep: (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, Math.min(ms, maxDelayMs)); }),
      include: sameOrigin ? [new RegExp(`^${escaped}/`, "u")] : [],
      exclude: [],
      allowHosts: sameOrigin || hosts === undefined ? [] : [...hosts as string[]]
    });
    let crawled: Awaited<ReturnType<typeof crawlMemorySite>>;
    try {
      crawled = await crawlMemorySite(crawlOptions);
    } catch (error) { failWith("web", error); }
    const docs: LoadedDocument[] = [];
    for (const page of crawled.pages) {
      if (!inScope(page.url)) continue;
      try {
        for (const doc of pageDocument(page.html, page.url, maxChars)) docs.push({ pageContent: doc.pageContent, metadata: { ...doc.metadata, depth: page.depth } });
      } catch (error) {
        // A page with no text, too much text or unreadable markup is skipped, as a failed request is.
        if (!(error instanceof DocumentLoaderError)) throw error;
      }
    }
    return landed === undefined ? { docs } : { docs, landed };
  };

  const first = await crawlFrom(given);
  if (first.landed === undefined) return first.docs;
  const landed = httpUrl(first.landed);
  // With explicit allowHosts the caller fixed the scope: a start URL that lands outside it is refused, not re-scoped.
  const listed = !sameOrigin && hosts !== undefined;
  if (landed === undefined || listed || !sameSite(new URL(given), new URL(landed))) throw new DocumentLoaderError("fetch_failed", "web");
  const second = await crawlFrom(landed);
  if (second.landed !== undefined) throw new DocumentLoaderError("fetch_failed", "web");
  return second.docs;
}

function docxText(bytes: Uint8Array): string {
  try {
    const label = { tool: "document_loader", format: "DOCX", mainPart: "document" } as const;
    const office = openOfficePackage(bytes, label, { entryLimits: "read" });
    if (WORD_MAIN_CONTENT_TYPES.has(office.mainContentType)) return extractDocxText(office, label).text;
  } catch (error) { failWith("docx", error); }
  throw new DocumentLoaderError("unreadable", "docx");
}

/**
 * Load a Word document (.docx) as one document: the body in reading order, one line per paragraph, with `#`
 * headings, list numbers and `|` table rows; footnotes, comments, headers and footers follow under `[...]` lines.
 */
export async function loadDocx(pathOrBytes: string | Uint8Array, options: BinaryDocumentOptions = {}): Promise<LoadedDocument[]> {
  const { bytes, maxChars, source } = await binaryInput(pathOrBytes, options, "docx", OFFICE_DOCUMENT_MAX_SOURCE_BYTES);
  const text = docxText(bytes);
  if (text.length > maxChars * 2) throw new DocumentLoaderError("too_large", "docx");
  return capChars([{ pageContent: normalizeDocumentText(text).trimEnd(), metadata: provenance(source) }], maxChars, "docx");
}

/**
 * Load a PowerPoint deck (.pptx): one document per slide in presentation order, with `metadata.slide` (1-based),
 * `metadata.totalSlides` and `metadata.hidden: true` for a hidden slide. A slide's speaker notes follow its text
 * under a `[notes]` line.
 */
export async function loadPptx(pathOrBytes: string | Uint8Array, options: BinaryDocumentOptions = {}): Promise<LoadedDocument[]> {
  const { bytes, maxChars, source } = await binaryInput(pathOrBytes, options, "pptx", OFFICE_DOCUMENT_MAX_SOURCE_BYTES);
  const slides = pptxSlides(bytes, maxChars);
  return capChars(slides.flatMap(({ slide, total, hidden, text }) => text === undefined ? [] : [{
    pageContent: text,
    metadata: { ...provenance(source), slide, totalSlides: total, ...(hidden ? { hidden: true } : {}) }
  }]), maxChars, "pptx");
}

const PRESENTATION_PART_MAX_BYTES = 8 * 1024 * 1024;
/** Presentation XML scanned across all slides; a deck over it is refused rather than re-read slide by slide. */
const PPTX_SCAN_BUDGET_BYTES = 256 * 1024 * 1024;
/** The namespaces the deck extractor (pptx-text.ts) reads `p:sldId` and its `r:id` in. */
const PRESENTATION_NAMESPACES: ReadonlySet<string> = new Set([
  "http://schemas.openxmlformats.org/presentationml/2006/main",
  "http://purl.oclc.org/ooxml/presentationml/main"
]);
const RELATIONSHIP_NAMESPACES = [
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
  "http://purl.oclc.org/ooxml/officeDocument/relationships"
] as const;

/**
 * The relationship id of each slide the presentation part lists, in order, read as the deck extractor reads them:
 * one pass of the bounded XML scanner, which skips comments.
 */
function slideRelationshipIds(xml: Uint8Array, tool: string): string[] {
  const ids: string[] = [];
  scanNamespacedXml(xml, {
    start(element, attributes) {
      if (!PRESENTATION_NAMESPACES.has(element.namespace) || element.local !== "sldId") return;
      const id = RELATIONSHIP_NAMESPACES.map((namespace) => namespacedAttribute(attributes, namespace, "id"))
        .find((value) => value !== undefined);
      if (id !== undefined) ids.push(id);
    }
  }, tool);
  return ids;
}

/** A presentation part that lists only the slide with relationship id `id`. */
function singleSlidePresentation(id: string): Uint8Array {
  const value = id.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/"/gu, "&quot;");
  return new TextEncoder().encode(`<p:presentation xmlns:p="${[...PRESENTATION_NAMESPACES][0]!}" xmlns:r="${RELATIONSHIP_NAMESPACES[0]}">`
    + `<p:sldIdLst><p:sldId id="256" r:id="${value}"/></p:sldIdLst></p:presentation>`);
}

/**
 * Each slide's text, read by the deck extractor one slide at a time: it is shown a presentation part that lists only
 * that slide, so slide text can never be mistaken for another slide's heading. `text` is undefined for a slide whose
 * part is missing.
 */
function pptxSlides(bytes: Uint8Array, maxChars: number): { slide: number; total: number; hidden: boolean; text: string | undefined }[] {
  const label = { tool: "document_loader", format: "PPTX", mainPart: "presentation" } as const;
  try {
    const office = openOfficePackage(bytes, label, { entryLimits: "read" });
    if (!PRESENTATION_MAIN_CONTENT_TYPES.has(office.mainContentType)) throw new DocumentLoaderError("unreadable", "pptx");
    const whole = extractPptxText(office, label).text;
    if (whole.length > maxChars * 2) throw new DocumentLoaderError("too_large", "pptx");
    const first = /^\[slide 1 of (\d+)/u.exec(whole);
    if (first === null) throw new DocumentLoaderError("empty", "pptx");
    const total = Number(first[1]);
    const main = office.archive.readRequired(office.mainPart, PRESENTATION_PART_MAX_BYTES);
    const ids = slideRelationshipIds(main, label.tool);
    if (ids.length !== total) throw new DocumentLoaderError("unreadable", "pptx");
    if (total * main.byteLength > PPTX_SCAN_BUDGET_BYTES) throw new DocumentLoaderError("too_large", "pptx");
    return ids.map((id, index) => {
      const only = singleSlidePresentation(id);
      const archive = {
        has: (name: string) => office.archive.has(name),
        readRequired: (name: string, max: number) => (name === office.mainPart ? only : office.archive.readRequired(name, max))
      } as unknown as typeof office.archive;
      const lines = normalizeDocumentText(extractPptxText({ ...office, archive }, label).text).split("\n");
      const heading = /^\[slide 1 of 1(, hidden)?\](.*)$/u.exec(lines[0] ?? "");
      if (heading === null) throw new DocumentLoaderError("unreadable", "pptx");
      // Text after the heading is the extractor's note that the slide part is missing, not slide content.
      const text = heading[2]!.trim() === "" ? lines.slice(1).join("\n").trim() : undefined;
      return { slide: index + 1, total, hidden: heading[1] !== undefined, text };
    });
  } catch (error) { failWith("pptx", error); }
}

const BINARY_LOADERS: Readonly<Record<string, (path: string, options: DocumentLoaderOptions) => Promise<LoadedDocument[]>>> = {
  ".pdf": (path, options) => loadPdf(path, forwardLimits(path, options)),
  ".docx": (path, options) => loadDocx(path, forwardLimits(path, options)),
  ".pptx": (path, options) => loadPptx(path, forwardLimits(path, options)),
  ".html": loadHtmlFile,
  ".htm": loadHtmlFile
};
function forwardLimits(path: string, options: DocumentLoaderOptions): BinaryDocumentOptions {
  const maxBytes = field(options, "maxBytes");
  return { source: stringOption(options, "source") ?? path, ...(maxBytes === undefined ? {} : { maxBytes: maxBytes as number }) };
}
async function loadHtmlFile(path: string, options: DocumentLoaderOptions): Promise<LoadedDocument[]> {
  const encoding = stringOption(options, "encoding") ?? "utf8";
  if (!Buffer.isEncoding(encoding)) throw new Error("Invalid encoding");
  const bytes = await readRegularFile(path, limitOption(options, "maxBytes", DEFAULT_HTML_MAX_BYTES), "html");
  return loadHtml(Buffer.from(bytes).toString(encoding), { source: stringOption(options, "source") ?? path, maxBytes: Number.MAX_SAFE_INTEGER });
}
