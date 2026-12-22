import { createPrefixedIdentifier } from "../identifiers.js";
import { authorizedHeaders, normalizeServerUrl, AccountAuthError, type FetchLike } from "./attach-client.js";
import type { RedactedSecret } from "../connect/redacted-secret.js";
import { chatInitiatorHeader, type ChatInitiator } from "../chat/run-initiator.js";

/**
 * The HTTP client for an ATTACHED run — a turn the terminal starts but the SERVER executes, under the
 * account, org, memory scope and ledger the attachment named.
 *
 * ## Why a turn goes to the server at all
 *
 * `omega chat` runs the loop in this process. That is the right default for local work and it is
 * exactly wrong for an attached one, because every property the attachment promises is a property only
 * the server can hold:
 *
 *   - **Memory.** A local turn writes to a JSON file next to the workspace. It is not in the org layer,
 *     no teammate will ever recall it, and nothing recalled on another surface can reach it. The
 *     end-to-end proof measured precisely this: a real TUI turn wrote
 *     `<workspace>/.omega/chat-memory.json` while the server's tree kept four events the turn never saw.
 *   - **Metering.** A local turn spends real money at the vendor and reports it to nobody. The same
 *     proof: `ledger events on disk: 2 (unchanged)` after a real, answered, paid-for turn.
 *   - **Scope.** Org isolation is enforced server-side against the resolved principal. A client that
 *     executes its own turn is not inside that boundary, so there is nothing for the boundary to hold.
 *
 * So an attached run is submitted, watched, and read back. The client contributes a Bearer and a prompt
 * and nothing else — no org id, no scope, no account id, no model id it was not told it may select.
 *
 * ## What this client will not do
 *
 * It will not compute a cost. Every number it prints came from the server that charged it. A local
 * estimate that disagrees with the invoice is worse than no number at all.
 *
 * ## The one thing only this client can say
 *
 * A TUI turn and a chat turn enter the server through the SAME route with the same payload, so nothing
 * server-side can tell them apart. `X-Omega-Surface` is therefore the only way a terminal's spend can be
 * named as a terminal's spend in "spend by surface". It is a CLAIM, bounded server-side to the surfaces
 * a client may make, and it attributes a customer's own spend inside their own ledger — it can move no
 * money between accounts and grants nothing. Sending nothing is not neutral: it puts every terminal
 * charge in the rollup's "not recorded on the event" row, which is exactly what the end-to-end proof
 * measured before this line existed.
 */

/** The header the daemon reads a client's own surface claim from (`SURFACE_HEADER`, server-side). */
const SURFACE_HEADER = "x-omega-surface";

/** What this client is. One of the surfaces a client is permitted to claim for itself. */
const TUI_SURFACE = "tui";

/** How the server answered an attached run, once it reached a terminal state. */
export interface AttachedRun {
  readonly conversationId: string;
  /** The managed task that executed it — the id every ledger event for this run is keyed on. */
  readonly taskId?: string;
  readonly status: string;
  /** The assistant's answer, when the run produced one. */
  readonly answer?: string;
  /** Cumulative cost the SERVER recorded for this conversation, in USD. Never computed here. */
  readonly costUsd: number;
  /** Cumulative tokens the SERVER recorded. */
  readonly tokens: number;
  readonly agentId?: string;
}

/** One line of this period's spend, as the server's own rollup reports it. */
export interface UsageByModel {
  readonly modelId: string;
  readonly costMicroUsd: number;
  readonly tokens: number;
  readonly events: number;
  /** Whether the amount came from the published rate card, an upstream price, or our own derivation. */
  readonly pricedFrom?: string;
}

/** This period's spend on the attachment's ledger. */
export interface UsageReport {
  readonly billingAccountId: string;
  /**
   * The server's own statement of WHOSE usage this is — e.g. "Every member's usage on billing account …"
   * versus "Your own usage only (member …)" — carried as `subject.statement` on the response. The console
   * renders it; the terminal must too, because the same numbers are different claims under the two
   * subjects. Absent only from older daemons, where the headline falls back to the bare account id.
   */
  readonly subjectStatement?: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly totalCostMicroUsd: number;
  readonly totalTokens: number;
  readonly runs: number;
  readonly byModel: readonly UsageByModel[];
  /** True when the account exists but has nothing in the period — different from "no ledger". */
  readonly empty: boolean;
}

