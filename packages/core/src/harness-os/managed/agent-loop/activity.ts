import { redactFindings, scanSecretsAndPii } from "../../../harness-os-memory-guards.js";
import { OMEGA_NESTED_MODEL_PROVIDER_METADATA_KEY } from "../../../spend-budget.js";
import type { JsonObject, JsonValue, ToolCall, ToolDefinition } from "../../../types.js";
import { approvalActionSummary } from "../approval-action.js";
import { isSensitiveSecretFieldName } from "../../../secret-redaction.js";
import type { CommandPlanStep, ManagedTaskExecutionContext } from "../types.js";

const REDACTED_VALUE = "[redacted]";

/** Values that are payloads, rather than useful live-activity coordinates (credentials: {@link isManagedCredentialKey}). */
const REDACTED_ARGUMENT_KEYS = /^(?:base64|bytes|data|html|image|markdown|new[-_]?string|old[-_]?string|screenshot|(?:[a-z0-9_-]*(?:body|code|content|contents|diff|patch|payload|source|stdin)))$/i;

/** Containers of credentials the managed feed withholds whole, under any prefix (`responseHeaders`, `setCookie`). */
const MANAGED_CREDENTIAL_KEY = /^[a-z0-9_-]*(?:auth(?:orization)?|bearer|cookies?|credentials?|env(?:ironment)?|headers?|storage[-_]?state)$/i;
const TOKEN_COUNT_KEY = /tokens|token[-_]?(?:count|budget|limit|usage|used|total)/i;

/**
 * Whether the managed feed withholds `value` under `key`, in a tool's arguments and in its result alike: the core's
 * credential name rule (`secretAccessKey`, `apiKeys`, `passphrase`, `aws_secret_access_key`) plus the containers above.
 * A count under a token-count name (`promptTokens`) is usage evidence and stays.
 */
export function isManagedCredentialKey(key: string, value?: JsonValue): boolean {
  if (typeof value === "number" && regExpTest(TOKEN_COUNT_KEY, key)) return false;
  return isSensitiveSecretFieldName(key) || regExpTest(MANAGED_CREDENTIAL_KEY, key);
}

const PRIVATE_INPUT_TOOL = /(?:^|_)(?:type|fill|fill_form|input|select)(?:_|$)/i;
const PRIVATE_INPUT_KEY = /^(?:text|value|values)$/i;
const URL_ARGUMENT_KEY = /^(?:endpoint|href|uri|url)$/i;

/**
 * Produce the canonical command displayed by both `step_started` and `step_completed`.
 * Authorization continues to hash the complete arguments; this projection is only bounded activity
 * metadata, so payload bodies, credentials, and private browser/form input never enter the task feed.
 */
export function managedToolCommand(toolName: string, args: JsonObject): readonly [string, string] {
  return [toolName, approvalActionSummary(activityArguments(toolName, args))];
}

/** Adapt a managed tool call to the existing command-plan-shaped `beginStep` protocol. */
export function managedToolStep(toolName: string, args: JsonObject): CommandPlanStep {
  const [command, summary] = managedToolCommand(toolName, args);
  return { command, args: [summary] };
}

/**
 * Wrap the effective managed toolkit at its physical execution boundary. Runtime approval,
 * authorization, and durable-journal admission all happen before `ToolRegistry` invokes this body.
 */
export class ManagedToolActivityTracker {
  private nextIndex: number;
  private readonly rootSessionId: string;
  private readonly reservations = new Map<string, number[]>();
  private readonly nestedRuntimeToolNames = new Set<string>();
  private readonly suppressedIndexes = new Set<number>();

  constructor(
    private readonly ctx: ManagedTaskExecutionContext,
    initialIndex: number
  ) {
    this.nextIndex = initialIndex;
    this.rootSessionId = ctx.task.id;
  }

  /** Reserve terminal evidence indices in provider order before concurrent dispatch begins. */
  reserveTurn(sessionId: string, calls: readonly ToolCall[]): void {
    if (sessionId !== this.rootSessionId) return;
    const suppressTurn = calls.some((call) => this.nestedRuntimeToolNames.has(call.name));
    for (const call of calls) {
      const key = reservationKey(sessionId, call.id);
      const queue = this.reservations.get(key) ?? [];
      const index = this.nextIndex;
      queue.push(index);
      if (suppressTurn) this.suppressedIndexes.add(index);
      this.nextIndex += 1;
      this.reservations.set(key, queue);
    }
  }

