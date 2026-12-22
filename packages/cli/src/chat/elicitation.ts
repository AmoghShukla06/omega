import path from "node:path";
import { resolveChatStateDirectory } from "./state-directory.js";
import {
  FilePermissionStore,
  createId,
  nowIso,
  type JsonObject,
  type PermissionRequestRecord,
  type PermissionStore,
  type ToolName
} from "@omega/core";

/**
 * W3-02 — MCP elicitation as a GATED request routed through the durable permission queue. One
 * concern: model one MCP `elicitation/create` request (message + a flat, primitive-only JSON schema),
 * validate the operator's answer, and mirror the exchange into the security kernel's permission queue
 * (`.omega/tool-permissions.json`) so it is answerable in the TUI as a native Ink form AND out-of-band
 * from `omega permissions list|approve|reject|watch` after the TUI dies — a live session drains the
 * decision back to the blocked server call (`pollElicitations`); an exited session leaves a durable,
 * auditable record of what was asked.
 *
 * Elicitation is human-review only (that policy lives in `approval-gate.ts`). Field VALUES are never
 * written to the queue file — only the schema, action, and answered field NAMES — so an out-of-band
 * ACCEPT is honored only when it needs no required values (a boolean `omega permissions approve`
 * cannot type a form); everything else out-of-band is a decline/cancel.
 */

/** Versioned protocol id stamped into every queued elicitation record's metadata. */
export const ELICITATION_PROTOCOL = "omega-mcp-elicitation/v1";

/** The synthetic tool name the queue records elicitations under (so `omega permissions list` groups them). */
const ELICITATION_TOOL_NAME = "mcp_elicitation" as ToolName;

/** The reviewer id stamped when the TUI form (not an out-of-band `omega permissions` call) answers. */
export const ELICITATION_FORM_REVIEWER = "tui-elicitation-form";

export type ElicitationFieldKind = "string" | "number" | "integer" | "boolean" | "enum";

export interface ElicitationEnumOption {
  readonly value: string;
  readonly label: string;
}

