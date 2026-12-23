/**
 * What the vendor-native computer tools share: each vendor's call becomes a list of
 * {@link ComputerAction}s, and {@link performNativeCall} runs them through the same
 * {@link ComputerUseController} the generic tools use (policy, approver, numbered record, take-over).
 * Only the wire format differs per vendor; see `anthropic.ts`, `openai.ts` and `gemini.ts`.
 */
import { ComputerActionError, type ComputerAction, type ComputerPoint } from "./actions.js";
import type { ComputerUseController } from "./controller.js";
import { askComputerActionApprover } from "./policy.js";

/** What one native call did: the screenshot to send back, or why it did not run. */
export interface NativeCallOutcome {
  /** `true` when every action ran. */
  readonly ok: boolean;
  /** Why it stopped: a bad argument, a refusal, a desktop failure. Absent when `ok`. */
  readonly error?: string;
  /** The last screenshot (base64 PNG): taken by the call, or after its last action. */
  readonly pngBase64?: string;
  /** The pixel coordinates measured by a cursor-position query, when this call made one. */
  readonly cursorPosition?: ComputerPoint;
  /** The record number of each action that ran. */
  readonly seqs: readonly number[];
}

/** What a vendor-native computer-use run did. */
export interface NativeComputerUseResult {
  /** The model's last text. */
  readonly text: string;
  /** Each call the model made, with what it did. */
  readonly calls: readonly { readonly name: string; readonly outcome: NativeCallOutcome }[];
  /** The number of model calls. */
  readonly turns: number;
  /**
   * `true` when the model stopped on its own; `false` when `maxTurns` ran out, a person declined a
   * vendor's confirmation, a Stop or take-over changed desktop control at any point of the run, or the vendor
   * ended the reply early ({@link stopReason}).
   */
  readonly finished: boolean;
  /**
   * Why the run ended unfinished: the vendor's reason for ending the last reply (Anthropic's
   * `refusal (<category>)` from a safety classifier, or `max_tokens`), or a local reason, such as an
   * OpenAI computer call left with no screenshot to answer it, or a Stop or take-over since the run
   * started, even one during a vendor request or a declined confirmation
   * (`desktop control changed during the run`). Absent otherwise.
   */
  readonly stopReason?: string;
}

// The error of a native call a Stop or a take-over cut off: it ran under another controller lifetime.
const NATIVE_CONTROL_CHANGED = "desktop control changed during the call";

/**
 * Runs a native call's actions in order through the controller. An action that is refused or fails
 * stops the call; the outcome carries the reason and, when the desktop can still be seen, a fresh
 * screenshot so the model sees where it stands.
 *
 * @param parse turns the vendor's arguments into actions; a {@link ComputerActionError} becomes the outcome's error.
 * @param options.approvalDecided a person already approved every action of this call, one by one
 *   ({@link confirmFlaggedCall}), so actions at or above the threshold are not asked about again.
 *   Refusals by the policy still apply.
 * @param options.lifetime the {@link ComputerUseController.lifetime} read before the call was put to
 *   anyone for approval or confirmation. The call runs only while the controller is still in that
 *   lifetime: after a Stop or a take-over in between, nothing runs and the outcome's error is
 *   {@link NATIVE_CONTROL_CHANGED}. @default the lifetime when this function is called
 */
