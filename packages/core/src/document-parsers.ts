import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { loadPdf, type LoadedDocument } from "./document-loaders.js";
import { nativeRequestSignal, untilAborted } from "./native-provider-support.js";
import { ownField, setOwn } from "./own-fields.js";
import { promiseWithAbort } from "./streaming-abort.js";
import type { ContentPart, ModelProvider, ModelRequest, ModelUsage } from "./types.js";
import { isPathSegment } from "./path-segment.js";

/** Media types the parsers accept, by lower-case file extension. */
export const DOCUMENT_PARSER_MEDIA_TYPES: Readonly<Record<string, string>> = Object.freeze({
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".tif": "image/tiff",
  ".tiff": "image/tiff"
});

/** The prompt {@link visionOcrParser} sends by default: verbatim transcription as page-keyed JSON. */
export const VISION_OCR_PROMPT =
  "Transcribe all text in the attached document verbatim, in reading order, one entry per page. " +
  "Do not summarize, translate or correct it. Reply with JSON only, in the form " +
  "{\"pages\":[{\"page\":1,\"text\":\"...\"}]}, using 1-based page numbers. Use an empty string for a page without text.";

/** One document handed to a {@link DocumentParser}. */
export interface DocumentParserInput {
  /** The file's bytes. */
  bytes: Uint8Array;
  /** The media type, one of the values of {@link DOCUMENT_PARSER_MEDIA_TYPES}. */
  mimeType: string;
  /** A file name sent with the upload, when the parser needs one. */
  filename?: string;
  /** `metadata.source` of the returned documents. */
  source?: string;
}

/** Turns a scanned or image document into text. Every parser in this module implements it. */
export interface DocumentParser {
  /** The parser's name, also written to `metadata.parser`. */
  readonly name: string;
  /**
   * Parse one document. Returns one document per page in page order, with `metadata` of `source` (when
   * given), `page` (1-based), `totalPages` and `parser`. Pages without text are dropped.
   */
  parse(input: DocumentParserInput, options?: { signal?: AbortSignal }): Promise<LoadedDocument[]>;
}

/** Why a parse failed. */
export type DocumentParseErrorCode =
  | "invalid_option" | "unsupported_type" | "model_unsupported" | "too_large" | "model_failed"
  | "invalid_output" | "fetch_failed" | "timeout" | "job_failed" | "aborted";

/** Which parser raised a {@link DocumentParseError}. `file` is {@link parseDocumentFile}'s own checks. */
export type DocumentParserName = "vision-ocr" | "llamaparse" | "azure-document-intelligence" | "file";

const PARSE_MESSAGES: Record<DocumentParseErrorCode, string> = {
  invalid_option: "an option or input is missing or out of range",
  unsupported_type: "the media type is not supported by this parser",
  model_unsupported: "the model does not accept this kind of input",
  too_large: "the input, the model reply or a response is over its size limit",
  model_failed: "the model call failed",
  invalid_output: "the reply did not have the expected shape",
  fetch_failed: "the request failed or returned a non-2xx status",
  timeout: "the operation did not finish in time",
  job_failed: "the hosted job did not complete",
  aborted: "the operation was aborted"
};

/**
 * A parse was refused or failed. The message is fixed per `code` and leaves out document text, a model
 * reply, a response body, a URL, a key, a job id and a path; `status` is set for a non-2xx HTTP status.
 */
export class DocumentParseError extends Error {
  /** Why the parse failed. */
  readonly code: DocumentParseErrorCode;
  /** The parser that failed. */
  readonly parser: DocumentParserName;
  /** The HTTP status, for a `fetch_failed` response. */
  readonly status?: number;

  /** Create a payload-free error. */
  constructor(code: DocumentParseErrorCode, parser: DocumentParserName, status?: number) {
    super(`${parser}: ${PARSE_MESSAGES[code]}${status === undefined ? "" : ` (HTTP ${status})`}`);
    this.name = "DocumentParseError";
    this.code = code;
    this.parser = parser;
    if (status !== undefined) setOwn(this, "status", status);
  }
}

const MIB = 1024 * 1024;
const MAX_TIMER = 2 ** 31 - 1;
const ALLOWED_TYPES: ReadonlySet<string> = new Set(Object.values(DOCUMENT_PARSER_MEDIA_TYPES));
const AZURE_TYPES: ReadonlySet<string> = new Set(["application/pdf", "image/png", "image/jpeg", "image/tiff"]);
// Vision models take these as `file` or `image` parts; TIFF is refused before any call.
const VISION_TYPES: ReadonlySet<string> = new Set(["application/pdf", "image/png", "image/jpeg", "image/webp", "image/gif"]);

