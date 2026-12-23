// The serve side of a run's assistant (preset) decision: one concern. Every request that starts a run on Studio (from the Studio
// routes, the LangGraph, MCP and A2A mounts, a channel or a schedule) carries `x-omega-preset-decision`: for each run it starts, in
// request order, the one preset that run will use (the named one, else the entry's default, else the preset a rerun repeats; null
// when it uses none) and whether its caller may read that preset's details (`assistants:read`). Studio resolves the preset itself,
// refuses a start whose preset is not the decided one or that carries no decision, and answers a preset the caller may not read as
// an unknown id (studio presets/decision.ts). Only the one preset each run uses is asked about; no other preset is read or decided.

import { findOperation } from "@omega/studio-protocol";
import { servePresetReadable, type ServeAuthHandlers, type ServePrincipal } from "./auth/actions.js";

export const PRESET_DECISION_HEADER = "x-omega-preset-decision";

/** The Studio operations that start a run whose preset Studio resolves; every one of them carries a decision. */
export const PRESET_DECISION_OPERATIONS: ReadonlySet<string> = new Set([
  "createRun", "createRunBatch", "createThreadRun", "createRunStream", "createThreadRunStream", "rerunRun", "forkRun",
  "sendChatMessage", "editChatMessage", "retryChatReply", "startExperiment"
]);

/** What the decision reads from the store: an entry's default preset, a thread's entry, and the preset a stored run used. */
export interface PresetRunSource {
  /** The entry a run with no entry named runs (the project's default runnable entry). */
  readonly defaultEntryId: () => string | undefined;
  readonly defaultPresetOf: (entryId: string) => string | null;
  readonly threadEntryOf: (threadId: string) => string | null | undefined;
  /** The entry and preset id of a stored run; undefined when there is none. */
  readonly runOf: (runId: string) => Promise<{ readonly entryId: string | null; readonly presetId: string | null } | undefined>;
}

/**
 * Decides one Studio request for `principal`: the header value for a request that starts a run, or undefined for any other
 * request. `body` is the request's JSON body as sent (text or bytes); an unreadable one decides nothing (Studio refuses it).
 */
export type ServePresetDecider = (auth: ServeAuthHandlers | undefined, principal: ServePrincipal | undefined, method: string, pathname: string,
  body: string | Uint8Array | undefined) => Promise<string | undefined>;

type Json = Record<string, unknown>;
const object = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const own = (value: unknown, key: string): unknown => object(value) && Object.hasOwn(value, key) ? value[key] : undefined;
const text = (value: unknown): string | undefined => typeof value === "string" && value.length > 0 ? value : undefined;

/** The preset a run of `entryId` named `ref` resolves to (presets/resolve.ts): absent is the entry's default, null and the entry's own id with no version are none. */
function candidate(source: PresetRunSource, entryId: string | undefined, ref: unknown): string | null {
  if (ref === undefined) return entryId === undefined ? null : source.defaultPresetOf(entryId);
  const id = text(own(ref, "id"));
  if (id === undefined) return null;
  return id === entryId && own(ref, "version") === undefined ? null : id;
}

function segment(pathname: string, index: number): string | undefined {
  try { return text(decodeURIComponent(pathname.split("/")[index] ?? "")); } catch { return undefined; }
}

