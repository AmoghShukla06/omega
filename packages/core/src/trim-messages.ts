import { estimateContextTokens } from "./context-budget.js";
import { ownCopy } from "./own-fields.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";
import type { ContentPart, JsonObject, JsonValue, Message, MessageRole, ToolCall } from "./types.js";

/** Options for deterministic history trimming without a model call. Whole messages are kept unless `allowPartial` is set. */
export interface TrimMessagesOptions {
  /** Positive, finite message-token budget. Tool schemas and other request overhead are not included. */
  readonly maxTokens: number;
  /** Keep a prefix (`first`) or suffix (`last`, the default) of the safe history. */
  readonly strategy?: "first" | "last";
  /**
   * Pure, synchronous counter for an entire candidate, returning a finite nonnegative number.
   * Must count an empty history as zero. Defaults to the repository's context-token estimate.
   * Candidates are counted whole; additivity and monotonicity are not required.
   */
  readonly tokenCounter?: (messages: readonly Message[]) => number;
  /** Pin the single leading system message, charging it to the budget. Defaults to true. */
  readonly includeSystem?: boolean;
  /** Required first role of the retained body, after any pinned system message. */
  readonly startOn?: MessageRole;
  /**
   * Required last role of the retained body, as one role or a list of roles. The pinned system message is exempt.
   * With `last`, messages after the last unit that ends on one of these roles are ignored before the budget is
   * applied. With `first`, the kept prefix is the longest fitting one that ends on one of these roles. A tool
   * exchange ends on its last tool result. A list must not be empty.
   */
  readonly endOn?: MessageRole | readonly MessageRole[];
  /**
   * Keep part of the first message that does not fit instead of dropping it: its tail with `last`, its head with
   * `first`. Only a single message with no tool calls and a role other than `tool` can be cut, and it must be
   * allowed by `startOn` (`last`) or `endOn` (`first`). Content parts are kept whole first; a text part is then cut
   * with `textSplitter`. Pieces are found by binary search, so the result always fits, but a counter that is not
   * monotone in the piece length may get a shorter piece than the longest that fits. Defaults to false.
   */
  readonly allowPartial?: boolean;
  /**
   * Splits text into pieces for `allowPartial`. Pieces are joined with no separator, so keep any separator
   * inside them. It must return an array of strings. The default splits after each newline. Ignored unless
   * `allowPartial` is true.
   */
  readonly textSplitter?: (text: string) => readonly string[];
}

interface TrimSettings {
  readonly maxTokens: number;
  readonly strategy: "first" | "last";
  readonly tokenCounter: (messages: readonly Message[]) => number;
  readonly includeSystem: boolean;
  readonly startOn: MessageRole | undefined;
  readonly endOn: ReadonlySet<MessageRole> | undefined;
  readonly allowPartial: boolean;
  readonly textSplitter: (text: string) => readonly string[];
}

const roles: ReadonlySet<string> = new Set(["system", "developer", "user", "assistant", "tool"]);

// Unlike ownField's class-prototype support, trimming accepts only caller-owned fields.
function own<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined;
function own(value: unknown, key: PropertyKey): unknown;
function own(value: unknown, key: PropertyKey): unknown {
  return value !== null && (typeof value === "object" || typeof value === "function") && Object.hasOwn(value, key)
    ? Reflect.get(value, key) : undefined;
}

