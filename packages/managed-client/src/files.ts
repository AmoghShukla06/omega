// @omega/managed-client - authenticated, content-addressed file discovery and bounded content reads.

import type {
  OmegaApiPromise,
  OmegaClientRouteSpec,
  OmegaRequestOptions,
  OmegaTransport
} from "./client.js";
import { OmegaApiError, OmegaResponseValidationError } from "./client.js";
import { seg } from "./path-segment.js";

export type OmegaFileScope = "conversation" | "task" | "agent";

export interface OmegaFileArtifactRef {
  readonly id: string;
  readonly sha256: string;
  readonly mediaType: string;
  readonly size: number;
}

export interface OmegaFileEntry {
  readonly id: string;
  readonly path: string;
  readonly mediaType: string;
  readonly size: number;
  readonly sha256: string;
  readonly artifactRef?: OmegaFileArtifactRef;
}

/** Exact `omega-files/v1` listing returned by `GET /files`. */
export interface OmegaFilesListing {
  readonly schemaVersion: "omega-files/v1";
  readonly scope: OmegaFileScope;
  readonly ref?: string;
  readonly generatedAt: string;
  readonly files: readonly OmegaFileEntry[];
}

export interface OmegaFilesListQuery {
  readonly scope: OmegaFileScope;
  readonly ref?: string;
}

/** Request controls for a bounded file read. `ifNoneMatch` enables the endpoint's `304` path. */
export interface OmegaFileContentOptions extends OmegaRequestOptions {
  readonly ifNoneMatch?: string;
}

/** A successful alpha content read. Bytes are buffered and capped at 64 MiB. */
export interface OmegaFileContent {
  readonly status: 200;
  readonly id: string;
  readonly bytes: Uint8Array;
  readonly mediaType: string;
  readonly size: number;
  readonly contentDisposition?: string;
  readonly etag: string;
}

/** Conditional-read result when the caller's validator still matches. */
export interface OmegaFileNotModified {
  readonly status: 304;
  readonly id: string;
  readonly etag: string;
}

export type OmegaFileContentResult = OmegaFileContent | OmegaFileNotModified;

export const FILES_CLIENT_SURFACE = {
  files: {
    list: { method: "GET", path: "/files" },
    content: { method: "GET", path: "/files/:id/content" }
  }
} as const satisfies Record<string, Record<string, OmegaClientRouteSpec>>;

const FILE_ID_PATTERN = /^sha256-[0-9a-f]{64}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const MEDIA_TYPE_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;
const MAX_CONTENT_BYTES = 64 * 1024 * 1024;

/** Authenticated files (`/files`) discovery and bounded content access. */
export class OmegaFilesResource {
  constructor(private readonly t: OmegaTransport) {}

  list(query: OmegaFilesListQuery, options?: OmegaRequestOptions): OmegaApiPromise<OmegaFilesListing> {
    if (!isFileScope(query.scope)) {
      throw new TypeError("Omega files scope must be conversation, task, or agent");
    }
    return this.t.request<OmegaFilesListing>({
      method: "GET",
      path: "/files",
      query: {
        scope: query.scope,
        ...(query.ref !== undefined ? { ref: query.ref } : {})
      },
      validateResponse: (value) => validateFilesListing(value, query),
      ...requestOverrides(options)
    });
  }

  /**
   * Read one canonical content id into memory. The alpha contract is bounded to 64 MiB and does not expose
   * a streaming or range-download API.
   */
  async content(id: string, options: OmegaFileContentOptions = {}): Promise<OmegaFileContentResult> {
    if (!FILE_ID_PATTERN.test(id)) {
      throw new TypeError("Omega file id must match sha256-<64 lowercase hex characters>");
    }

    const path = `/files/${seg(id)}/content`;
    const response = await this.t.requestRaw({
      method: "GET",
      path,
      ...contentRequestOverrides(options)
    });

    if (response.status === 304) {
      return { status: 304, id, etag: validatedEtag(response, id, path) };
    }
    if (!response.ok) {
      await throwFilesApiError(response, path);
    }
    if (response.status !== 200) {
      throw malformedContentResponse(response, path, `expected HTTP 200 or 304, received ${response.status}`);
    }

    const mediaType = response.headers.get("content-type");
    if (mediaType === null || mediaType.length === 0) {
      throw malformedContentResponse(response, path, "Content-Type is required");
    }
    const size = contentLength(response, path);
    if (size > MAX_CONTENT_BYTES) {
      throw malformedContentResponse(response, path, "Content-Length exceeds the 64 MiB alpha read limit");
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength !== size) {
      throw malformedContentResponse(response, path, "Content-Length does not match the buffered byte payload");
    }

    const contentDisposition = response.headers.get("content-disposition") ?? undefined;
    return {
      status: 200,
      id,
      bytes,
      mediaType,
      size,
      ...(contentDisposition !== undefined ? { contentDisposition } : {}),
      etag: validatedEtag(response, id, path)
    };
  }
}

function isFileScope(value: unknown): value is OmegaFileScope {
  return value === "conversation" || value === "task" || value === "agent";
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalidListing(message: string): never {
  throw new Error(message);
}

function assertObject(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!isObject(value)) invalidListing(`${label} must be an object`);
}

function assertExactKeys(
  value: Record<string, unknown>,
  label: string,
  allowed: readonly string[],
  required: readonly string[]
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) invalidListing(`${label}.${key} is not part of omega-files/v1`);
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) invalidListing(`${label}.${key} is required`);
  }
}