/** The one preset each run `operationId` starts would use, in request order. */
export async function presetCandidates(source: PresetRunSource, operationId: string, pathname: string, body: unknown): Promise<Array<string | null>> {
  const threadEntry = (threadId: string | undefined) => (threadId === undefined ? undefined : source.threadEntryOf(threadId) ?? undefined);
  const entryOf = (request: unknown, threadId?: string) => threadEntry(threadId) ?? text(own(request, "entry")) ?? source.defaultEntryId();
  switch (operationId) {
    case "createRun": case "createRunStream": case "startExperiment":
      return [candidate(source, entryOf(body), own(body, "preset"))];
    case "createThreadRun": case "createThreadRunStream":
      return [candidate(source, entryOf(body, segment(pathname, 4)), own(body, "preset"))];
    case "createRunBatch": {
      const runs = own(body, "runs");
      return Array.isArray(runs) ? runs.map(run => candidate(source, entryOf(run, text(own(run, "threadId"))), own(run, "preset"))) : [];
    }
    case "rerunRun": {
      // "Run again" repeats the run's own preset, or none (presets/rerun.ts).
      const run = await source.runOf(segment(pathname, 4) ?? "");
      return [run?.presetId ?? null];
    }
    case "forkRun": {
      const run = await source.runOf(segment(pathname, 4) ?? "");
      // A fork that names a preset resolves it as a preset of the run's entry. One that names none keeps the run's own preset, as a
      // rerun does (fork/fork-plan.ts), so it is decided on that one.
      if (own(body, "preset") === undefined) return [run?.presetId ?? null];
      return [candidate(source, run?.entryId ?? undefined, own(body, "preset"))];
    }
    case "sendChatMessage": case "editChatMessage": case "retryChatReply":
      return [candidate(source, threadEntry(segment(pathname, 4)) ?? source.defaultEntryId(), own(body, "preset"))];
    default:
      return [];
  }
}

/** The header value: each candidate with the caller's read decision on it (a run that uses none needs no read). */
export async function presetDecisionHeader(candidates: ReadonlyArray<string | null>, readable: (presetId: string) => Promise<boolean>): Promise<string> {
  const decided = new Map<string, boolean>();
  const decisions: Array<{ id: string | null; readable: boolean }> = [];
  for (const id of candidates) {
    if (id === null) { decisions.push({ id: null, readable: true }); continue; }
    if (!decided.has(id)) decided.set(id, await readable(id));
    decisions.push({ id, readable: decided.get(id)! });
  }
  return JSON.stringify(decisions);
}

/** A request's path with no slash at its end, as the operations are declared; a path of slashes alone is "/". */
export function withoutTrailingSlashes(pathname: string): string {
  let end = pathname.length;
  while (end > 0 && pathname[end - 1] === "/") end -= 1;
  return pathname.slice(0, end) || "/";
}

/**
 * The decider every serve mount uses. No auth handlers: every caller may read every preset. Handlers and no principal: none
 * (fail closed). Otherwise the one read decision (`servePresetReadable`).
 */
export function servePresetDecider(source: PresetRunSource): ServePresetDecider {
  return async (handlers, principal, method, pathname, body) => {
    const operationId = findOperation(method.toLowerCase(), withoutTrailingSlashes(pathname))?.operationId;
    if (operationId === undefined || !PRESET_DECISION_OPERATIONS.has(operationId)) return undefined;
    let parsed: unknown;
    try { parsed = body === undefined || body.length === 0 ? {} : JSON.parse(typeof body === "string" ? body : Buffer.from(body).toString("utf8")); } catch { parsed = undefined; }
    const candidates = parsed === undefined ? [] : await presetCandidates(source, operationId, pathname, parsed);
    return presetDecisionHeader(candidates, async (presetId) => handlers === undefined ? true
      : principal === undefined ? false : servePresetReadable(handlers, principal, presetId));
  };
}

/** Sets a Studio request's decision header from `decide` (a mount's own client call); never one the request already held. */
export async function setPresetDecision(headers: Headers, decide: ((method: string, pathname: string, body: string | Uint8Array | undefined) => Promise<string | undefined>) | undefined,
  method: string, pathname: string, body: unknown): Promise<void> {
  headers.delete(PRESET_DECISION_HEADER);
  if (decide === undefined) return;
  const value = await decide(method, pathname, typeof body === "string" || body instanceof Uint8Array ? body : undefined);
  if (value !== undefined) headers.set(PRESET_DECISION_HEADER, value);
}