/** How long to watch a run before giving up on WATCHING it (the run itself is unaffected). */
export interface WatchOptions {
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
  /** Called on every poll with the server's live phase, so a terminal can show progress. */
  readonly onPhase?: (phase: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_POLL_MS = 1_500;
/** Conversation statuses that mean the server is finished with this run, whatever the outcome. */
const TERMINAL_STATUSES = new Set(["done", "completed", "failed", "denied", "canceled", "error"]);

/**
 * Start a run on the server and watch it to a terminal state.
 *
 * `model` is OPTIONAL and, when given, must be a model the attachment offered as selectable — the caller
 * checks that against the roster before calling, so an unavailable model is refused in the terminal with
 * the org's actual options rather than being sent to a server that will refuse it less legibly. The
 * server remains the authority either way; this check exists to give a better error, never to grant one.
 */
export async function runAttached(
  serverUrl: string,
  token: RedactedSecret,
  input: { readonly prompt: string; readonly agentId?: string; readonly initiator?: ChatInitiator },
  fetchImpl: FetchLike,
  watch: WatchOptions = {}
): Promise<AttachedRun> {
  const base = normalizeServerUrl(serverUrl);
  const created = await postJson(base, token, "/workspace/conversations", {
    input: input.prompt,
    ...(input.agentId !== undefined ? { agentId: input.agentId } : {})
  }, fetchImpl, "The server refused to start this run.", {
    [SURFACE_HEADER]: TUI_SURFACE,
    ...(input.initiator !== undefined ? { "x-omega-initiator": chatInitiatorHeader(input.initiator) } : {})
  });

  // The create route answers `{conversation: {...}, firstMessage: {...}}`; older/other shapes put the
  // record at the top level. Read both, because a terminal that cannot find the id it was just given
  // reports "the server started a run it did not name" about a run that started perfectly well — which
  // is worse than a plain failure, since the run is now going and nobody is watching it.
  const conversation = isObject(created.conversation) ? created.conversation : created;
  const conversationId = readString(conversation, "id");
  if (conversationId === undefined) {
    throw new AccountAuthError(500, "The server started a run it did not name.");
  }
  return await watchRun(base, token, conversationId, fetchImpl, watch);
}

/** Poll one conversation until it is terminal, or until the WATCH (not the run) times out. */
export async function watchRun(
  serverUrl: string,
  token: RedactedSecret,
  conversationId: string,
  fetchImpl: FetchLike,
  watch: WatchOptions = {}
): Promise<AttachedRun> {
  const base = normalizeServerUrl(serverUrl);
  const timeoutMs = watch.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollIntervalMs = watch.pollIntervalMs ?? DEFAULT_POLL_MS;
  const now = watch.now ?? (() => Date.now());
  const sleep = watch.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + timeoutMs;

  let last = await getConversation(base, token, conversationId, fetchImpl);
  while (!TERMINAL_STATUSES.has(String(last.status))) {
    if (now() >= deadline) {
      // The run is still going on the server. Say that, rather than reporting a failure that did not
      // happen — and name the conversation so the user can pick the watch back up.
      throw new AccountAuthError(
        504,
        `Still running after ${Math.round(timeoutMs / 1000)}s. The run was NOT stopped; watch it again with \`omega account watch ${conversationId}\`.`
      );
    }
    watch.onPhase?.(String(last.phase ?? last.status));
    await sleep(pollIntervalMs);
    last = await getConversation(base, token, conversationId, fetchImpl);
  }
  return last;
}

async function getConversation(
  base: string,
  token: RedactedSecret,
  conversationId: string,
  fetchImpl: FetchLike
): Promise<AttachedRun & { readonly phase?: string }> {
  const body = await getJson(base, token, `/workspace/conversations/${pathSegment(conversationId)}`, fetchImpl, "Could not read the run.");
  const conversation = (isObject(body.conversation) ? body.conversation : body) as Record<string, unknown>;
  const managed = isObject(conversation.managedExecution) ? conversation.managedExecution : undefined;
  return {
    conversationId,
    ...(managed !== undefined && typeof managed.taskId === "string" ? { taskId: managed.taskId } : {}),
    status: readString(conversation, "status") ?? "unknown",
    ...(optional("phase", readString(conversation, "phase"))),
    ...(optional("answer", latestAssistantText(body))),
    ...(optional("agentId", readString(conversation, "agentId"))),
    costUsd: readNumber(conversation, "costUsd") ?? 0,
    tokens: readNumber(conversation, "tokens") ?? 0
  };
}

/**
 * The newest assistant text in a conversation detail, however the server shaped it.
 *
 * The workspace route answers `{conversation, messages: [{role: "agent", text}], …}`. Earlier shapes used
 * `turns`, and the role has been spelled both `agent` and `assistant`. All of them are read, because the
 * failure this guards against is silent: a run that really answered, printed with no answer, and a user
 * who reasonably concludes the product does not work. Never throws — a moved field must cost the answer
 * line, not the cost line beneath it.
 */
function latestAssistantText(body: Record<string, unknown>): string | undefined {
  const conversation = isObject(body.conversation) ? body.conversation : {};
  const candidates = [body.messages, body.turns, conversation.messages, conversation.turns];
  const entries = candidates.find((value): value is unknown[] => Array.isArray(value) && value.length > 0) ?? [];
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!isObject(entry)) continue;
    const role = readString(entry, "role") ?? readString(entry, "kind");
    if (role === "user" || role === "system") continue;
    const text = readString(entry, "text") ?? readString(entry, "content") ?? readString(entry, "message");
    if (text !== undefined && text.trim().length > 0) {
      return text.trim();
    }
  }
  return undefined;
}