function validateFilesListing(value: unknown, query: OmegaFilesListQuery): void {
  assertObject(value, "files response");
  assertExactKeys(
    value,
    "files response",
    ["schemaVersion", "scope", "ref", "generatedAt", "files"],
    ["schemaVersion", "scope", "generatedAt", "files"]
  );
  if (value.schemaVersion !== "omega-files/v1") invalidListing("files response.schemaVersion is unsupported");
  if (value.scope !== query.scope) invalidListing("files response.scope does not match the request");
  if (query.ref === undefined) {
    if (Object.hasOwn(value, "ref")) invalidListing("files response.ref must be absent when no ref was requested");
  } else if (value.ref !== query.ref) {
    invalidListing("files response.ref does not match the request");
  }
  if (typeof value.generatedAt !== "string" || !Number.isFinite(Date.parse(value.generatedAt))) {
    invalidListing("files response.generatedAt must be a date-time string");
  }
  if (!Array.isArray(value.files)) invalidListing("files response.files must be an array");

  const ids = new Set<string>();
  for (const [index, entry] of value.files.entries()) {
    validateFileEntry(entry, `files response.files[${index}]`);
    const id = (entry as OmegaFileEntry).id;
    if (ids.has(id)) invalidListing("files response.files must not contain duplicate ids");
    ids.add(id);
  }
}

function validateFileEntry(value: unknown, label: string): void {
  assertObject(value, label);
  assertExactKeys(
    value,
    label,
    ["id", "path", "mediaType", "size", "sha256", "artifactRef"],
    ["id", "path", "mediaType", "size", "sha256"]
  );
  if (typeof value.id !== "string" || !FILE_ID_PATTERN.test(value.id)) {
    invalidListing(`${label}.id must be a canonical file id`);
  }
  if (typeof value.path !== "string" || value.path.length === 0) invalidListing(`${label}.path must be non-empty`);
  if (typeof value.mediaType !== "string" || !MEDIA_TYPE_PATTERN.test(value.mediaType)) {
    invalidListing(`${label}.mediaType must be a media type without parameters`);
  }
  if (!Number.isSafeInteger(value.size) || (value.size as number) < 0) {
    invalidListing(`${label}.size must be a non-negative safe integer`);
  }
  if (typeof value.sha256 !== "string" || !SHA256_PATTERN.test(value.sha256)) {
    invalidListing(`${label}.sha256 must be lowercase SHA-256 hex`);
  }
  if (value.id !== `sha256-${value.sha256}`) invalidListing(`${label}.id must match sha256`);
  if (value.artifactRef !== undefined) validateArtifactRef(value.artifactRef, value, `${label}.artifactRef`);
}

function validateArtifactRef(
  value: unknown,
  entry: Record<string, unknown>,
  label: string
): void {
  assertObject(value, label);
  assertExactKeys(value, label, ["id", "sha256", "mediaType", "size"], ["id", "sha256", "mediaType", "size"]);
  if (typeof value.id !== "string" || value.id.length === 0) invalidListing(`${label}.id must be non-empty`);
  if (value.sha256 !== entry.sha256) invalidListing(`${label}.sha256 must match its file`);
  if (value.mediaType !== entry.mediaType) invalidListing(`${label}.mediaType must match its file`);
  if (value.size !== entry.size) invalidListing(`${label}.size must match its file`);
}

function requestOverrides(options?: OmegaRequestOptions): Record<string, unknown> {
  if (options === undefined) return {};
  return {
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {})
  };
}

function contentRequestOverrides(options: OmegaFileContentOptions): Record<string, unknown> {
  const base = requestOverrides(options);
  if (options.ifNoneMatch === undefined) return base;
  return {
    ...base,
    headers: { ...(options.headers ?? {}), "If-None-Match": options.ifNoneMatch }
  };
}

function contentLength(response: Response, path: string): number {
  const raw = response.headers.get("content-length");
  if (raw === null || !/^(0|[1-9][0-9]*)$/.test(raw)) {
    throw malformedContentResponse(response, path, "Content-Length must be a canonical non-negative integer");
  }
  const size = Number(raw);
  if (!Number.isSafeInteger(size)) {
    throw malformedContentResponse(response, path, "Content-Length exceeds the JavaScript safe-integer range");
  }
  return size;
}

function validatedEtag(response: Response, id: string, path: string): string {
  const etag = response.headers.get("etag");
  const expected = `"${id.slice("sha256-".length)}"`;
  if (etag !== expected) throw malformedContentResponse(response, path, "ETag does not match the requested content id");
  return etag;
}

function malformedContentResponse(response: Response, path: string, detail: string): OmegaResponseValidationError {
  return new OmegaResponseValidationError(
    `Omega API GET ${path} returned a malformed success response: ${detail}`,
    {
      status: response.status,
      contentType: response.headers.get("content-type"),
      contentLength: response.headers.get("content-length"),
      etag: response.headers.get("etag")
    },
    "GET",
    path,
    response.headers.get("x-omega-request-id") ?? undefined
  );
}

async function throwFilesApiError(response: Response, path: string): Promise<never> {
  const text = await response.text();
  let body: unknown = undefined;
  if (text.length > 0) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  const nestedError = isObject(body) && isObject(body.error) ? body.error : undefined;
  const message =
    nestedError !== undefined && typeof nestedError.message === "string"
      ? nestedError.message
      : isObject(body) && typeof body.message === "string"
        ? body.message
        : `Omega API GET ${path} failed with HTTP ${response.status}`;
  throw new OmegaApiError(
    response.status,
    message,
    body,
    "GET",
    path,
    response.headers.get("x-omega-request-id") ?? undefined
  );
}