function settings(options: TrimMessagesOptions): TrimSettings {
  const maxTokens = own(options, "maxTokens");
  const strategy = own(options, "strategy");
  const tokenCounter = own(options, "tokenCounter");
  const includeSystem = own(options, "includeSystem");
  const startOn = own(options, "startOn");
  const endOn = own(options, "endOn");
  const allowPartial = own(options, "allowPartial");
  const textSplitter = own(options, "textSplitter");
  if (typeof maxTokens !== "number" || !Number.isFinite(maxTokens) || maxTokens <= 0) {
    throw new RangeError("maxTokens must be positive and finite");
  }
  if (strategy !== undefined && strategy !== "first" && strategy !== "last") throw new TypeError("strategy must be first or last");
  if (tokenCounter !== undefined && typeof tokenCounter !== "function") throw new TypeError("tokenCounter must be a function");
  if (includeSystem !== undefined && typeof includeSystem !== "boolean") throw new TypeError("includeSystem must be a boolean");
  if (startOn !== undefined && !roles.has(startOn)) throw new TypeError("startOn must be a message role");
  if (allowPartial !== undefined && typeof allowPartial !== "boolean") throw new TypeError("allowPartial must be a boolean");
  if (textSplitter !== undefined && typeof textSplitter !== "function") throw new TypeError("textSplitter must be a function");
  return {
    maxTokens, strategy: strategy ?? "last", tokenCounter: tokenCounter ?? estimateSafely, includeSystem: includeSystem ?? true, startOn,
    endOn: endRoles(endOn), allowPartial: allowPartial ?? false, textSplitter: textSplitter ?? splitAfterNewlines
  };
}

function endRoles(value: unknown): ReadonlySet<MessageRole> | undefined {
  if (value === undefined) return undefined;
  const list = Array.isArray(value) ? value as unknown[] : [value];
  if (list.length === 0) throw new TypeError("endOn must not be an empty list");
  for (let index = 0; index < list.length; index++) {
    if (!Object.hasOwn(list, index) || typeof list[index] !== "string" || !roles.has(list[index] as string)) {
      throw new TypeError("endOn must be a message role or a list of message roles");
    }
  }
  return new Set(list as MessageRole[]);
}

function splitAfterNewlines(text: string): string[] {
  const pieces: string[] = [];
  let from = 0;
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", from)) {
    pieces.push(text.slice(from, at + 1));
    from = at + 1;
  }
  if (from < text.length) pieces.push(text.slice(from));
  return pieces;
}

/**
 * Return a new array of messages within the token budget; never edit the input. The messages are the
 * originals, except the one cut by `allowPartial`, which is a copy with shorter content.
 * Messages must have own `role` and `content` fields; inherited required fields are rejected
 * rather than treating a returned message's inherited content as empty for token counting.
 *
 * A tool unit spans an assistant call through ALL its matching results, including intervening
 * messages. Overlapping spans merge. Results match `toolCallId`, falling back to `name` only
 * when the id is absent, and pair with the nearest preceding still-open call. Completed
 * exchanges may reuse an id independently; repeated results without a new declaration stay
 * in their original unit. Orphan results, incomplete calls and overlapping unresolved duplicate
 * ids invalidate their entire unit and are discarded even when the input is under budget.
 *
 * The longest fitting prefix/suffix of these safe units wins; oversized edge units are not
 * skipped to fill the budget. `startOn` never cuts a tool unit: `first` skips leading units
 * to its first matching role, while `last` only considers suffixes starting on that role.
 * A pinned system is exempt from `startOn`; if no body qualifies it can stand alone when it
 * fits the budget. Otherwise the fallback is empty, never an over-budget system message.
 * `includeSystem: false` treats it as an ordinary message, rather than deleting it.
 *
 * `endOn` limits the retained body to windows that end on a role: with `last`, units after the last
 * matching unit are ignored first; with `first`, the longest fitting prefix that ends there is kept.
 * With `allowPartial`, the one message that stops the window may be kept in part (see
 * {@link TrimMessagesOptions.allowPartial}); a tool exchange is never cut.
 *
 * Custom counters must be pure and count an empty history as zero. Invalid counter output
 * throws. Selection counts whole candidates (quadratic worst-case work), without assuming
 * additive or monotone token costs. No summaries or model calls are used.
 */
export function trimMessages(messages: readonly Message[], options: TrimMessagesOptions): Message[] {
  return trimWithSettings(messages, settings(options));
}

/**
 * Trim each outgoing model request in `beforeModel`, leaving the runtime transcript unchanged.
 * Uses {@link trimMessages}' message-only budget and snapshots validated options at construction.
 */
export function trimHistoryMiddleware(options: TrimMessagesOptions): RuntimeMiddleware {
  const configured = settings(options);
  return {
    name: "trim-history",
    beforeModel(request) {
      const copy = ownCopy(request);
      const messages = Object.hasOwn(copy, "messages") ? copy.messages : own(request, "messages");
      return Object.assign(copy, { messages: trimWithSettings(messages ?? [], configured) });
    }
  };
}