/**
 * This period's spend on the attachment's own ledger, grouped by model.
 *
 * Reads the SERVER's rollup rather than summing anything here. The console, the desktop and this
 * terminal must not be able to disagree about a customer's bill, and the only way to guarantee that is
 * for all three to render one endpoint's arithmetic.
 */
export async function fetchUsage(
  serverUrl: string,
  token: RedactedSecret,
  billingAccountId: string,
  fetchImpl: FetchLike,
  now: () => Date = () => new Date()
): Promise<UsageReport> {
  const base = normalizeServerUrl(serverUrl);
  // The route REQUIRES an explicit `[start, end)` and names the dimension `by`. Both are the server's
  // contract, not this client's preference: asking without them is a coded 400, and `dimension=model` is
  // silently ignored in favour of the default. Measured against a live daemon — the shape a terminal
  // "obviously" sends is the shape that fails.
  const window = currentMonthWindow(now());
  const query = new URLSearchParams({ start: window.start, end: window.end, by: "model" });
  const path = `/billing/accounts/${pathSegment(billingAccountId)}/usage/attribution?${query.toString()}`;
  const body = await getJson(base, token, path, fetchImpl, "Could not read this period's usage.");
  const period = isObject(body.period) ? body.period : {};
  const totals = isObject(body.totals) ? body.totals : {};
  const subject = isObject(body.subject) ? body.subject : {};
  const rows = Array.isArray(body.rows) ? body.rows : [];
  const byModel = rows
    .filter(isObject)
    .map((row): UsageByModel => ({
      // An unattributed row carries no model. Name it rather than dropping it: spend we cannot attribute
      // is a fact the customer is entitled to see.
      modelId: readString(row, "key") ?? "(no model recorded)",
      costMicroUsd: readNumber(row, "costMicroUsd") ?? 0,
      tokens: readNumber(row, "tokens") ?? 0,
      events: readNumber(row, "events") ?? 0
    }))
    .filter((row) => row.costMicroUsd > 0 || row.tokens > 0)
    .sort((left, right) => right.costMicroUsd - left.costMicroUsd || left.modelId.localeCompare(right.modelId));

  return {
    billingAccountId,
    // `subject.statement` is present on every current daemon; `optional` keeps older ones compiling down
    // to the fallback headline rather than to an `undefined` the renderer has to re-check.
    ...optional("subjectStatement", readString(subject, "statement")),
    // The server's echo of the window is preferred over the one we asked for: if it ever narrows or
    // normalizes a period, the terminal must print what was actually read, not what it requested.
    periodStart: readString(period, "start") ?? window.start,
    periodEnd: readString(period, "end") ?? window.end,
    totalCostMicroUsd: readNumber(totals, "costMicroUsd") ?? 0,
    totalTokens: readNumber(totals, "tokens") ?? 0,
    runs: readNumber(totals, "runs") ?? 0,
    byModel,
    empty: byModel.length === 0
  };
}