// Option reads belong to the record itself: an inherited value is ignored.
function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}

// Dependency objects (a Response, its body and headers, a model provider) expose members through their class.
function member(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" ? ownField(value, key) : undefined;
}

function invalid(parser: DocumentParserName): never {
  throw new DocumentParseError("invalid_option", parser);
}

function intOption(options: object, key: string, fallback: number, min: number, max: number, parser: DocumentParserName): number {
  const value = field(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) return invalid(parser);
  return value;
}

function stringOption(options: object, key: string, parser: DocumentParserName, required: boolean, max = 4000): string | undefined {
  const value = field(options, key);
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string" || value.trim() === "" || value.length > max) return invalid(parser);
  return value;
}

function functionOption<T>(options: object, key: string, parser: DocumentParserName): T | undefined {
  const value = field(options, key);
  if (value === undefined) return undefined;
  if (typeof value !== "function") return invalid(parser);
  return value as T;
}

function checkAbort(signal: AbortSignal | undefined, parser: DocumentParserName): void {
  if (signal?.aborted) throw new DocumentParseError("aborted", parser);
}

function readSignal(options: unknown, parser: DocumentParserName): AbortSignal | undefined {
  const signal = field(options, "signal");
  if (signal === undefined) return undefined;
  if (!(signal instanceof AbortSignal)) return invalid(parser);
  return signal;
}

interface InputChecks { readonly parser: DocumentParserName; readonly maxBytes: number; readonly types: ReadonlySet<string> }

function checkInput(input: DocumentParserInput, checks: InputChecks): { bytes: Uint8Array; mimeType: string; filename?: string; source?: string } {
  const { parser } = checks;
  const bytes = field(input, "bytes"), mimeType = field(input, "mimeType"), filename = field(input, "filename"), source = field(input, "source");
  if (!(bytes instanceof Uint8Array) || typeof mimeType !== "string") return invalid(parser);
  if ((filename !== undefined && typeof filename !== "string") || (source !== undefined && typeof source !== "string")) return invalid(parser);
  if (!checks.types.has(mimeType)) throw new DocumentParseError("unsupported_type", parser);
  if (bytes.byteLength > checks.maxBytes) throw new DocumentParseError("too_large", parser);
  return { bytes, mimeType, ...(filename === undefined ? {} : { filename }), ...(source === undefined ? {} : { source }) };
}

function pageDocument(text: string, source: string | undefined, page: number, totalPages: number, parser: string, extra: Record<string, unknown> = {}): LoadedDocument {
  return { pageContent: text, metadata: { ...(source === undefined ? {} : { source }), page, totalPages, parser, ...extra } };
}

// ---------------------------------------------------------------------------------------------------------
// Vision OCR

/** Options for {@link visionOcrParser}. All fields must be own data properties. */
export interface VisionOcrOptions {
  /** The model that reads the document; its `supports` must list `image` (`file` for a PDF). */
  model: ModelProvider;
  /** Model id placed on the request; defaults to the provider's `id`. */
  modelId?: string;
  /** Instruction sent with the document, 1 to 4,000 characters. Defaults to {@link VISION_OCR_PROMPT}. */
  prompt?: string;
  /** Largest input in bytes, at most 20 MiB (the default). */
  maxBytes?: number;
  /** Most pages accepted in the reply, 1 to 1,000. Defaults to 200. */
  maxPages?: number;
  /** Longest model reply in characters, checked before parsing. Defaults to 1,000,000. */
  maxOutputChars?: number;
  /** Deadline for the model call in milliseconds. Defaults to 120,000. */
  timeoutMs?: number;
  /** For a PDF, return its text layer without a model call when every page has text. Defaults to true; a non-boolean throws a `TypeError`. */
  textFirst?: boolean;
}

const VISION_PARSER = "vision-ocr";

function replyText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) throw new DocumentParseError("invalid_output", VISION_PARSER);
  let text = "";
  for (let i = 0; i < content.length; i++) {
    const part: unknown = Object.hasOwn(content, i) ? ownField(content, i) : undefined;
    if (part === null || typeof part !== "object") throw new DocumentParseError("invalid_output", VISION_PARSER);
    // Non-text parts (an event, a binary part) carry no transcription and are skipped.
    if (field(part, "type") !== "text") continue;
    const partText = field(part, "text");
    if (typeof partText !== "string") throw new DocumentParseError("invalid_output", VISION_PARSER);
    text += partText;
  }
  return text;
}