export async function performNativeCall(
  controller: ComputerUseController,
  tool: string,
  parse: () => readonly ComputerAction[],
  options: { readonly approvalDecided?: boolean; readonly signal?: AbortSignal; readonly lifetime?: number; readonly sensitiveTyping?: boolean } = {}
): Promise<NativeCallOutcome> {
  let actions: readonly ComputerAction[];
  try {
    actions = markSensitiveTyping(parse(), options.sensitiveTyping === true);
  } catch (error) {
    return { ok: false, error: messageOf(error), seqs: [] };
  }
  const seqs: number[] = [];
  let pngBase64: string | undefined;
  let cursorPosition: ComputerPoint | undefined;
  // The whole batch, and its screenshots, run under the one controller lifetime it was approved in:
  // after a Stop or a take-over the rest is not dispatched, and the desktop is not started again.
  const { lifetime = controller.lifetime, sensitiveTyping: _sensitiveTyping, ...performOptions } = options;
  const invalidated = () => controller.lifetime !== lifetime;
  const capture = { tool, ...(options.signal !== undefined ? { signal: options.signal } : {}) };
  for (const action of actions) {
    options.signal?.throwIfAborted();
    if (invalidated()) return { ok: false, error: NATIVE_CONTROL_CHANGED, seqs };
    try {
      const outcome = await controller.perform(action, { tool, ...performOptions });
      seqs.push(outcome.seq);
      if (outcome.cursorPosition !== undefined) cursorPosition = outcome.cursorPosition;
      if (outcome.png !== undefined) pngBase64 = Buffer.from(outcome.png).toString("base64");
    } catch (error) {
      options.signal?.throwIfAborted(); // The release has settled; do not start a recovery screenshot on cancellation.
      const recovery = invalidated() ? {} : await screenshotAfterRefusal(controller, capture);
      options.signal?.throwIfAborted();
      return { ok: false, error: messageOf(error), seqs, ...(invalidated() ? {} : recovery) };
    }
  }
  options.signal?.throwIfAborted();
  if (invalidated()) return { ok: false, error: NATIVE_CONTROL_CHANGED, seqs };
  if (pngBase64 === undefined && actions.length > 0 && !controller.takeoverActive) {
    // An action with screenshotAfterAction off still owes the vendor a screenshot.
    const shot = await controller.perform({ type: "screenshot" }, capture).catch(() => undefined);
    options.signal?.throwIfAborted();
    if (invalidated()) return { ok: false, error: NATIVE_CONTROL_CHANGED, seqs };
    if (shot?.png !== undefined) pngBase64 = Buffer.from(shot.png).toString("base64");
  }
  return { ok: true, seqs, ...(cursorPosition !== undefined ? { cursorPosition } : {}), ...(pngBase64 !== undefined ? { pngBase64 } : {}) };
}

/**
 * Puts a call the vendor flagged to the policy's approver: one request per action the call becomes,
 * each at `high` risk, before any of them runs, so a person sees every action that the approval
 * then covers (a typed command and the Return after it, say). The first refusal is recorded and ends
 * the questions.
 *
 * @param actions the call's parsed actions; with none (a call that fails on its arguments) the
 *   approver is asked once, about a screenshot, so the vendor's flag is still answered by a person.
 * @returns `true` when every action was approved.
 */
export async function confirmFlaggedCall(
  controller: ComputerUseController,
  tool: string,
  actions: readonly ComputerAction[],
  reason: string,
  options: { readonly sensitiveTyping?: boolean } = {}
): Promise<boolean> {
  const marked = markSensitiveTyping(actions, options.sensitiveTyping === true);
  const shown: readonly ComputerAction[] = marked.length > 0 ? marked : [{ type: "screenshot" }];
  for (const [index, action] of shown.entries()) {
    const numbered = shown.length > 1 ? `${reason} (action ${index + 1} of ${shown.length})` : reason;
    const answer = await askComputerActionApprover(controller.policy, { action, risk: "high", tool, reason: numbered });
    if (!answer.approved) {
      controller.record.append({ kind: "action.refused", tool, action, risk: "high", detail: answer.reason });
      return false;
    }
  }
  return true;
}

/**
 * With `sensitiveTyping` on, every `type` action carries `sensitive: true`, so the session record stores
 * only its length. A vendor's tool input has no field that says whether a text box takes a password, so
 * a native loop cannot classify a field; this is the per-run way to run a credential task on one.
 */