/**
 * The `[start, end)` window "this period" means: the current UTC calendar month.
 *
 * A window is not a price, so choosing one here breaks no rule about the client never computing money —
 * every figure inside it still comes from the server. The month is chosen because it is the period an
 * invoice is cut on, and it is stated in the output so nobody has to infer which days were counted.
 */
function currentMonthWindow(now: Date): { readonly start: string; readonly end: string } {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return { start: start.toISOString(), end: end.toISOString() };
}

async function postJson(
  base: string,
  token: RedactedSecret,
  path: string,
  body: unknown,
  fetchImpl: FetchLike,
  fallback: string,
  extraHeaders: Readonly<Record<string, string>> = {}
): Promise<Record<string, unknown>> {
  const response = await fetchImpl(`${base}${path}`, {
    method: "POST",
    headers: authorizedHeaders(token, {
      "content-type": "application/json",
      "idempotency-key": idempotencyKey(),
      ...extraHeaders
    }),
    body: JSON.stringify(maskServerPostBody(path, body as JsonObject, [token.reveal()]))
  });
  return await readOrThrow(response, fallback);
}

async function getJson(
  base: string,
  token: RedactedSecret,
  path: string,
  fetchImpl: FetchLike,
  fallback: string
): Promise<Record<string, unknown>> {
  const response = await fetchImpl(`${base}${path}`, { method: "GET", headers: authorizedHeaders(token) });
  return await readOrThrow(response, fallback);
}

async function readOrThrow(response: Response, fallback: string): Promise<Record<string, unknown>> {
  if (response.status === 401) {
    throw new AccountAuthError(401, "This session is no longer valid. Run `omega account login` again.");
  }
  const text = await response.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = text.length > 0 ? JSON.parse(text) as Record<string, unknown> : {};
  } catch {
    parsed = {};
  }
  if (!response.ok) {
    throw new AccountAuthError(response.status, serverMessage(parsed) ?? `${fallback} (HTTP ${response.status})`);
  }
  return parsed;
}

/** The server's own words for a failure. A terminal relaying its own guess is how a user chases a ghost. */
function serverMessage(body: Record<string, unknown>): string | undefined {
  const error = body.error;
  if (typeof error === "string") return error;
  if (isObject(error) && typeof error.message === "string") return error.message;
  if (typeof body.message === "string") return body.message;
  return undefined;
}

/**
 * A per-request idempotency key. The workspace create route requires one; a retried submit that reused
 * the key would be one run, and a retried submit that generated a new one would be two — which is the
 * same double-charge shape as the usage route dropping its `eventId`.
 */
function idempotencyKey(): string {
  return createPrefixedIdentifier("omega-cli");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readNumber(source: Record<string, unknown>, key: string): number | undefined {
  const value = source[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function optional<K extends string>(key: K, value: string | undefined): Record<K, string> | Record<string, never> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, string>);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import type { JsonObject } from "@omega/core";
import { maskServerPostBody } from "../omega-server-client.js";
import { pathSegment } from "../path-segment.js";