const OCR_USAGE_FIELDS = ["inputTokens", "outputTokens", "reasoningTokens", "totalTokens", "costUsd"] as const;

function ocrUsage(value: unknown): ModelUsage | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const usage: Record<string, number> = {};
  for (const key of OCR_USAGE_FIELDS) {
    const raw = field(value, key);
    if (raw !== undefined && (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0)) continue;
    if (raw !== undefined) usage[key] = raw;
  }
  return Object.keys(usage).length === 0 ? undefined : usage as ModelUsage;
}

// Drop one leading ``` fence line (with any language tag) and one trailing fence; no pattern matching.
function stripFence(reply: string): string {
  let text = reply.trim();
  if (!text.startsWith("```")) return text;
  const newline = text.indexOf("\n");
  text = newline < 0 ? "" : text.slice(newline + 1);
  text = text.trimEnd();
  if (text.endsWith("```")) text = text.slice(0, -3);
  return text.trim();
}

function ocrPages(reply: string, maxPages: number): { page: number; text: string }[] {
  let parsed: unknown;
  try { parsed = JSON.parse(stripFence(reply)); }
  catch { throw new DocumentParseError("invalid_output", VISION_PARSER); }
  const pages = field(parsed, "pages");
  if (!Array.isArray(pages) || pages.length > maxPages) throw new DocumentParseError("invalid_output", VISION_PARSER);
  const seen = new Set<number>();
  const result: { page: number; text: string }[] = [];
  for (let i = 0; i < pages.length; i++) {
    const entry: unknown = Object.hasOwn(pages, i) ? ownField(pages, i) : undefined;
    const page = field(entry, "page"), text = field(entry, "text");
    if (typeof page !== "number" || !Number.isSafeInteger(page) || page < 1 || page > maxPages || seen.has(page) || typeof text !== "string") {
      throw new DocumentParseError("invalid_output", VISION_PARSER);
    }
    seen.add(page);
    result.push({ page, text });
  }
  return result.sort((a, b) => a.page - b.page);
}

/**
 * Read scanned PDFs and images with a vision model. A PDF is first read for its text layer
 * (`textFirst`); only a PDF with no text on some page, or a PNG, JPEG, WebP or GIF image, is sent to the model, in one call.
 * The model must reply with `{"pages":[{"page":1,"text":"..."}]}`.
 */