function requireOwnIndexes(values: readonly unknown[]): void {
  for (let index = 0; index < values.length; index++) {
    if (!Object.hasOwn(values, index)) throw new TypeError("arrays must have own numeric indexes");
  }
}

function trimWithSettings(messages: readonly Message[], options: TrimSettings): Message[] {
  requireOwnIndexes(messages);
  for (const message of messages) {
    if (!Object.hasOwn(message, "role") || !Object.hasOwn(message, "content")) {
      throw new TypeError("messages must have own role and content fields");
    }
    const content = own(message, "content");
    if (Array.isArray(content)) requireOwnIndexes(content);
    const calls = own(message, "toolCalls");
    if (Array.isArray(calls)) requireOwnIndexes(calls);
  }
  const tokens = (candidate: readonly Message[]): number => {
    const result = options.tokenCounter(candidate);
    if (typeof result !== "number" || !Number.isFinite(result) || result < 0) {
      throw new RangeError("tokenCounter must return a finite nonnegative number");
    }
    return result;
  };
  if (tokens([]) !== 0) throw new RangeError("tokenCounter must count an empty history as zero");
  const first = messages[0];
  const pinned = options.includeSystem && first !== undefined && own(first, "role") === "system" ? [first] : [];
  const units = safeUnits(messages.slice(pinned.length));
  const starts = (unit: readonly Message[]): boolean => options.startOn === undefined || own(unit[0]!, "role") === options.startOn;
  const endsOn = (unit: readonly Message[]): boolean => options.endOn === undefined || options.endOn.has(own(unit.at(-1)!, "role") as MessageRole);
  const cut = (unit: readonly Message[] | undefined, role: ReadonlySet<MessageRole> | MessageRole | undefined, keep: "head" | "tail",
    fits: (candidate: Message) => boolean): Message | undefined => {
    if (!options.allowPartial || unit === undefined || unit.length !== 1 || !cuttable(unit[0]!)) return undefined;
    const author = own(unit[0]!, "role") as MessageRole;
    if (role !== undefined && !(typeof role === "string" ? role === author : role.has(author))) return undefined;
    return shrink(unit[0]!, keep, options.textSplitter, fits);
  };
  if (options.strategy === "first") {
    const start = units.findIndex(starts);
    if (start !== -1) {
      // plain: the longest prefix that fits; valid: the longest one that fits and ends on endOn.
      let plain = -1;
      let valid: Message[] | undefined;
      for (let end = units.length; end > start; end--) {
        const needsEnd = !endsOn(units[end - 1]!);
        if (needsEnd && !options.allowPartial) continue;
        const candidate = [...pinned, ...units.slice(start, end).flat()];
        if (tokens(candidate) > options.maxTokens) continue;
        if (plain === -1) plain = end;
        if (!needsEnd) { valid = candidate; break; }
      }
      const kept = plain === -1 ? start : plain;
      const retained = [...pinned, ...units.slice(start, kept).flat()];
      const piece = cut(units[kept], options.endOn, "head", (candidate) => tokens([...retained, candidate]) <= options.maxTokens);
      if (piece !== undefined) return [...retained, piece];
      if (valid !== undefined) return valid;
    }
  } else {
    let last = units.length - 1;
    if (options.endOn !== undefined) while (last >= 0 && !endsOn(units[last]!)) last--;
    const body = units.slice(0, last + 1);
    let found = -1;
    let result: Message[] = [];
    for (let start = 0; start < body.length; start++) {
      if (!starts(body[start]!)) continue;
      const candidate = [...pinned, ...body.slice(start).flat()];
      if (tokens(candidate) <= options.maxTokens) { found = start; result = candidate; break; }
    }
    // The message that did not fit is the nearest unit before the window that can start it.
    let before = (found === -1 ? body.length : found) - 1;
    while (before >= 0 && !starts(body[before]!)) before--;
    const tail = body.slice(before + 1).flat();
    const piece = before < 0 ? undefined : cut(body[before], options.startOn, "tail", (candidate) => tokens([...pinned, candidate, ...tail]) <= options.maxTokens);
    if (piece !== undefined) return [...pinned, piece, ...tail];
    if (found !== -1) return result;
  }
  return tokens(pinned) <= options.maxTokens ? pinned : [];
}

