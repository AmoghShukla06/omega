// @omega/managed-client — the deliverable ARTIFACTS resource facade (`omega.artifacts.*`).
//
// The kind-agnostic deliverable API: generate a real, content-addressed deliverable (a slide deck, website,
// spreadsheet, chart, document, or research report) from a prompt, fetch its verifiable spec + rendered HTML,
// present it, export it, or list what a task produced. Every artifact id is the content-address of its
// {kind, spec} — reproducible + tamper-evident (the provable edge). The routes are live behind the same
// Bearer gate as the rest of `/workspace`.
//
// Kept in its OWN file (imported + spread by `client.ts`) so this surface is a purely additive block — never
// a merge-clobber against other lanes editing `client.ts`. DELIBERATELY core-free (fetch-only, structural
// types only): no `@omega/core` type leaks in, so the client half stays browser-safe.

import type {
  OmegaApiPromise,
  OmegaClientRouteSpec,
  OmegaJsonValue,
  OmegaRequestOptions,
  OmegaTransport
} from "./client.js";
import { seg } from "./path-segment.js";

/**
 * The deliverable verticals (mirrors `@omega/core`'s `DeliverableKind`; kept structural to stay core-free).
 * `video` + `audio` are LIVE engine lanes (Veo / TTS). `image` is a LIVE standalone image engine backed by
 * the same house Imagen port used by design deliverables.
 */
export type OmegaDeliverableKind =
  | "deck"
  | "site"
  | "sheet"
  | "viz"
  | "doc"
  | "research"
  | "design"
  | "video"
  | "audio"
  | "image"
  | "app";

/** RUN metadata for a deliverable — carried OUTSIDE the content-addressed spec. */
export interface OmegaDeliverableMeta {
  readonly createdAt: string;
  readonly taskId?: string;
  readonly model?: string;
  readonly sourcePrompt: string;
}

/** A generated deliverable — its content-addressed identity plus its spec, rendered HTML, meta, and links. */
export interface OmegaDeliverableArtifact {
  /** Content-addressed hash of `{kind, spec}` (`sha256-<hash>`). */
  readonly id: string;
  readonly kind: OmegaDeliverableKind;
  readonly title: string;
  /** The kind-specific spec (opaque here; each engine defines its own shape). */
  readonly spec: unknown;
  /** Self-contained rendered HTML (present/embed). */
  readonly html?: string;
  readonly meta: OmegaDeliverableMeta;
  readonly links?: { readonly self: string; readonly view: string; readonly export: string };
}

/** A compact list row (the deliverable picker — no spec/html body). */
export interface OmegaDeliverableSummary {
  readonly id: string;
  readonly kind: OmegaDeliverableKind;
  readonly title: string;
  readonly meta: OmegaDeliverableMeta;
  readonly links?: { readonly self: string; readonly view: string; readonly export: string };
}

export interface OmegaDeliverableLineage {
  readonly protocol: "omega-deliverable-lineage/v1";
  readonly rootId: string;
  readonly parentId?: string;
}

export interface OmegaDeliverableVersion {
  readonly id: string;
  readonly kind: OmegaDeliverableKind;
  readonly title: string;
  readonly meta: OmegaDeliverableMeta;
  readonly lineage: OmegaDeliverableLineage;
  readonly ordinal: number;
  readonly links: { readonly self: string; readonly view: string; readonly export: string };
}

export interface OmegaDeliverableVersionList {
  readonly protocol: "omega-deliverable-lineage/v1";
  readonly rootId: string;
  readonly currentId: string;
  readonly total: number;
  readonly limit: number;
  readonly truncated: boolean;
  readonly versions: readonly OmegaDeliverableVersion[];
}

export interface OmegaDeliverableSaveVersionRequest {
  readonly kind: OmegaDeliverableKind;
  readonly spec: unknown;
  readonly parentId: string;
  readonly title?: string;
  readonly taskId?: string;
}

export interface OmegaDeliverableVersionListOptions {
  readonly limit?: number;
}

export interface OmegaDeliverableDiffValue {
  readonly type: "null" | "boolean" | "number" | "string" | "array" | "object";
  readonly sizeBytes: number;
  readonly truncated: boolean;
  readonly value?: unknown;
}

export interface OmegaDeliverableDiffChange {
  readonly operation: "add" | "remove" | "replace";
  /** RFC 6901 JSON Pointer. An empty string addresses the spec root. */
  readonly path: string;
  readonly before?: OmegaDeliverableDiffValue;
  readonly after?: OmegaDeliverableDiffValue;
}