export function visionOcrParser(options: VisionOcrOptions): DocumentParser {
  const model = field(options, "model");
  if (model === null || typeof model !== "object") return invalid(VISION_PARSER);
  const generate = ownField(model, "generate"), supports = ownField(model, "supports");
  if (typeof generate !== "function" || !Array.isArray(supports)) return invalid(VISION_PARSER);
  const modelId = stringOption(options, "modelId", VISION_PARSER, false, 200) ?? ownField(model, "id");
  if (typeof modelId !== "string" || modelId.trim() === "") return invalid(VISION_PARSER);
  const prompt = stringOption(options, "prompt", VISION_PARSER, false) ?? VISION_OCR_PROMPT;
  const maxBytes = intOption(options, "maxBytes", 20 * MIB, 1, 20 * MIB, VISION_PARSER);
  const maxPages = intOption(options, "maxPages", 200, 1, 1000, VISION_PARSER);
  const maxOutputChars = intOption(options, "maxOutputChars", 1_000_000, 1, 100_000_000, VISION_PARSER);
  const timeoutMs = intOption(options, "timeoutMs", 120_000, 1, MAX_TIMER, VISION_PARSER);
  const textFirst = field(options, "textFirst");
  if (textFirst !== undefined && textFirst !== true && textFirst !== false) throw new TypeError("visionOcrParser: textFirst must be true or false.");
  const useText = textFirst ?? true;
  const modalities = [...supports] as unknown[];

  return {
    name: VISION_PARSER,
    async parse(input, parseOptions) {
      const signal = readSignal(parseOptions, VISION_PARSER);
      const { bytes, mimeType, filename, source } = checkInput(input, { parser: VISION_PARSER, maxBytes, types: VISION_TYPES });
      checkAbort(signal, VISION_PARSER);
      const isPdf = mimeType === "application/pdf";
      if (isPdf && useText) {
        let layer: LoadedDocument[] | undefined;
        try { layer = await loadPdf(bytes, source === undefined ? {} : { source }); }
        catch { /* Any loader failure (a refused, scanned or malformed PDF) falls through to OCR. */ }
        checkAbort(signal, VISION_PARSER);
        const total = layer?.[0]?.metadata.totalPages;
        if (layer !== undefined && typeof total === "number" && layer.length > 0 && layer.length === total) {
          return layer.map(doc => pageDocument(doc.pageContent, source, doc.metadata.page as number, total, "text"));
        }
      }
      const kind = isPdf ? "file" : "image";
      if (!modalities.includes(kind)) throw new DocumentParseError("model_unsupported", VISION_PARSER);
      const part: ContentPart = { type: kind, data: Buffer.from(bytes).toString("base64"), mimeType, ...(filename === undefined ? {} : { filename }) };
      const requestSignal = nativeRequestSignal(signal, timeoutMs);
      const request: ModelRequest = {
        agent: { id: "omega-document-ocr", name: "Document OCR", instructions: "", model: modelId },
        messages: [{ role: "user", content: [{ type: "text", text: prompt }, part] }],
        tools: [],
        modalities: ["text", kind],
        ...(requestSignal === undefined ? {} : { signal: requestSignal })
      };
      let reply: string;
      let usage: ModelUsage | undefined;
      try {
        const work = new Promise<unknown>(resolve => { resolve(Reflect.apply(generate, model, [request])); });
        const response = await promiseWithAbort(work, requestSignal, () => new Error("aborted"));
        reply = replyText(field(response, "content"));
        usage = ocrUsage(field(response, "usage"));
      } catch (error) {
        if (error instanceof DocumentParseError) throw error;
        checkAbort(signal, VISION_PARSER);
        if (requestSignal?.aborted) throw new DocumentParseError("timeout", VISION_PARSER);
        throw new DocumentParseError("model_failed", VISION_PARSER);
      }
      if (reply.length > maxOutputChars) throw new DocumentParseError("too_large", VISION_PARSER);
      const pages = ocrPages(reply, maxPages);
      const totalPages = pages.reduce((most, entry) => Math.max(most, entry.page), 0);
      return pages.filter(entry => entry.text.trim() !== "").map(entry => pageDocument(
        entry.text,
        source,
        entry.page,
        totalPages,
        VISION_PARSER,
        usage === undefined ? {} : { usage }
      ));
    }
  };
}

// ---------------------------------------------------------------------------------------------------------
// Hosted adapters

interface HostedSettings {
  readonly parser: DocumentParserName;
  readonly timeoutMs: number;
  readonly pollIntervalMs: number;
  readonly maxPolls: number;
  readonly maxBytes: number;
  readonly maxResponseBytes: number;
  readonly send: typeof fetch;
  readonly receiver: unknown;
  readonly sleep: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
}

function defaultSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const onAbort = (): void => { clearTimeout(timer); reject(signal?.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function hostedSettings(options: object, parser: DocumentParserName, pollDefault: number, maxPollsDefault: number): HostedSettings {
  const customFetch = field(options, "fetch");
  if (customFetch !== undefined && typeof customFetch !== "function") return invalid(parser);
  const sleep = functionOption<HostedSettings["sleep"]>(options, "sleep", parser);
  return {
    parser,
    timeoutMs: intOption(options, "timeoutMs", 30_000, 1, MAX_TIMER, parser),
    pollIntervalMs: intOption(options, "pollIntervalMs", pollDefault, 0, 60_000, parser),
    maxPolls: intOption(options, "maxPolls", maxPollsDefault, 1, 10_000, parser),
    maxBytes: intOption(options, "maxBytes", 32 * MIB, 1, 32 * MIB, parser),
    maxResponseBytes: intOption(options, "maxResponseBytes", 16 * MIB, 1, 256 * MIB, parser),
    send: (customFetch ?? globalThis.fetch) as typeof fetch,
    receiver: customFetch === undefined ? globalThis : options,
    sleep: sleep === undefined ? defaultSleep : (ms, signal) => Reflect.apply(sleep, options, [ms, signal]) as Promise<void>
  };
}

function cancelBody(response: unknown): void {
  const body = member(response, "body");
  const cancel = body === undefined || body === null ? undefined : ownField(body, "cancel");
  if (typeof cancel === "function") {
    try { void Promise.resolve(Reflect.apply(cancel, body, [])).catch(() => {}); } catch { /* releasing the connection is best effort */ }
  }
}

/** Send one request; resolves to a 2xx response (or, with `accept`, that status) or throws a payload-free error. */
async function request(settings: HostedSettings, signal: AbortSignal | undefined, url: string, init: RequestInit, accept?: number): Promise<Response> {
  const { parser } = settings;
  checkAbort(signal, parser);
  const requestSignal = nativeRequestSignal(signal, settings.timeoutMs);
  let response: unknown;
  try {
    const work = Promise.resolve().then(() => Reflect.apply(settings.send, settings.receiver, [url, { ...init, redirect: "error", ...(requestSignal === undefined ? {} : { signal: requestSignal }) }]) as Promise<unknown>);
    response = await untilAborted(work, requestSignal);
  } catch {
    checkAbort(signal, parser);
    if (requestSignal?.aborted) throw new DocumentParseError("timeout", parser);
    throw new DocumentParseError("fetch_failed", parser);
  }
  const status = member(response, "status");
  const ok = accept === undefined ? member(response, "ok") === true : status === accept;
  if (!ok) {
    cancelBody(response);
    throw new DocumentParseError("fetch_failed", parser, typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined);
  }
  return response as Response;
}

/** Read a response body up to `cap` bytes, then parse it as JSON. */
async function readJson(settings: HostedSettings, signal: AbortSignal | undefined, response: Response): Promise<unknown> {
  const { parser } = settings;
  const body = member(response, "body") as ReadableStream<Uint8Array> | null | undefined;
  if (body === null || body === undefined || typeof body.getReader !== "function") throw new DocumentParseError("invalid_output", parser);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      checkAbort(signal, parser);
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > settings.maxResponseBytes) {
        void reader.cancel().catch(() => {});
        throw new DocumentParseError("too_large", parser);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof DocumentParseError) throw error;
    checkAbort(signal, parser);
    throw new DocumentParseError("fetch_failed", parser);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new DocumentParseError("invalid_output", parser); }
}

async function pause(settings: HostedSettings, signal: AbortSignal | undefined): Promise<void> {
  checkAbort(signal, settings.parser);
  try { await settings.sleep(settings.pollIntervalMs, signal); }
  catch { checkAbort(signal, settings.parser); throw new DocumentParseError("fetch_failed", settings.parser); }
  checkAbort(signal, settings.parser);
}

function httpRoot(value: unknown, parser: DocumentParserName, httpsOnly: boolean): URL {
  if (typeof value !== "string" || value.trim() === "" || value.length > 2000 || value.includes("?") || value.includes("#")) return invalid(parser);
  let url: URL;
  try { url = new URL(value.trim()); } catch { return invalid(parser); }
  if ((url.protocol !== "https:" && (httpsOnly || url.protocol !== "http:")) || url.username !== "" || url.password !== "") return invalid(parser);
  return url;
}

function rootPath(url: URL): string {
  let path = url.pathname;
  while (path.endsWith("/")) path = path.slice(0, -1);
  return url.origin + path;
}

function extensionFor(mimeType: string): string {
  for (const [extension, type] of Object.entries(DOCUMENT_PARSER_MEDIA_TYPES)) if (type === mimeType) return extension;
  return "";
}

function entries(value: unknown, parser: DocumentParserName): unknown[] {
  if (!Array.isArray(value)) throw new DocumentParseError("invalid_output", parser);
  const result: unknown[] = [];
  for (let i = 0; i < value.length; i++) result.push(Object.hasOwn(value, i) ? ownField(value, i) : undefined);
  return result;
}

function pageNumber(value: unknown, parser: DocumentParserName): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new DocumentParseError("invalid_output", parser);
  return value;
}

// --- LlamaParse -------------------------------------------------------------------------------------------

/** Options for {@link llamaParseParser}. All fields must be own data properties. */
export interface LlamaParseOptions {
  /** Credential, sent only in the Authorization header. */
  apiKey: string;
  /** API root without a query or fragment. Defaults to `https://api.cloud.llamaindex.ai`. */
  baseUrl?: string;
  /** Parse tier. Defaults to `"agentic"`. */
  tier?: string;
  /** Parse version. Defaults to `"latest"`. */
  version?: string;
  /** HTTP transport; defaults to global fetch. */
  fetch?: typeof fetch;
  /** Deadline per request in milliseconds. Defaults to 30,000. */
  timeoutMs?: number;
  /** Wait between polls in milliseconds, 0 to 60,000. Defaults to 2,000. */
  pollIntervalMs?: number;
  /** Most status polls before `timeout`, 1 to 10,000. Defaults to 300. */
  maxPolls?: number;
  /** Largest input in bytes. Defaults to 32 MiB, which is also the ceiling. */
  maxBytes?: number;
  /** Largest response body read, in bytes. Defaults to 16 MiB. */
  maxResponseBytes?: number;
  /** Replaces the wait between polls; tests pass one that resolves at once. */
  sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
}