// A single plain message can be cut: not a tool result, and not a message that issued calls.
function cuttable(message: Message): boolean {
  const calls = own(message, "toolCalls");
  return own(message, "role") !== "tool" && (calls === undefined || calls.length === 0);
}

function pieces(text: string, split: (text: string) => readonly string[]): readonly string[] {
  const result: unknown = split(text);
  if (!Array.isArray(result) || result.some((piece) => typeof piece !== "string")) throw new TypeError("textSplitter must return an array of strings");
  return (result as string[]).filter((piece) => piece.length > 0);
}

/**
 * The head or tail of `message` that fits, or `undefined`. Content parts are kept whole first, then a text part is
 * cut by `split`. Each level finds its longest fitting slice by binary search over slice lengths 1 to n - 1, so a
 * returned slice always fits; the whole message is not offered, as it did not fit.
 */
function shrink(message: Message, keep: "head" | "tail", split: (text: string) => readonly string[], fits: (candidate: Message) => boolean): Message | undefined {
  const content = own(message, "content") as string | ContentPart[];
  const slice = <T>(items: readonly T[], size: number): T[] => keep === "tail" ? items.slice(items.length - size) : items.slice(0, size);
  const best = (total: number, make: (size: number) => Message | undefined): Message | undefined => {
    const attempt = (size: number): boolean => { const candidate = make(size); return candidate !== undefined && fits(candidate); };
    let low = 0;
    for (let high = total - 1; low < high;) {
      const middle = Math.ceil((low + high) / 2);
      if (attempt(middle)) low = middle; else high = middle - 1;
    }
    return low > 0 ? make(low) : undefined;
  };
  const withText = (texts: readonly string[], size: number): string | undefined => {
    const joined = slice(texts, size).join("");
    return joined.length === 0 ? undefined : joined;
  };
  if (typeof content === "string") {
    const texts = pieces(content, split);
    return best(texts.length, (size) => { const text = withText(texts, size); return text === undefined ? undefined : { ...message, content: text }; });
  }
  if (content.length > 1) {
    const found = best(content.length, (size) => ({ ...message, content: slice(content, size) }));
    if (found !== undefined) return found;
  }
  const edge = keep === "tail" ? content.at(-1) : content[0];
  if (edge === undefined || own(edge, "type") !== "text" || typeof own(edge, "text") !== "string") return undefined;
  const texts = pieces(own(edge, "text") as string, split);
  return best(texts.length, (size) => { const text = withText(texts, size); return text === undefined ? undefined : { ...message, content: [{ ...edge, text } as ContentPart] }; });
}

// Spans deliberately include intervening text: splitting that span can otherwise orphan
// one of several results, or move a conversation turn across an unresolved tool exchange.
function safeUnits(messages: readonly Message[]): Message[][] {
  const open = new Map<string, number[]>();
  const latest = new Map<string, number>();
  const required = new Map<number, Set<string>>();
  const found = new Map<number, Set<string>>();
  const invalid = new Set<number>();
  const ends = messages.map((_, index) => index);
  messages.forEach((message, index) => {
    const role = own(message, "role");
    if (role === "assistant") {
      const calls = own(message, "toolCalls") ?? [];
      if (calls.length === 0) return;
      const ids = new Set<string>();
      required.set(index, ids);
      found.set(index, new Set());
      for (const call of calls) {
        const id = own(call, "id");
        if (typeof id !== "string" || id.length === 0) { invalid.add(index); continue; }
        ids.add(id);
        const pending = open.get(id) ?? [];
        // Only unresolved reuse is ambiguous; link its spans before discarding the unit.
        for (const owner of pending) {
          invalid.add(owner);
          invalid.add(index);
          ends[owner] = index;
        }
        pending.push(index);
        open.set(id, pending);
        latest.set(id, index);
      }
    } else if (role === "tool") {
      const id = own(message, "toolCallId") ?? own(message, "name");
      if (typeof id !== "string") { invalid.add(index); return; }
      // Additional results still belong to the latest declaration, until an id is reused.
      const owner = open.get(id)?.pop() ?? latest.get(id);
      if (owner === undefined) { invalid.add(index); return; }
      ends[owner] = Math.max(ends[owner]!, index);
      found.get(owner)!.add(id);
    }
  });
  for (const [owner, ids] of required) {
    if ([...ids].some((id) => !found.get(owner)!.has(id))) invalid.add(owner);
  }
  const units: Message[][] = [];
  for (let start = 0; start < messages.length;) {
    let end = ends[start]!;
    let valid = true;
    for (let index = start; index <= end; index++) {
      end = Math.max(end, ends[index]!);
      if (invalid.has(index)) valid = false;
    }
    if (valid) units.push(messages.slice(start, end + 1));
    start = end + 1;
  }
  return units;
}