export interface OmegaDeliverableComparisonVersion {
  readonly id: string;
  readonly kind: OmegaDeliverableKind;
  readonly title: string;
  readonly rootId: string;
}

export interface OmegaDeliverableComparison {
  readonly protocol: "omega-deliverable-diff/v1";
  readonly base: OmegaDeliverableComparisonVersion;
  readonly target: OmegaDeliverableComparisonVersion;
  readonly equal: boolean;
  readonly changes: readonly OmegaDeliverableDiffChange[];
  readonly truncated: boolean;
  readonly truncationReasons: readonly ("max_changes" | "max_nodes" | "max_payload")[];
}

export interface OmegaDeliverableCompareRequest {
  readonly baseId: string;
  readonly targetId: string;
  readonly maxChanges?: number;
}

/** Request body for `omega.artifacts.create`. Only `kind` + `prompt` are required. */
export interface OmegaDeliverableCreateRequest {
  readonly kind: OmegaDeliverableKind;
  readonly prompt: string;
  /** Kind-specific steering passed through to the engine (e.g. slideCount, theme, format). */
  readonly options?: Record<string, unknown>;
  /** The task/chat this deliverable belongs to (recorded in meta; filters `list`). */
  readonly taskId?: string;
}

/** Filter for `omega.artifacts.list`. */
export interface OmegaDeliverableListFilter {
  readonly taskId?: string;
  readonly kind?: OmegaDeliverableKind;
}

/** The content-address verification block on a share (`recomputedId === artifact.id` is the offline wedge). */
export interface OmegaShareVerification {
  readonly algorithm: "sha256";
  readonly recomputedId: string;
  readonly contentAddressVerified: boolean;
  readonly canonicalization: string;
}

/** The compact, self-verifying proof returned when a deliverable is shared. */
export interface OmegaArtifactShare {
  /** The signed, expiring share credential. */
  readonly token: string;
  /** The RELATIVE public path (`/workspace/artifacts/shared/:token`). */
  readonly path: string;
  /** The absolute, shareable, offline-verifiable link. */
  readonly url: string;
  readonly expiresAt: string;
  readonly artifactId: string;
  readonly verifiable: true;
  readonly verification: OmegaShareVerification;
  /** The hash-chained, HMAC-signed attestation binding this share to Omega's share ledger. */
  readonly attestation: {
    readonly shareId: string;
    readonly sequence: number;
    readonly hash: string;
    readonly previousHash: string;
    readonly signature?: string;
  };
}

export type OmegaArtifactShareLifecycleStatus = "active" | "expired" | "revoked";

/** Authenticated owner view of one durable artifact-share lifecycle record. */
export interface OmegaArtifactShareRecord {
  readonly shareId: string;
  readonly artifactId: string;
  readonly token: string;
  readonly path: string;
  readonly url: string;
  readonly sharedAt: string;
  readonly expiresAt: string;
  readonly revokedAt?: string;
  readonly status: OmegaArtifactShareLifecycleStatus;
  readonly verifiable: true;
  readonly attestation: {
    readonly sequence: number;
    readonly hash: string;
    readonly previousHash: string;
    readonly signature?: string;
  };
}

/** The route surface for the artifacts resource — spread into `OMEGA_CLIENT_SURFACE` by `client.ts`. */
export const ARTIFACTS_CLIENT_SURFACE = {
  artifacts: {
    create: { method: "POST", path: "/workspace/artifacts" },
    saveVersion: { method: "POST", path: "/workspace/artifacts" },
    list: { method: "GET", path: "/workspace/artifacts" },
    get: { method: "GET", path: "/workspace/artifacts/:id" },
    versions: { method: "GET", path: "/workspace/artifacts/:id/versions" },
    compare: { method: "POST", path: "/workspace/artifacts/compare" },
    view: { method: "GET", path: "/workspace/artifacts/:id/html", stream: true },
    export: { method: "GET", path: "/workspace/artifacts/:id/export", stream: true },
    share: { method: "POST", path: "/workspace/artifacts/:id/share" },
    listShares: { method: "GET", path: "/workspace/artifacts/:id/shares" },
    revokeShare: { method: "DELETE", path: "/workspace/artifacts/:id/shares/:shareId" },
    shared: { method: "GET", path: "/workspace/artifacts/shared/:token" }
  }
} as const satisfies Record<string, Record<string, OmegaClientRouteSpec>>;