const LLAMA = "llamaparse";

/** Every response-shape read of the LlamaParse result lives here. */
function readLlamaParsePages(body: unknown): { pages: { page: number; text: string }[]; totalPages: number } {
  const pages = entries(field(field(body, "markdown"), "pages"), LLAMA);
  const result: { page: number; text: string }[] = [];
  const seen = new Set<number>();
  let totalPages = 0;
  for (const entry of pages) {
    const page = pageNumber(field(entry, "page_number"), LLAMA);
    if (seen.has(page)) throw new DocumentParseError("invalid_output", LLAMA);
    seen.add(page);
    totalPages = Math.max(totalPages, page);
    if (field(entry, "success") === false) continue;
    const markdown = field(entry, "markdown");
    if (typeof markdown !== "string") throw new DocumentParseError("invalid_output", LLAMA);
    result.push({ page, text: markdown });
  }
  return { pages: result.sort((a, b) => a.page - b.page), totalPages };
}

/** Parse scanned PDFs and images with the LlamaParse v2 hosted API: upload, poll, read the markdown pages. */
export function llamaParseParser(options: LlamaParseOptions): DocumentParser {
  const apiKey = stringOption(options, "apiKey", LLAMA, true, 2000)!;
  const base = rootPath(httpRoot(field(options, "baseUrl") ?? "https://api.cloud.llamaindex.ai", LLAMA, false));
  const tier = stringOption(options, "tier", LLAMA, false, 100) ?? "agentic";
  const version = stringOption(options, "version", LLAMA, false, 100) ?? "latest";
  const settings = hostedSettings(options, LLAMA, 2000, 300);
  return {
    name: LLAMA,
    async parse(input, parseOptions) {
      const signal = readSignal(parseOptions, LLAMA);
      const { bytes, mimeType, filename, source } = checkInput(input, { parser: LLAMA, maxBytes: settings.maxBytes, types: ALLOWED_TYPES });
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(bytes)], { type: mimeType }), filename ?? `document${extensionFor(mimeType)}`);
      form.append("configuration", JSON.stringify({ tier, version }));
      const headers = { authorization: `Bearer ${apiKey}` };
      const upload = await request(settings, signal, `${base}/api/v2/parse/upload`, { method: "POST", headers, body: form });
      const id = field(await readJson(settings, signal, upload), "id");
      if (typeof id !== "string" || !isPathSegment(id) || id.length > 200) throw new DocumentParseError("invalid_output", LLAMA);
      const url = `${base}/api/v2/parse/${encodeURIComponent(id)}?expand=markdown`;
      for (let poll = 0; poll < settings.maxPolls; poll++) {
        const response = await request(settings, signal, url, { method: "GET", headers });
        const body = await readJson(settings, signal, response);
        const status = field(field(body, "job"), "status");
        if (status === "COMPLETED") {
          const { pages, totalPages } = readLlamaParsePages(body);
          return pages.filter(entry => entry.text.trim() !== "").map(entry => pageDocument(entry.text, source, entry.page, totalPages, LLAMA, { jobId: id }));
        }
        if (status === "FAILED" || status === "CANCELLED") throw new DocumentParseError("job_failed", LLAMA);
        if (status !== "PENDING" && status !== "RUNNING") throw new DocumentParseError("invalid_output", LLAMA);
        if (poll + 1 < settings.maxPolls) await pause(settings, signal);
      }
      throw new DocumentParseError("timeout", LLAMA);
    }
  };
}

// --- Azure Document Intelligence --------------------------------------------------------------------------