// The shared estimator uses ordinary property reads. Project only the fields it consumes,
// explicitly shadowing optional fields; JSON payloads have no prototypes at any depth.
function estimateSafely(messages: readonly Message[]): number {
  return estimateContextTokens(messages.map((message): Message => {
    const content = own(message, "content") ?? "";
    return {
      role: own(message, "role") ?? "user",
      content: typeof content === "string" ? content : content.map(projectPart),
      toolCalls: (own(message, "toolCalls") ?? []).map(projectCall)
    };
  }));
}

function projectPart(part: ContentPart): ContentPart {
  const type = own(part, "type");
  if (type === "text") return { type, text: own(part, "text") as string };
  if (type === "event") return { type, name: "", payload: safeJson(own(part, "payload") as JsonObject) as JsonObject };
  if (type === "search_result") {
    const blocks = own(part, "content") as readonly { readonly text: string }[] | undefined;
    return { type, source: "", title: "", content: (blocks ?? []).map((block) => ({ type: "text" as const, text: own(block, "text") as string })) };
  }
  return { type: type ?? "image", url: (own(part, "url") as string | undefined) ?? "" };
}

function projectCall(call: ToolCall): ToolCall {
  const metadata = own(call, "providerMetadata");
  const chat = metadata !== null && typeof metadata === "object" ? own(metadata, "chatCompletions") : undefined;
  const reasoning = chat !== null && typeof chat === "object" ? own(chat, "reasoningContent") : undefined;
  const details = chat !== null && typeof chat === "object" ? own(chat, "reasoningDetails") : undefined;
  const plain = chat !== null && typeof chat === "object" ? own(chat, "reasoning") : undefined;
  return {
    id: own(call, "id") ?? "",
    name: own(call, "name") ?? "",
    arguments: safeJson(own(call, "arguments") ?? {}) as JsonObject,
    // Only what the estimator counts: replayed reasoning text and OpenRouter reasoning_details. Both are always
    // own fields, so an inherited Object.prototype value is never read.
    providerMetadata: { chatCompletions: {
      reasoningContent: typeof reasoning === "string" ? reasoning : "",
      ...(typeof plain === "string" ? { reasoning: plain } : {}),
      reasoningDetails: Array.isArray(details) ? Array.from({ length: details.length }, (_, index) => safeJson(own(details, index) as JsonValue ?? null)) : []
    } }
  };
}

function safeJson(value: JsonValue, seen = new Map<object, JsonValue>()): JsonValue {
  if (value === null || typeof value !== "object") return value;
  const existing = seen.get(value);
  if (existing !== undefined) return existing;
  if (Array.isArray(value)) {
    const copy = Object.setPrototypeOf(new Array<JsonValue>(value.length), null) as JsonValue[];
    seen.set(value, copy);
    for (let index = 0; index < value.length; index++) copy[index] = safeJson(own(value, index) as JsonValue ?? null, seen);
    return copy;
  }
  const copy = Object.create(null) as JsonObject;
  seen.set(value, copy);
  for (const key of Object.keys(value)) copy[key] = safeJson(own(value, key)!, seen);
  return copy;
}
