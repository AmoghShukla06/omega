import type { RuntimeMiddleware } from "./runtime-middleware.js";
import { askHelperModel } from "./tool-model-call.js";
import type { JsonObject, Message, ModelProvider, ModelRequest } from "./types.js";

const DEFAULT_MAX_TOOLS = 5;
const SELECTOR_INSTRUCTIONS = "You choose which tools an assistant needs for its next step. You receive the conversation and a list of "
  + "tools with their descriptions. Answer with a JSON object {\"tools\": [names]} that lists the most relevant tool names, "
  + "most relevant first, and nothing else.";
const SELECTOR_SCHEMA: JsonObject = {
  type: "object", properties: { tools: { type: "array", items: { type: "string" } } }, required: ["tools"], additionalProperties: false
};

/** What the selector reports through `onEvent`. */
export interface ToolSelectionEvent {
  /** `tool_selection_failed_open`: the selector model failed or answered badly, and every tool was offered. */
  readonly type: "tool_selection_failed_open";
  readonly reason: string;
}

/** A detached view of this request (cloned transcript), without tool input schemas or execution authority. */
export interface ToolSelectionInput {
  /** The tools offered on this request, by name and description only. */
  readonly tools: readonly { readonly name: string; readonly description: string }[];
  /** An unmasked copy of the transcript; changing it does not change the outgoing request. */
  readonly messages: Message[];
  /** The run's abort signal; a selector that calls a model should pass it on. */
  readonly signal?: AbortSignal;
}

/** Options for {@link toolSelectionMiddleware}. */
export interface ToolSelectionMiddlewareOptions {
  /**
   * Caller-supplied selector; the caller owns the selector's inference cost. `messages` is an unmasked
   * copy of the transcript: mask secrets before forwarding it to any external model.
   */
  readonly select?: (input: ToolSelectionInput) => Promise<readonly string[]>;
  /**
   * A small model that picks the relevant tools from their names and descriptions when no `select` is given.
   * It adds one model call per request, so it is opt-in. A model error or an answer that is not a list of names
   * offers every tool and reports a `tool_selection_failed_open` event; an aborted run still rejects.
   * The model sees the transcript: mask secrets before it reaches an external model.
   */
  readonly model?: ModelProvider;
  /** Positive safe integer limiting selected tools beyond the required set. Required with `select`; defaults to 5 with `model`. */
  readonly maxTools?: number;
  /** Receives `tool_selection_failed_open` when the model-backed selector fails open. */
  readonly onEvent?: (event: ToolSelectionEvent) => void;
  /** Offered tools to retain regardless of selection, without consuming maxTools. */
  readonly alwaysInclude?: readonly string[];
  /** Selector failures propagate by default; keep-all explicitly opts into fail-open. */
  readonly onError?: "throw" | "keep-all";
}

/**
 * Filter model-visible schemas only; execution authorization and the transcript stay intact.
 * Forced tools and historical assistant tool-call schemas are retained when currently offered.
 * The selector's order chooses up to maxTools additional names; output keeps request order.
 * Unknown/non-string names are ignored. A non-array return is a selector error.
 * The caller owns the selector's inference cost, including any metered LLM request.
 */
export function toolSelectionMiddleware(options: ToolSelectionMiddlewareOptions): RuntimeMiddleware {
  const { model, onEvent, onError = "throw" } = options;
  if (options.select === undefined && model === undefined) throw new TypeError("toolSelectionMiddleware requires select or model");
  const maxTools = options.maxTools ?? (options.select === undefined ? DEFAULT_MAX_TOOLS : Number.NaN);
  const select = options.select ?? modelSelector(model!, onEvent);
  if (!Number.isSafeInteger(maxTools) || maxTools <= 0) {
    throw new RangeError("maxTools must be a positive safe integer");
  }
  const alwaysInclude = new Set(options.alwaysInclude ?? []);
  return {
    name: "tool-selection",
    async beforeModel(request) {
      // Detach offered schema data only. The transcript passes through by identity: provider secret
      // masking tracks protected message parts by object identity, which a clone would drop.
      const detached: ModelRequest = { ...request, tools: structuredClone(request.tools) };
      const offered = new Set(detached.tools.map((tool) => tool.name));
      const keep = new Set(alwaysInclude);
      if (typeof detached.toolChoice === "object" && detached.toolChoice.type === "tool") {
        keep.add(detached.toolChoice.name);
      }
      for (const message of detached.messages) {
        if (message.role === "assistant") {
          for (const call of message.toolCalls ?? []) keep.add(call.name);
        }
      }
      let selected: unknown;
      try {
        selected = await select({
          tools: detached.tools.map(({ name, description }) => ({ name, description })),
          // The selector can mutate its input without changing even the outgoing transcript.
          messages: structuredClone(detached.messages),
          ...(request.signal === undefined ? {} : { signal: request.signal })
        });
        if (!Array.isArray(selected)) throw new TypeError("tool selector must return an array of names");
      } catch (error) {
        if (error instanceof ModelSelectorFailedOpen || onError === "keep-all") return detached;
        throw error;
      }
      let count = 0;
      for (const name of selected as unknown[]) {
        if (typeof name !== "string" || !offered.has(name) || keep.has(name)) continue;
        if (count >= maxTools) break;
        keep.add(name);
        count += 1;
      }
      const emitted = new Set<string>();
      return {
        ...detached,
        tools: detached.tools.filter(({ name }) => {
          if (!keep.has(name) || emitted.has(name)) return false;
          emitted.add(name);
          return true;
        })
      };
    }
  };
}

function transcriptExcerpt(messages: readonly Message[]): string {
  return messages.map((message) => {
    const text = typeof message.content === "string" ? message.content
      : message.content.map((part) => (part.type === "text" ? part.text : `[${part.type}]`)).join(" ");
    return `${message.role}: ${text}`;
  }).join("\n").slice(-8000);
}

function parseNames(text: string): string[] {
  const body = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/(?<!\s)\s*```$/, "");
  const value: unknown = JSON.parse(body);
  const list = Array.isArray(value) ? value : (value as { tools?: unknown } | null)?.tools;
  if (!Array.isArray(list)) throw new TypeError("tool selector model must answer with a list of tool names");
  return list.filter((name): name is string => typeof name === "string");
}

/** Thrown by the model-backed selector after it reports; the middleware then offers every tool. */
class ModelSelectorFailedOpen extends Error {}

/** The model-backed selector: any failure but an abort fails open to every offered tool. */
function modelSelector(model: ModelProvider, onEvent: ((event: ToolSelectionEvent) => void) | undefined) {
  return async ({ tools, messages, signal }: ToolSelectionInput): Promise<readonly string[]> => {
    try {
      const listing = tools.map((tool) => `- ${tool.name}: ${tool.description}`).join("\n");
      const answer = await askHelperModel(model, "tool-selector", SELECTOR_INSTRUCTIONS,
        `Conversation:\n${transcriptExcerpt(messages)}\n\nTools:\n${listing}`, signal, { name: "tool_selection", schema: SELECTOR_SCHEMA });
      return parseNames(answer);
    } catch (error) {
      signal?.throwIfAborted();
      onEvent?.({ type: "tool_selection_failed_open", reason: error instanceof Error ? error.message : String(error) });
      throw new ModelSelectorFailedOpen();
    }
  };
}