/** Options for {@link azureDocumentIntelligenceParser}. All fields must be own data properties. */
export interface AzureDocumentIntelligenceOptions {
  /** The resource's https endpoint, without a query or fragment. */
  endpoint: string;
  /** Credential, sent only in the `Ocp-Apim-Subscription-Key` header, and only to the endpoint's origin. */
  apiKey: string;
  /** Analysis model, 2 to 64 characters of letters, digits, `.`, `_`, `~` and `-`. Defaults to `"prebuilt-read"`. */
  modelId?: string;
  /** REST API version. Defaults to `"2024-11-30"`. */
  apiVersion?: string;
  /** Format of `analyzeResult.content`. Defaults to `"text"`. */
  outputContentFormat?: "text" | "markdown";
  /** HTTP transport; defaults to global fetch. */
  fetch?: typeof fetch;
  /** Deadline per request in milliseconds. Defaults to 30,000. */
  timeoutMs?: number;
  /** Wait between polls in milliseconds, 0 to 60,000. Defaults to 1,000. */
  pollIntervalMs?: number;
  /** Most status polls before `timeout`, 1 to 10,000. Defaults to 300. */
  maxPolls?: number;
  /** Largest input in bytes. Defaults to 32 MiB, which is also the ceiling. */
  maxBytes?: number;
  /** Largest response body read, in bytes. Defaults to 16 MiB. */
  maxResponseBytes?: number;
  /** Replaces the wait between polls; tests pass one that resolves at once. */
  sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
}

const AZURE = "azure-document-intelligence";

function nameCharacter(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function azureModelId(value: unknown): string {
  if (typeof value !== "string" || value.length < 2 || value.length > 64 || !nameCharacter(value.charCodeAt(0))) return invalid(AZURE);
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (!nameCharacter(code) && code !== 46 && code !== 95 && code !== 126 && code !== 45) return invalid(AZURE);
  }
  return value;
}

function azureApiVersion(value: unknown): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 40) return invalid(AZURE);
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (!nameCharacter(code) && code !== 45 && code !== 46) return invalid(AZURE);
  }
  return value;
}

function azurePageText(content: string, page: unknown): string {
  const spans = field(page, "spans");
  if (spans !== undefined) {
    let text = "";
    for (const span of entries(spans, AZURE)) {
      const offset = field(span, "offset"), length = field(span, "length");
      if (typeof offset !== "number" || typeof length !== "number" || !Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > content.length) {
        throw new DocumentParseError("invalid_output", AZURE);
      }
      text += content.slice(offset, offset + length);
    }
    return text;
  }
  const lines = field(page, "lines");
  if (lines === undefined) return "";
  return entries(lines, AZURE).map(line => {
    const text = field(line, "content");
    if (typeof text !== "string") throw new DocumentParseError("invalid_output", AZURE);
    return text;
  }).join("\n");
}

/** Parse scanned PDFs and images with Azure AI Document Intelligence: analyze, follow Operation-Location, split by page. */
export function azureDocumentIntelligenceParser(options: AzureDocumentIntelligenceOptions): DocumentParser {
  const endpoint = httpRoot(field(options, "endpoint"), AZURE, true);
  const apiKey = stringOption(options, "apiKey", AZURE, true, 2000)!;
  const modelId = azureModelId(field(options, "modelId") ?? "prebuilt-read");
  const apiVersion = azureApiVersion(field(options, "apiVersion") ?? "2024-11-30");
  const format = field(options, "outputContentFormat") ?? "text";
  if (format !== "text" && format !== "markdown") return invalid(AZURE);
  const settings = hostedSettings(options, AZURE, 1000, 300);
  const root = rootPath(endpoint);
  return {
    name: AZURE,
    async parse(input, parseOptions) {
      const signal = readSignal(parseOptions, AZURE);
      const { bytes, mimeType, source } = checkInput(input, { parser: AZURE, maxBytes: settings.maxBytes, types: AZURE_TYPES });
      const url = `${root}/documentintelligence/documentModels/${encodeURIComponent(modelId)}:analyze?api-version=${encodeURIComponent(apiVersion)}&outputContentFormat=${format}&stringIndexType=utf16CodeUnit`;
      const headers = { "Ocp-Apim-Subscription-Key": apiKey };
      const submitted = await request(settings, signal, url, { method: "POST", headers: { ...headers, "content-type": mimeType }, body: new Uint8Array(bytes) }, 202);
      const location = (() => { try { return String(Reflect.apply(member(member(submitted, "headers"), "get") as (name: string) => unknown, member(submitted, "headers"), ["operation-location"]) ?? ""); } catch { return ""; } })();
      cancelBody(submitted);
      let operation: URL;
      try { operation = new URL(location); } catch { throw new DocumentParseError("fetch_failed", AZURE); }
      // The key travels only to the https origin the endpoint names.
      if (operation.protocol !== "https:" || operation.origin !== endpoint.origin || operation.username !== "" || operation.password !== "") throw new DocumentParseError("fetch_failed", AZURE);
      for (let poll = 0; poll < settings.maxPolls; poll++) {
        const response = await request(settings, signal, operation.href, { method: "GET", headers });
        const body = await readJson(settings, signal, response);
        const status = field(body, "status");
        if (status === "succeeded") {
          const result = field(body, "analyzeResult");
          const content = field(result, "content");
          if (typeof content !== "string") throw new DocumentParseError("invalid_output", AZURE);
          const pages = entries(field(result, "pages"), AZURE).map((page, index) => ({ page: field(page, "pageNumber") === undefined ? index + 1 : pageNumber(field(page, "pageNumber"), AZURE), text: azurePageText(content, page) }));
          const seen = new Set<number>();
          for (const entry of pages) {
            if (seen.has(entry.page)) throw new DocumentParseError("invalid_output", AZURE);
            seen.add(entry.page);
          }
          pages.sort((a, b) => a.page - b.page);
          const totalPages = pages.reduce((most, entry) => Math.max(most, entry.page), 0);
          return pages.filter(entry => entry.text.trim() !== "").map(entry => pageDocument(entry.text, source, entry.page, totalPages, AZURE, { modelId }));
        }
        if (status === "failed") throw new DocumentParseError("job_failed", AZURE);
        if (status !== "notStarted" && status !== "running") throw new DocumentParseError("invalid_output", AZURE);
        if (poll + 1 < settings.maxPolls) await pause(settings, signal);
      }
      throw new DocumentParseError("timeout", AZURE);
    }
  };
}