export function markSensitiveTyping(actions: readonly ComputerAction[], on: boolean): readonly ComputerAction[] {
  if (!on) return actions;
  // Key and held-key actions that could spell text (not chords such as ctrl+s) are marked too: one character per key can spell a password.
  return actions.map((action) => (action.type === "type" || action.type === "key" || action.type === "hold_key" ? ({ ...action, sensitive: true } as ComputerAction) : action));
}

async function screenshotAfterRefusal(
  controller: ComputerUseController,
  options: { readonly tool: string; readonly signal?: AbortSignal }
): Promise<{ readonly pngBase64?: string }> {
  if (controller.takeoverActive) return {};
  const shot = await controller.perform({ type: "screenshot" }, options).catch(() => undefined);
  return shot?.png !== undefined ? { pngBase64: Buffer.from(shot.png).toString("base64") } : {};
}

/** Scales a 0-999 coordinate (Gemini's grid) to a pixel on an axis of `size` pixels. */
export function fromNormalized(value: unknown, size: number, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 999) {
    throw new ComputerActionError(`${name} must be a number from 0 to 999 (a fraction of the screen times 1000); got ${JSON.stringify(value)}`);
  }
  return Math.min(size - 1, Math.round((value / 1000) * size));
}

/** Reads `[x, y]` from a vendor's coordinate pair. */
export function pair(value: unknown, name: string): { readonly x: unknown; readonly y: unknown } {
  if (!Array.isArray(value) || value.length !== 2) {
    throw new ComputerActionError(`${name} must be [x, y]; got ${JSON.stringify(value)}`);
  }
  return { x: value[0], y: value[1] };
}

/** A vendor HTTP call that failed: the status and the start of the body. */
export class NativeComputerUseHttpError extends Error {
  override readonly name = "NativeComputerUseHttpError";
  constructor(readonly vendor: string, readonly status: number, body: string) {
    super(`${vendor} answered HTTP ${status}: ${body.slice(0, 500)}`);
  }
}

/** POSTs JSON and returns the parsed answer, or throws {@link NativeComputerUseHttpError}. */
export async function postJson(
  fetchImpl: typeof fetch,
  vendor: string,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  const response = await sameHostFetch(fetchImpl)(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    ...(signal !== undefined ? { signal } : {})
  });
  const text = await response.text();
  if (!response.ok) throw new NativeComputerUseHttpError(vendor, response.status, text);
  return JSON.parse(text) as Record<string, unknown>;
}

function messageOf(error: unknown): string {
  return maskKnownCredentialValues(error instanceof Error ? error.message : String(error));
}

// fw121 r2 (the fw121 review's SEC-02/OPS-01): an outcome's error is the text this package builds into a vendor's tool
// result (Anthropic's tool_result content, native-anthropic.ts:220; Gemini's functionResponse error, native-gemini.ts:175;
// the OpenAI loop sends a screenshot only), so every credential value the process holds is masked here, before it is
// sent. It also reaches NativeComputerUseResult.calls, which the caller prints or saves.
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskKnownCredentialValues } from "@omega/core";

// Screenshot window: the loops that resend their whole history (Anthropic, Gemini) keep the image data of only the latest screenshots.
// Appended last so the line numbers above are unchanged.

/** How many of the latest screenshots a native loop that resends its history keeps by default. Older ones become a text note. */
export const DEFAULT_NATIVE_SCREENSHOT_WINDOW = 3;

/** The text that replaces an older screenshot. */
export const NATIVE_SCREENSHOT_OMITTED = "[earlier screenshot omitted]";

/** The window a loop uses: the default when unset, `Infinity` to keep every screenshot, otherwise a whole number of 1 or more. */
export function checkScreenshotWindow(value: unknown): number {
  if (value === undefined) return DEFAULT_NATIVE_SCREENSHOT_WINDOW;
  if (value === Infinity || (typeof value === "number" && Number.isInteger(value) && value >= 1)) return value as number;
  throw new TypeError(`screenshotWindow must be a whole number of 1 or more, or Infinity to keep every screenshot; got ${typeof value === "number" || typeof value === "bigint" ? String(value) : JSON.stringify(value) ?? String(value)}`);
}

