// @omega/managed-client — the PROJECTS resource facade (`omega.projects.*`).
//
// A project is a named, owner-scoped CONTAINER that groups related conversations/tasks and carries optional
// shared `instructions` that apply to every task started inside it. It is a RECEIPTED container: its
// membership + shared context fold into a content-addressed `manifestHash`, so the grouping is tamper-evident
// and offline-verifiable. The routes live behind the same Bearer gate as the rest of `/workspace`.
//
// Kept in its OWN file (imported + spread by `client.ts`) so this surface is a purely additive block — never
// a merge-clobber against other lanes editing `client.ts`. DELIBERATELY core-free (fetch-only, structural
// types only): no `@omega/core` type leaks in, so the client half stays browser-safe.

import type { OmegaApiPromise, OmegaClientRouteSpec, OmegaRequestOptions, OmegaTransport } from "./client.js";
import { seg } from "./path-segment.js";

/** A grouped conversation, resolved live from the workspace (owner-scoped). */
export interface OmegaProjectConversation {
  readonly id: string;
  readonly title: string;
  readonly createdAt: string;
}

/** A content-addressed deliverable produced by one of a project's conversations. */
export interface OmegaProjectDeliverable {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly conversationId: string;
}

/** A project — the named container, its shared context, and its ordered membership + auditable content address. */
export interface OmegaProject {
  readonly id: string;
  readonly ownerAccountId: string;
  readonly name: string;
  readonly instructions?: string;
  readonly conversationIds: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
  /** `sha256-<hex>` over the project's facts + membership + instructions — re-derivable, tamper-evident. */
  readonly manifestHash: string;
}

/** Request body for `omega.projects.create`. */
export interface OmegaProjectCreateRequest {
  readonly name: string;
  readonly instructions?: string;
}

/**
 * Request body for `omega.projects.update` — every field optional. `instructions: null` clears the shared
 * context; `addConversationId` / `removeConversationId` mutate membership (both idempotent). Any combination.
 */
export interface OmegaProjectUpdateRequest {
  readonly name?: string;
  readonly instructions?: string | null;
  readonly addConversationId?: string;
  readonly removeConversationId?: string;
}

/** Request body for `omega.projects.startTask` — start a task INSIDE the project (inherits its shared context). */
export interface OmegaProjectStartTaskRequest {
  readonly input: string;
  readonly title?: string;
}

/** The route surface for the projects resource — spread into `OMEGA_CLIENT_SURFACE` by `client.ts`. */
export const PROJECTS_CLIENT_SURFACE = {
  projects: {
    create: { method: "POST", path: "/workspace/projects" },
    list: { method: "GET", path: "/workspace/projects" },
    get: { method: "GET", path: "/workspace/projects/:id" },
    update: { method: "PATCH", path: "/workspace/projects/:id" },
    remove: { method: "DELETE", path: "/workspace/projects/:id" },
    startTask: { method: "POST", path: "/workspace/projects/:id/tasks" }
  }
} as const satisfies Record<string, Record<string, OmegaClientRouteSpec>>;

/**
 * Projects (`/workspace/projects`) — create/list/inspect/edit/delete named containers that group
 * conversations, and start a task inside one so it inherits the project's shared context. Each project carries
 * a content-addressed `manifestHash` over its membership + shared instructions (a verifiable, auditable group).
 */
export class OmegaProjectsResource {
  constructor(private readonly t: OmegaTransport) {}

  /** Create a project. Returns `{ project }`. */
  create<T = { project: OmegaProject }>(body: OmegaProjectCreateRequest, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: "/workspace/projects", body, ...overrides(options) });
  }

  /** List my projects. Returns `{ projects }`. */
  list<T = { projects: OmegaProject[] }>(options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/workspace/projects", ...overrides(options) });
  }

  /** Fetch one project + its grouped conversations + their deliverables. Returns `{ project, conversations, deliverables }`. */
  get<T = { project: OmegaProject; conversations: OmegaProjectConversation[]; deliverables: OmegaProjectDeliverable[] }>(
    id: string,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: `/workspace/projects/${seg(id)}`, ...overrides(options) });
  }

  /** Rename / set-or-clear instructions / add-or-remove a conversation. Returns `{ project }`. */
  update<T = { project: OmegaProject }>(id: string, body: OmegaProjectUpdateRequest, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "PATCH", path: `/workspace/projects/${seg(id)}`, body, ...overrides(options) });
  }

  /** Delete a project. Returns `{ deleted, id }`. */
  remove<T = { deleted: boolean; id: string }>(id: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "DELETE", path: `/workspace/projects/${seg(id)}`, ...overrides(options) });
  }

  /** Start a task inside the project (inherits its shared context). Returns `{ project, conversation, sharedContextApplied }`. */
  startTask<T = { project: OmegaProject; conversation: { id: string; title: string }; sharedContextApplied: boolean }>(
    id: string,
    body: OmegaProjectStartTaskRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: `/workspace/projects/${seg(id)}/tasks`, body, ...overrides(options) });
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