  wrap(tool: ToolDefinition): ToolDefinition {
    const execute = tool.execute.bind(tool);
    const startsNestedRuntime =
      tool.annotations?.metadata?.[OMEGA_NESTED_MODEL_PROVIDER_METADATA_KEY] === true;
    if (startsNestedRuntime) this.nestedRuntimeToolNames.add(tool.name);
    return {
      ...tool,
      execute: async (input, context) => {
        // Nested members commit through the shared, ordered evidence tail. Provider-bearing tools can
        // insert that nested evidence before their own terminal result, so neither path may claim a
        // root activity index before the final evidence order is known.
        if (context.sessionId !== this.rootSessionId || startsNestedRuntime) {
          return execute(input, context);
        }
        const callId = typeof input.callId === "string" ? input.callId : undefined;
        const reserved = callId === undefined
          ? undefined
          : this.takeReservation(reservationKey(context.sessionId, callId));
        if (reserved !== undefined && this.suppressedIndexes.delete(reserved)) {
          return execute(input, context);
        }
        const index = reserved ?? this.nextIndex;
        if (reserved === undefined) this.nextIndex += 1;
        await this.ctx.beginStep?.(managedToolStep(tool.name, input), index, { reservedIndex: true });
        return execute(input, context);
      }
    };
  }

  /** Keep future starts aligned after a turn commits denied/replayed calls that skipped tool bodies. */
  advanceThrough(nextIndex: number): void {
    this.nextIndex = Math.max(this.nextIndex, nextIndex);
    for (const index of this.suppressedIndexes) {
      if (index < nextIndex) this.suppressedIndexes.delete(index);
    }
    for (const [key, queue] of this.reservations) {
      const pending = queue.filter((index) => index >= nextIndex);
      if (pending.length === 0) {
        this.reservations.delete(key);
      } else if (pending.length !== queue.length) {
        this.reservations.set(key, pending);
      }
    }
  }

  private takeReservation(key: string): number | undefined {
    const queue = this.reservations.get(key);
    const index = queue?.shift();
    if (queue?.length === 0) this.reservations.delete(key);
    return index;
  }
}

function reservationKey(sessionId: string, callId: string): string {
  return `${sessionId}\u0000${callId}`;
}

function activityArguments(toolName: string, args: JsonObject): JsonObject {
  return sanitizeObject(toolName, args);
}

/**
 * The managed activity redactor, exposed for the ONE observability seam (`observations.ts`) so runtime
 * trace payloads are reduced by exactly the rules that keep credentials, payload bodies and private form
 * input out of the durable step feed. One redactor, not two: a second implementation is a second thing to
 * get wrong.
 */
export function redactActivityPayload(value: JsonObject, toolName = ""): JsonObject {
  return sanitizeObject(toolName, value);
}

function sanitizeObject(toolName: string, value: JsonObject): JsonObject {
  const safe: Record<string, JsonValue> = {};
  for (const key of Object.keys(value)) {
    if (key === "callId") continue;
    const item = value[key];
    if (item === undefined) continue;
    safe[key] = shouldRedact(toolName, key, item)
      ? REDACTED_VALUE
      : sanitizeValue(toolName, key, item);
  }
  return safe;
}

function sanitizeValue(toolName: string, key: string, value: JsonValue): JsonValue {
  if (typeof value === "string") {
    const candidate = regExpTest(URL_ARGUMENT_KEY, key) ? sanitizeUrl(value) : value;
    return redactFindings(candidate, scanSecretsAndPii(candidate));
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(toolName, key, item));
  }
  if (value !== null && typeof value === "object") {
    return sanitizeObject(toolName, value);
  }
  return value;
}

function shouldRedact(toolName: string, key: string, value: JsonValue): boolean {
  return isManagedCredentialKey(key, value) || regExpTest(REDACTED_ARGUMENT_KEYS, key) || isPrivateInputEcho(toolName, key);
}

/**
 * True when this key holds text the PERSON typed into a `type`/`fill`/`select`-style tool. Shared with the
 * tool-RESULT capture (`tool-output.ts`): a private value kept out of the step title must not re-enter
 * evidence through the same tool's returned echo of it.
 */
export function isPrivateInputEcho(toolName: string, key: string): boolean {
  return regExpTest(PRIVATE_INPUT_TOOL, toolName) && regExpTest(PRIVATE_INPUT_KEY, key);
}

/**
 * Reduce a URL to its coordinate: scheme, host and path, with any embedded credentials, query string and
 * fragment replaced by `[redacted]`. A query string is where an OAuth callback carries its `code`, a
 * presigned URL its signature and a share link its session token — opaque values no secret DETECTOR can
 * recognise, so the only safe rule is to drop the whole query rather than hope a pattern matches it.
 * Shared with the tool-RESULT capture (`tool-output.ts`), which sees the same URLs coming back out of
 * browser, HTTP and search tools.
 */
export function sanitizeUrl(value: string): string {
  try {
    const url = new URL(value);
    const hadCredentials = url.username.length > 0 || url.password.length > 0;
    const hadQuery = url.search.length > 0;
    const hadFragment = url.hash.length > 0;
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return `${url.toString()}${hadCredentials || hadQuery ? "?[redacted]" : ""}${hadFragment ? "#[redacted]" : ""}`;
  } catch {
    const cut = regExpExec(/[?#]/, value)?.index ?? -1;
    return cut < 0 ? value : `${value.slice(0, cut)}?[redacted]`;
  }
}
// P-POLL B2 close-out (R57-1): the checks above call the RegExp methods own-fields.ts captured at load.
import { regExpExec, regExpTest } from "../../../own-fields.js";