/** One primitive property of an elicitation schema, flattened into a form field. */
export interface ElicitationField {
  readonly name: string;
  readonly kind: ElicitationFieldKind;
  /** Human label (schema `title`, else the property name). */
  readonly title: string;
  readonly description?: string;
  readonly required: boolean;
  /** Enum choices (only for `kind: "enum"`). */
  readonly options?: readonly ElicitationEnumOption[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly format?: string;
  readonly default?: string | number | boolean;
}

/** A parsed elicitation ready to render/queue. */
export interface ElicitationRequest {
  readonly id: string;
  readonly serverName: string;
  readonly message: string;
  readonly fields: readonly ElicitationField[];
}

/** The raw `elicitation/create` params an MCP server sends (schema is JSON, hence `unknown`). */
export interface RawElicitationRequest {
  readonly serverName: string;
  readonly message: string;
  readonly requestedSchema?: unknown;
  /** Optional explicit id (else one is minted); lets the producer correlate its call. */
  readonly id?: string;
  /** Cancels the pending form when the MCP tool call is interrupted or the client closes. */
  readonly signal?: AbortSignal;
}

export type ElicitationContentValue = string | number | boolean;
export type ElicitationContent = Readonly<Record<string, ElicitationContentValue>>;

/** The MCP result for an elicitation: accept carries content, decline/cancel carry none. */
export interface ElicitationResult {
  readonly action: "accept" | "decline" | "cancel";
  readonly content?: ElicitationContent;
}

/** Raw values collected from a form (text inputs are strings; toggles/selects native). */
export type ElicitationRawValues = Readonly<Record<string, string | boolean | undefined>>;

export interface ElicitationValidationError {
  readonly field: string;
  readonly message: string;
}

export type ElicitationValidation =
  | { readonly ok: true; readonly content: ElicitationContent }
  | { readonly ok: false; readonly errors: readonly ElicitationValidationError[] };
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseField(name: string, raw: unknown, required: boolean): ElicitationField {
  const schema = asRecord(raw) ?? {};
  const type = typeof schema["type"] === "string" ? (schema["type"] as string) : "string";
  const title = typeof schema["title"] === "string" && schema["title"].length > 0 ? (schema["title"] as string) : name;
  const description = typeof schema["description"] === "string" ? (schema["description"] as string) : undefined;
  const enumValues = Array.isArray(schema["enum"]) ? (schema["enum"] as unknown[]) : undefined;
  const base = { name, title, required, ...(description !== undefined ? { description } : {}) };
  if (enumValues !== undefined && enumValues.length > 0) {
    const enumNames = Array.isArray(schema["enumNames"]) ? (schema["enumNames"] as unknown[]) : undefined;
    const options = enumValues.map((value, i): ElicitationEnumOption => {
      const v = String(value);
      const label = enumNames !== undefined && typeof enumNames[i] === "string" ? (enumNames[i] as string) : v;
      return { value: v, label };
    });
    return { ...base, kind: "enum", options, ...defaultOf(schema, "string") };
  }
  if (type === "boolean") return { ...base, kind: "boolean", ...defaultOf(schema, "boolean") };
  if (type === "integer" || type === "number") {
    return {
      ...base,
      kind: type === "integer" ? "integer" : "number",
      ...numberBound(schema, "minimum"),
      ...numberBound(schema, "maximum"),
      ...defaultOf(schema, "number")
    };
  }
  return {
    ...base,
    kind: "string",
    ...numberBound(schema, "minLength"),
    ...numberBound(schema, "maxLength"),
    ...(typeof schema["format"] === "string" ? { format: schema["format"] as string } : {}),
    ...defaultOf(schema, "string")
  };
}

function numberBound(schema: Record<string, unknown>, key: string): Record<string, number> {
  const value = schema[key];
  return typeof value === "number" && Number.isFinite(value) ? { [key]: value } : {};
}

function defaultOf(schema: Record<string, unknown>, want: "string" | "number" | "boolean"): { default?: string | number | boolean } {
  const value = schema["default"];
  if (want === "boolean" && typeof value === "boolean") return { default: value };
  if (want === "number" && typeof value === "number") return { default: value };
  if (want === "string" && (typeof value === "string" || typeof value === "number" || typeof value === "boolean")) return { default: value };
  return {};
}

/** Convert an MCP `elicitation/create` request into a renderable/queueable model (never throws). */
export function parseElicitationSchema(raw: RawElicitationRequest): ElicitationRequest {
  const schema = asRecord(raw.requestedSchema);
  const properties = schema !== undefined ? asRecord(schema["properties"]) : undefined;
  const required = schema !== undefined && Array.isArray(schema["required"])
    ? new Set((schema["required"] as unknown[]).filter((v): v is string => typeof v === "string"))
    : new Set<string>();
  const fields = properties === undefined
    ? []
    : Object.keys(properties).map((name) => parseField(name, properties[name], required.has(name)));
  return {
    id: raw.id !== undefined && raw.id.length > 0 ? raw.id : createId("elicit"),
    serverName: raw.serverName,
    message: raw.message,
    fields
  };
}
/** Coerce+validate one present value; returns the typed value or an error message. */
function coerceFieldValue(field: ElicitationField, raw: string | boolean): ElicitationContentValue | { readonly error: string } {
  const t = field.title;
  if (field.kind === "boolean") {
    return typeof raw === "boolean" ? raw : /^(true|yes|1|on)$/i.test(String(raw).trim());
  }
  const str = String(raw).trim();
  if (field.kind === "number" || field.kind === "integer") {
    const num = Number(str);
    if (!Number.isFinite(num)) return { error: `${t} must be a number` };
    if (field.kind === "integer" && !Number.isInteger(num)) return { error: `${t} must be a whole number` };
    if (field.minimum !== undefined && num < field.minimum) return { error: `${t} must be ≥ ${field.minimum}` };
    if (field.maximum !== undefined && num > field.maximum) return { error: `${t} must be ≤ ${field.maximum}` };
    return num;
  }
  if (field.kind === "enum") {
    return field.options !== undefined && !field.options.some((option) => option.value === str)
      ? { error: `${t} must be one of the offered choices` }
      : str;
  }
  if (field.minLength !== undefined && str.length < field.minLength) return { error: `${t} needs at least ${field.minLength} character(s)` };
  if (field.maxLength !== undefined && str.length > field.maxLength) return { error: `${t} must be at most ${field.maxLength} character(s)` };
  return str;
}

/** Validate raw form values against the fields, coercing numbers/booleans; required fields must be present. */
export function validateElicitationValues(fields: readonly ElicitationField[], values: ElicitationRawValues): ElicitationValidation {
  const errors: ElicitationValidationError[] = [];
  const content: Record<string, ElicitationContentValue> = {};
  for (const field of fields) {
    const raw = values[field.name];
    if (raw === undefined || (typeof raw === "string" && raw.length === 0)) {
      if (field.required) errors.push({ field: field.name, message: `${field.title} is required` });
      continue;
    }
    const value = coerceFieldValue(field, raw);
    if (typeof value === "object") {
      errors.push({ field: field.name, message: value.error });
    } else {
      content[field.name] = value;
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, content };
}

export const acceptElicitation = (content: ElicitationContent): ElicitationResult => ({ action: "accept", content });
export const declineElicitation = (): ElicitationResult => ({ action: "decline" });
export const cancelElicitation = (): ElicitationResult => ({ action: "cancel" });
/** The security kernel's queue file for `workspaceRoot` (same path `omega permissions` uses by default). */
export function elicitationStorePath(workspaceRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveChatStateDirectory(workspaceRoot, env), "tool-permissions.json");
}

/** A `FilePermissionStore` bound to the queue file for `workspaceRoot`. */
export function openElicitationQueue(workspaceRoot: string, env: NodeJS.ProcessEnv = process.env): PermissionStore {
  return new FilePermissionStore(elicitationStorePath(workspaceRoot, env));
}

/** The schema (never values) recorded in the queue so a watcher can see what was asked. */
function schemaMetadata(request: ElicitationRequest): JsonObject {
  return {
    protocol: ELICITATION_PROTOCOL,
    kind: "mcp-elicitation",
    server: request.serverName,
    message: request.message,
    fields: request.fields.map((field) => ({
      name: field.name,
      kind: field.kind,
      title: field.title,
      required: field.required,
      ...(field.options !== undefined ? { options: field.options.map((option) => option.value) } : {})
    }))
  };
}

/** Build the pending queue record for an elicitation (pure — no values, only the schema). */
export function buildElicitationRecord(request: ElicitationRequest, sessionId: string): PermissionRequestRecord {
  const timestamp = nowIso();
  const summary = request.message.replace(/\s+/g, " ").trim().slice(0, 140);
  return {
    id: createId("perm_req"),
    status: "pending",
    toolName: ELICITATION_TOOL_NAME,
    callId: request.id,
    runId: `elicit-${sessionId}`,
    traceId: request.id,
    agentId: "mcp-elicitation",
    sessionId,
    reason: `MCP server "${request.serverName}" asks for input: ${summary || "(no message)"}`,
    arguments: {},
    argumentKeys: [],
    permissions: [],
    requestedAt: timestamp,
    updatedAt: timestamp,
    metadata: schemaMetadata(request)
  };
}

/**
 * Map an out-of-band queue decision to an elicitation result. reject→decline, expire→cancel;
 * approve→accept ONLY when no required field needs a value we cannot collect from a boolean
 * `omega permissions approve` (else fail-closed decline — never fabricated content).
 */
export function decisionToElicitationResult(request: ElicitationRequest, record: PermissionRequestRecord): ElicitationResult | undefined {
  if (record.status === "pending") return undefined;
  if (record.status === "rejected") return declineElicitation();
  if (record.status === "expired") return cancelElicitation();
  const validation = validateElicitationValues(request.fields, {});
  return validation.ok ? acceptElicitation(validation.content) : declineElicitation();
}

/** A short, value-free receipt line for a settled elicitation (never echoes field values). */
export function formatElicitationReceipt(request: ElicitationRequest, result: ElicitationResult, outOfBand: boolean): string {
  const ref = ` · recorded in the permission queue${outOfBand ? " · answered via omega permissions" : ""}`;
  if (result.action === "accept") {
    const n = result.content !== undefined ? Object.keys(result.content).length : 0;
    return `✓ elicitation answered — replied to "${request.serverName}" with ${n} field${n === 1 ? "" : "s"}${ref}`;
  }
  if (result.action === "decline") return `✓ elicitation declined — told "${request.serverName}" no${ref}`;
  return `⊘ elicitation cancelled — "${request.serverName}" got no answer${ref}`;
}
export interface ElicitationControllerDeps {
  readonly store: PermissionStore;
  readonly sessionId: () => string;
  /** Emit a system-message receipt line (the live controller wires `handlers.onMessage`). */
  readonly emitReceipt: (line: string) => void;
}

/** Push a newly-opened elicitation to the TUI form surface (undefined ⇒ headless / no form). */
export type ElicitationSurface = (request: ElicitationRequest) => void;

/** The controller the live controller attaches; `tuiElicitationOf` narrows it back out. */
export interface TuiElicitationController {
  /** MCP server → operator: enqueue durably, surface the form, resolve on form or out-of-band answer. */
  requestElicitation(raw: RawElicitationRequest): Promise<ElicitationResult>;
  /** The App registers (or clears) its form surface; pending requests replay to a fresh surface. */
  onElicitation(surface: ElicitationSurface | undefined): void;
  /** The TUI form answered a pending elicitation. */
  resolveElicitation(id: string, result: ElicitationResult): void;
  /** Drain out-of-band queue decisions into still-blocked in-process waiters. */
  pollElicitations(): Promise<void>;
  /** Open elicitations awaiting an answer (surface replay / tests). */
  pendingElicitations(): readonly ElicitationRequest[];
}

interface PendingElicitation {
  readonly request: ElicitationRequest;
  readonly recordId: string;
  readonly resolve: (result: ElicitationResult) => void;
}

export function createTuiElicitationController(deps: ElicitationControllerDeps): TuiElicitationController {
  const pending = new Map<string, PendingElicitation>();
  let surface: ElicitationSurface | undefined;

  // Resolve exactly once (form + poll can race); record the decision best-effort (never fail the
  // server call on a queue-write race), receipt it, and hand the result back to the blocked call.
  const settle = async (entry: PendingElicitation, result: ElicitationResult, outOfBand: boolean): Promise<void> => {
    if (!pending.delete(entry.request.id)) return;
    if (entry.recordId.length > 0) {
      await deps.store.updateRequest(entry.recordId, {
        status: result.action === "accept" ? "approved" : result.action === "cancel" ? "expired" : "rejected",
        decidedAt: nowIso(),
        reviewerId: ELICITATION_FORM_REVIEWER,
        decisionReason: `elicitation ${result.action}`,
        metadata: { action: result.action, answeredKeys: result.content !== undefined ? Object.keys(result.content) : [] }
      }).catch(() => undefined);
    }
    deps.emitReceipt(formatElicitationReceipt(entry.request, result, outOfBand));
    entry.resolve(result);
  };

  return {
    async requestElicitation(raw) {
      const request = parseElicitationSchema(raw);
      // Queue unavailable → still surface the form; the durable record is best-effort audit.
      const recordId = await deps.store.createRequest(buildElicitationRecord(request, deps.sessionId()))
        .then((created) => created.id).catch(() => "");
      if (surface === undefined) {
        // Headless (no interactive form): fail closed — decline, recorded, never blocked forever.
        const entry: PendingElicitation = { request, recordId, resolve: () => undefined };
        pending.set(request.id, entry);
        await settle(entry, declineElicitation(), false);
        return declineElicitation();
      }
      let abort: (() => void) | undefined;
      const answered = new Promise<ElicitationResult>((resolve) => {
        pending.set(request.id, { request, recordId, resolve });
        if (raw.signal !== undefined) {
          const onAbort = (): void => {
            raw.signal?.removeEventListener("abort", onAbort);
            abort = undefined;
            void settle({ request, recordId, resolve }, cancelElicitation(), false);
          };
          if (raw.signal.aborted) onAbort();
          else {
            raw.signal.addEventListener("abort", onAbort, { once: true });
            abort = () => raw.signal?.removeEventListener("abort", onAbort);
          }
        }
      });
      if (pending.has(request.id)) surface(request);
      const result = await answered;
      abort?.();
      return result;
    },
    onElicitation(next) {
      surface = next;
      if (next !== undefined) for (const entry of pending.values()) next(entry.request); // replay to a fresh surface
    },
    resolveElicitation(id, result) {
      const entry = pending.get(id);
      if (entry !== undefined) void settle(entry, result, false);
    },
    async pollElicitations() {
      for (const entry of [...pending.values()]) {
        if (entry.recordId.length === 0) continue;
        const record = await deps.store.getRequest(entry.recordId).catch(() => undefined);
        const result = record !== undefined ? decisionToElicitationResult(entry.request, record) : undefined;
        if (result !== undefined) await settle(entry, result, true);
      }
    },
    pendingElicitations() {
      return [...pending.values()].map((entry) => entry.request);
    }
  };
}

/**
 * Narrow a controller's attached elicitation surface back out (the live controller attaches it via
 * `Object.assign` as `elicitation`, keeping `ChatTuiController` unchanged — same pattern as
 * `tuiSteerOf`/`tuiTurnQueueOf`). Returns undefined for controllers without one (mock/demo).
 */
export function tuiElicitationOf(controller: unknown): TuiElicitationController | undefined {
  const candidate = typeof controller === "object" && controller !== null
    ? (controller as { elicitation?: unknown }).elicitation
    : undefined;
  const shape = candidate as Partial<TuiElicitationController> | undefined;
  return shape !== undefined && typeof shape.onElicitation === "function" && typeof shape.resolveElicitation === "function"
    ? (candidate as TuiElicitationController)
    : undefined;
}