/**
 * Artifacts (`/workspace/artifacts`) — the deliverable engine spine. Generate a real, content-addressed
 * deliverable from a prompt, fetch its verifiable spec, present it (rendered HTML), export it, or list what a
 * task produced. Every artifact is reproducible + tamper-evident.
 */
export class OmegaArtifactsResource {
  constructor(private readonly t: OmegaTransport) {}

  /** Generate a deliverable of `kind` from a prompt. Returns `{ artifact }` (spec + html + content refs). */
  create<T = { artifact: OmegaDeliverableArtifact; version: OmegaDeliverableVersion }>(
    body: OmegaDeliverableCreateRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: "/workspace/artifacts", body, ...overrides(options) });
  }

  /** Persist an edited spec as a durable child of an exact owner-scoped parent. */
  saveVersion<T = { artifact: OmegaDeliverableArtifact; version: OmegaDeliverableVersion }>(
    body: OmegaDeliverableSaveVersionRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: "/workspace/artifacts", body, ...overrides(options) });
  }

  /** Fetch a deliverable by id (integrity-verified server-side). Returns `{ artifact }`. */
  get<T = { artifact: OmegaDeliverableArtifact }>(id: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: `/workspace/artifacts/${seg(id)}`, ...overrides(options) });
  }

  /** List stored deliverables (newest first), optionally filtered by task/kind. Returns `{ artifacts }`. */
  list<T = { artifacts: OmegaDeliverableSummary[] }>(
    filter: OmegaDeliverableListFilter = {},
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: "/workspace/artifacts",
      query: {
        ...(filter.taskId !== undefined ? { taskId: filter.taskId } : {}),
        ...(filter.kind !== undefined ? { kind: filter.kind } : {})
      },
      ...overrides(options)
    });
  }

  /** Resolve any owned member to its durable lineage head and list the validated current-to-root chain. */
  versions<T = { versions: OmegaDeliverableVersionList }>(
    id: string,
    query: OmegaDeliverableVersionListOptions = {},
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: `/workspace/artifacts/${seg(id)}/versions`,
      query: { ...(query.limit !== undefined ? { limit: query.limit } : {}) },
      ...overrides(options)
    });
  }

  /** Compare two exact-owner versions from one lineage using the server's bounded structural diff. */
  compare<T = { comparison: OmegaDeliverableComparison }>(
    body: OmegaDeliverableCompareRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: "/workspace/artifacts/compare",
      body,
      ...overrides(options)
    });
  }

  /** Fetch the rendered, self-contained HTML (for present/embed). Returns the raw `Response`. */
  view(id: string, options?: OmegaRequestOptions): Promise<Response> {
    return this.t.requestRaw({ method: "GET", path: `/workspace/artifacts/${seg(id)}/html`, ...overrides(options) });
  }

  /** Export a deliverable as a downloadable file (engine format, else HTML). Returns the raw `Response`. */
  export(id: string, format = "html", options?: OmegaRequestOptions): Promise<Response> {
    return this.t.requestRaw({
      method: "GET",
      path: `/workspace/artifacts/${seg(id)}/export`,
      query: { format },
      ...overrides(options)
    });
  }

  /**
   * Mint an OFFLINE-VERIFIABLE share link for a stored deliverable. Returns `{ share }` — a public,
   * expiring link plus a self-verifying proof: the content-address (recompute the spec's hash and confirm it
   * is the exact artifact) + a hash-chained, signed attestation. Anyone with the link can fetch AND verify
   * the artifact with no session — the wedge a hosted recording cannot match.
   */
  share<T = { share: OmegaArtifactShare }>(id: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: `/workspace/artifacts/${seg(id)}/share`, ...overrides(options) });
  }

  /** List the authenticated owner's active, expired, and revoked shares for one artifact, newest first. */
  listShares<T = { shares: OmegaArtifactShareRecord[] }>(
    id: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: `/workspace/artifacts/${seg(id)}/shares`, ...overrides(options) });
  }

  /** Revoke one owner-scoped share. Repeating the same revocation returns the same revoked record. */
  revokeShare<T = { share: OmegaArtifactShareRecord }>(
    id: string,
    shareId: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "DELETE",
      path: `/workspace/artifacts/${seg(id)}/shares/${seg(shareId)}`,
      ...overrides(options)
    });
  }

  /**
   * Resolve a PUBLIC share token to the shared artifact + its verification proof (no session required). The
   * returned `{ shared }` receipt is offline-verifiable via `@omega/core` `verifyArtifactShareReceipt`.
   */
  shared<T = OmegaJsonValue>(token: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: `/workspace/artifacts/shared/${seg(token)}`, ...overrides(options) });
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
