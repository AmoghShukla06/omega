// @omega/managed-client — the LIBRARY resource facade (`omega.library.*`).
//
// A user's persistent, per-owner KNOWLEDGE STORE: add files / notes / links / prior deliverables; a chat task
// then grounds on them (`library_search` / `library_read`). Every item is content-addressed (its `id` IS the
// sha256 of its bytes) and stored in the write-once ArtifactFS, so a run that grounds on an item records which
// item + content hash it read — verifiable provenance. The routes live behind the same Bearer gate as the rest
// of `/workspace`.
//
// Kept in its OWN file (imported + spread by `client.ts`) so this surface is a purely additive block — never a
// merge-clobber against other lanes editing `client.ts`. DELIBERATELY core-free (fetch-only, structural types
// only): no `@omega/core` type leaks in, so the client half stays browser-safe.

import type {
  OmegaApiPromise,
  OmegaClientRouteSpec,
  OmegaRequestOptions,
  OmegaTransport
} from "./client.js";
import { seg } from "./path-segment.js";

/** The kind of thing a library item holds. */
export type OmegaLibraryItemKind = "text" | "url" | "file" | "deliverable";

/** One item in a user's Library — a content-addressed piece of knowledge. */
export interface OmegaLibraryItem {
  /** The content address (`sha256-<hex>`) — the verifiable id a grounding receipt records. */
  readonly id: string;
  readonly ownerAccountId: string;
  readonly kind: OmegaLibraryItemKind;
  readonly title: string;
  /** The bare sha256 hex of the content (the receipted content hash). */
  readonly hash: string;
  readonly mediaType?: string;
  readonly url?: string;
  readonly deliverableKind?: string;
  readonly bytes?: number;
  readonly preview?: string;
  readonly addedAt: string;
}

/**
 * Request body for `omega.library.add`. Provide exactly one content source, which fixes the item kind:
 * `text` (a note), `url` (a link), `data` (base64 file bytes), or `deliverableId` (reference a deliverable).
 */
export interface OmegaLibraryAddRequest {
  readonly text?: string;
  readonly url?: string;
  readonly data?: string;
  readonly filename?: string;
  readonly mediaType?: string;
  readonly deliverableId?: string;
  readonly title?: string;
}

/** Response from adding content to the Library. */
export interface OmegaLibraryAddResponse {
  readonly item: OmegaLibraryItem;
  /** True only when this request created the item; false when the owner's content id already existed. */
  readonly created: boolean;
}

/** The route surface for the library resource — spread into `OMEGA_CLIENT_SURFACE` by `client.ts`. */
export const LIBRARY_CLIENT_SURFACE = {
  library: {
    add: { method: "POST", path: "/workspace/library" },
    list: { method: "GET", path: "/workspace/library" },
    get: { method: "GET", path: "/workspace/library/:id" },
    remove: { method: "DELETE", path: "/workspace/library/:id" }
  }
} as const satisfies Record<string, Record<string, OmegaClientRouteSpec>>;

/**
 * The Library (`/workspace/library`) — add/list/read/delete a user's persistent knowledge items. A chat task
 * grounds on them via the `library_search` / `library_read` agent tools; `get` returns an item's metadata plus
 * its resolved content.
 */
export class OmegaLibraryResource {
  constructor(private readonly t: OmegaTransport) {}

  /** Add an item. `created` distinguishes a new row from content-addressed deduplication. */
  add<T = OmegaLibraryAddResponse>(body: OmegaLibraryAddRequest, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: "/workspace/library", body, ...overrides(options) });
  }

  /** List my library items (newest-first). Returns `{ items }`. */
  list<T = { items: OmegaLibraryItem[] }>(options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/workspace/library", ...overrides(options) });
  }

  /** Fetch one item's metadata + resolved content. Returns `{ item, content, encoding }`. */
  get<T = { item: OmegaLibraryItem; content: string; encoding: "utf8" | "base64" }>(
    id: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: `/workspace/library/${seg(id)}`, ...overrides(options) });
  }

  /** Delete an item. Returns `{ deleted, id }`. */
  remove<T = { deleted: boolean; id: string }>(id: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "DELETE", path: `/workspace/library/${seg(id)}`, ...overrides(options) });
  }
}

/** Fold `OmegaRequestOptions` into the per-request overrides an `OmegaRequestInit` accepts. */
function overrides(options?: OmegaRequestOptions): Record<string, unknown> {
  if (options === undefined) {
    return {};
  }
  return {
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {})
  };
}