/**
 * A copy of an Anthropic `messages` history that keeps the image of only the latest `window` tool results. An older image becomes a
 * text block in the same place, so every `tool_use` keeps its `tool_result`. The history itself is not changed.
 */
export function windowAnthropicMessages(messages: readonly Record<string, unknown>[], window: number): Record<string, unknown>[] {
  const isImage = (block: unknown) => block !== null && typeof block === "object" && (block as { type?: unknown }).type === "image";
  const resultBlocks = (message: Record<string, unknown>): unknown[] => (message.role === "user" && Array.isArray(message.content) ? message.content : []);
  let total = 0;
  for (const message of messages) {
    for (const block of resultBlocks(message)) {
      const content = (block as { type?: unknown; content?: unknown }).type === "tool_result" ? (block as { content?: unknown }).content : undefined;
      if (Array.isArray(content)) total += content.filter(isImage).length;
    }
  }
  let drop = Math.max(0, total - window);
  if (drop === 0) return [...messages];
  return messages.map((message) => {
    if (drop === 0 || !resultBlocks(message).length) return message;
    const content = resultBlocks(message).map((block) => {
      const result = block as { type?: unknown; content?: unknown };
      if (drop === 0 || result.type !== "tool_result" || !Array.isArray(result.content) || !result.content.some(isImage)) return block;
      return { ...result, content: result.content.map((part) => (isImage(part) && drop > 0 ? (drop -= 1, { type: "text", text: NATIVE_SCREENSHOT_OMITTED }) : part)) };
    });
    return { ...message, content };
  });
}

/**
 * A copy of a Gemini `contents` history that keeps the image of only the latest `window` screenshots, the one sent with the task
 * included. An older one in the task message becomes a text part; an older one in a `functionResponse` is dropped from its `parts`
 * and the response says so, so every call keeps its response. The history itself is not changed.
 */
export function windowGeminiContents(contents: readonly Record<string, unknown>[], window: number): Record<string, unknown>[] {
  const isObj = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
  const partsOf = (content: Record<string, unknown>): Record<string, unknown>[] => (content.role === "user" && Array.isArray(content.parts) ? content.parts.filter(isObj) : []);
  const imagesIn = (part: Record<string, unknown>): number => {
    if (isObj(part.inlineData)) return 1;
    const response = part.functionResponse;
    return isObj(response) && Array.isArray(response.parts) ? response.parts.filter((p) => isObj(p) && isObj(p.inlineData)).length : 0;
  };
  let total = 0;
  for (const content of contents) for (const part of partsOf(content)) total += imagesIn(part);
  let drop = Math.max(0, total - window);
  if (drop === 0) return [...contents];
  return contents.map((content) => {
    if (drop === 0 || !partsOf(content).length) return content;
    const parts = partsOf(content).map((part) => {
      if (drop === 0 || imagesIn(part) === 0) return part;
      if (isObj(part.inlineData)) return (drop -= 1, { text: NATIVE_SCREENSHOT_OMITTED });
      const response = part.functionResponse as Record<string, unknown>;
      const kept = (response.parts as unknown[]).filter((p) => !(isObj(p) && isObj(p.inlineData) && drop > 0 && (drop -= 1, true)));
      const { parts: _removed, ...rest } = response;
      return { functionResponse: { ...rest, response: { ...(isObj(response.response) ? response.response : {}), screenshot: NATIVE_SCREENSHOT_OMITTED }, ...(kept.length > 0 ? { parts: kept } : {}) } };
    });
    return { ...content, parts };
  });
}
import { sameHostFetch } from "./same-host-fetch.js";