// ---------------------------------------------------------------------------------------------------------
// Files

/** Options for {@link parseDocumentFile}. */
export interface ParseDocumentFileOptions {
  /** `metadata.source`; defaults to the path. */
  source?: string;
  /** Media type to use instead of the one the extension gives. */
  mimeType?: string;
  /** Largest file in bytes, at most 32 MiB (the default). */
  maxBytes?: number;
  /** Cancel the parse. */
  signal?: AbortSignal;
}

// Copied from document-loaders.ts (its helper is private): one regular file, no final symlink, no growth past the cap.
async function readRegularFile(path: string, cap: number): Promise<Uint8Array> {
  const before = await lstat(path);
  if (!before.isFile()) throw new Error("Expected a regular file");
  if (before.size > cap) throw new DocumentParseError("too_large", "file");
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino) throw new Error("File changed or is not regular");
    if (stat.size > cap) throw new DocumentParseError("too_large", "file");
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const chunk = Buffer.alloc(Math.min(65536, cap - total + 1));
      const { bytesRead } = await handle.read(chunk);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > cap) throw new DocumentParseError("too_large", "file");
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks);
  } finally { await handle.close(); }
}

/**
 * Read one regular file (at most 32 MiB) and parse it. The media type comes from the extension
 * ({@link DOCUMENT_PARSER_MEDIA_TYPES}) unless `mimeType` is given; an unknown type is `unsupported_type`.
 * An unreadable path is `invalid_option`. `source` defaults to the path.
 */
export async function parseDocumentFile(path: string, parser: DocumentParser, options: ParseDocumentFileOptions = {}): Promise<LoadedDocument[]> {
  // `parse` may live on a class prototype; ownField still refuses one only Object.prototype holds.
  const parse = member(parser, "parse");
  if (typeof path !== "string" || path === "" || typeof parse !== "function") return invalid("file");
  const source = stringOption(options, "source", "file", false, 4000) ?? path;
  const given = field(options, "mimeType");
  if (given !== undefined && typeof given !== "string") return invalid("file");
  const maxBytes = intOption(options, "maxBytes", 32 * MIB, 1, 32 * MIB, "file");
  const signal = readSignal(options, "file");
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const inferred = dot < 0 ? undefined : Object.hasOwn(DOCUMENT_PARSER_MEDIA_TYPES, name.slice(dot).toLowerCase()) ? DOCUMENT_PARSER_MEDIA_TYPES[name.slice(dot).toLowerCase()] : undefined;
  const mimeType = given ?? inferred;
  if (mimeType === undefined || !ALLOWED_TYPES.has(mimeType)) throw new DocumentParseError("unsupported_type", "file");
  checkAbort(signal, "file");
  let bytes: Uint8Array;
  try { bytes = await readRegularFile(path, maxBytes); }
  catch (error) {
    if (error instanceof DocumentParseError) throw error;
    return invalid("file");
  }
  return Reflect.apply(parse, parser, [{ bytes, mimeType, filename: name, source }, signal === undefined ? {} : { signal }]) as Promise<LoadedDocument[]>;
}
