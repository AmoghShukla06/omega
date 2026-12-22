// Prompt-based ReAct tool calling for models that have no native function calling (Ollama, vLLM or TGI
// models without tool support). A ModelProvider wrapper, not a second agent loop: the runtime still runs the
// tools, so approvals, policy, budgets, traces and tool middleware all apply. The wrapper turns the tools into
// prompt text and the model's "Thought / Action / Action Input" text back into a native ToolCall.
//
// Format after LangChain's `create_react_agent` / ReActSingleInputOutputParser and LlamaIndex's ReActAgent /
// ReActOutputParser.

import { modelProviderDeclaration } from "./model-provider-declaration.js";
import { ownField } from "./own-fields.js";
import { CONTROL_PROTOCOL_ARGUMENTS_ERROR, toolCallArguments } from "./tool-call-arguments.js";
import {
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP, OMEGA_MODEL_PROVIDER_SPEND_BINDING,
  type JsonObject, type Message, type ModelProvider, type ModelRequest, type ModelResponse, type ModelToolSchema, type ModelUsage, type ToolCall
} from "./types.js";

/** The longest model reply the parser reads, in characters. A longer reply fails with `too_long` before any scan. */
export const REACT_MAX_RESPONSE_CHARS = 64_000;
/** The longest `Action Input` the parser accepts, in characters. */
export const REACT_MAX_ACTION_INPUT_CHARS = 16_000;
/** The most characters of one tool result sent back as an `Observation`; the rest is cut and marked `[truncated]`. */
export const REACT_MAX_OBSERVATION_CHARS = 16_000;
/** How many times a reply that does not parse is re-asked, unless `maxParseRetries` says otherwise. */
export const REACT_DEFAULT_MAX_PARSE_RETRIES = 2;

/**
 * Why a reply did not parse. `too_many_steps` is part of the code set for callers that cap ReAct steps; this
 * module does not raise it, because the runtime's own `maxTurns` bounds the number of steps.
 */
export type ReActParseErrorCode =
  | "no_action_or_final" | "both_action_and_final" | "unknown_tool" | "invalid_action_input" | "protocol_marker" | "too_long" | "too_many_steps";

/**
 * A reply the ReAct parser refused. The message is fixed text and the fields are a code and counts, so no model
 * text, tool input, observation or prompt reaches a log or a trace through it.
 */
export class ReActParseError extends Error {
  readonly code: ReActParseErrorCode;
  /** Characters in the refused reply. */
  readonly length: number;
  /** Model calls made for the turn when the error was raised; 0 when the parser was called directly. */
  readonly attempts: number;
  constructor(code: ReActParseErrorCode, length: number, attempts = 0) {
    super(`The model reply is not valid ReAct text (${code}).`);
    this.name = "ReActParseError";
    this.code = code;
    this.length = length;
    this.attempts = attempts;
  }
}

/** One parsed step: a tool to call, or the final answer. `thought` is the text of the `Thought:` section, when there is one. */
export type ReActStep =
  | { readonly kind: "action"; readonly thought?: string; readonly tool: string; readonly input: JsonObject }
  | { readonly kind: "final"; readonly thought?: string; readonly answer: string };

/** Options for {@link withTextToolCalling}. Every field is read as an own property; inherited fields are ignored. */
export interface TextToolCallingOptions {
  /** The prompt prepended to the system message. It must contain the `{tools}` and `{tool_names}` slots. */
  readonly promptTemplate?: string;
  /** Stop sequences sent with each call, placed before the request's own (at most four in all). Default `["\nObservation:"]`; `[]` sends none. */
  readonly stopSequences?: readonly string[];
  /** Re-asks after a reply that does not parse, 0 to 5. Default {@link REACT_DEFAULT_MAX_PARSE_RETRIES}. */
  readonly maxParseRetries?: number;
  /** The most characters of a tool result sent back as an `Observation`, 1 to {@link REACT_MAX_OBSERVATION_CHARS}. Default the maximum. */
  readonly maxObservationChars?: number;
  /** Pass the request through untouched when the provider declares native tool calling (`capabilities.toolCalling` is `yes`). Default `true`; any value but `true` or `false` throws a `TypeError`. */
  readonly onlyWhenNoNativeTools?: boolean;
  /**
   * Offer tools annotated `destructive: true` to the model. Default `true`: they run behind the runtime's normal
   * approval, which this wrapper does not bypass. `false` leaves them out of the prompt and the parser. Any other
   * value throws a `TypeError`.
   */
  readonly includeWriteTools?: boolean;
}

const MAX_TEMPLATE_CHARS = 16_000;
const MAX_STOP_SEQUENCES = 4;
const MAX_TOOL_NAME_CHARS = 128;
const TRUNCATED = "[truncated]";

const DEFAULT_REACT_PROMPT_TEMPLATE = [
  "You can use these tools:",
  "",
  "{tools}",
  "",
  "To use a tool, reply in exactly this format:",
  "",
  "Thought: why you need the tool",
  "Action: the tool name, one of [{tool_names}]",
  "Action Input: a JSON object with the tool's arguments",
  "",
  "Stop after the Action Input. The tool's result comes back as \"Observation: ...\". You can then use another tool.",
  "When you have the answer, or you need no tool, reply in this format:",
  "",
  "Thought: I know the answer",
  "Final Answer: the answer for the user"
].join("\n");

function own(value: object, key: string): unknown {
  return Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}

function checkedBoolean(value: unknown, name: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (value !== true && value !== false) throw new TypeError(`withTextToolCalling: ${name} must be true or false.`);
  return value;
}

function checkedInteger(value: unknown, name: string, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new RangeError(`${name} must be an integer from ${min} to ${max}`);
  return value;
}

interface ResolvedOptions {
  readonly promptTemplate: string;
  readonly stopSequences: readonly string[];
  readonly maxParseRetries: number;
  readonly maxObservationChars: number;
  readonly onlyWhenNoNativeTools: boolean;
  readonly includeWriteTools: boolean;
}

function templateIsValid(template: string): boolean {
  return template.length <= MAX_TEMPLATE_CHARS && template.includes("{tools}") && template.includes("{tool_names}");
}

function resolveOptions(options: TextToolCallingOptions | undefined): ResolvedOptions {
  if (options !== undefined && (typeof options !== "object" || options === null)) throw new TypeError("options must be an object");
  const read = (key: string): unknown => (options === undefined ? undefined : own(options, key));
  const template = read("promptTemplate");
  if (template !== undefined && (typeof template !== "string" || !templateIsValid(template))) {
    throw new RangeError(`promptTemplate must be a string of at most ${MAX_TEMPLATE_CHARS} characters with the {tools} and {tool_names} slots`);
  }
  const stops = read("stopSequences");
  if (stops !== undefined) {
    if (!Array.isArray(stops) || stops.length > MAX_STOP_SEQUENCES || stops.some(stop => typeof stop !== "string" || stop === "")) {
      throw new RangeError(`stopSequences must be an array of at most ${MAX_STOP_SEQUENCES} non-empty strings`);
    }
  }
  return {
    promptTemplate: (template as string | undefined) ?? DEFAULT_REACT_PROMPT_TEMPLATE,
    stopSequences: (stops as readonly string[] | undefined) ?? ["\nObservation:"],
    maxParseRetries: checkedInteger(read("maxParseRetries"), "maxParseRetries", 0, 5, REACT_DEFAULT_MAX_PARSE_RETRIES),
    maxObservationChars: checkedInteger(read("maxObservationChars"), "maxObservationChars", 1, REACT_MAX_OBSERVATION_CHARS, REACT_MAX_OBSERVATION_CHARS),
    onlyWhenNoNativeTools: checkedBoolean(read("onlyWhenNoNativeTools"), "onlyWhenNoNativeTools", true),
    includeWriteTools: checkedBoolean(read("includeWriteTools"), "includeWriteTools", true)
  };
}

// ---------------------------------------------------------------------------------------------------------
// Prompt

function replaceSlots(template: string, tools: string, toolNames: string): string {
  // One pass over the template, so a slot name inside the tool text is not expanded.
  let out = "";
  let index = 0;
  while (index < template.length) {
    if (template.startsWith("{tools}", index)) { out += tools; index += "{tools}".length; }
    else if (template.startsWith("{tool_names}", index)) { out += toolNames; index += "{tool_names}".length; }
    else { out += template[index]; index++; }
  }
  return out;
}

/**
 * The prompt that teaches the format: each tool's name, description and JSON input schema, then the
 * `Thought / Action / Action Input / Final Answer` format. `options.promptTemplate` replaces the default text
 * and must hold the `{tools}` and `{tool_names}` slots.
 */
export function renderReActToolPrompt(tools: readonly Pick<ModelToolSchema, "name" | "description" | "inputSchema">[], options?: { readonly promptTemplate?: string }): string {
  const template = options === undefined ? undefined : own(options, "promptTemplate");
  if (template !== undefined && (typeof template !== "string" || !templateIsValid(template))) {
    throw new RangeError(`promptTemplate must be a string of at most ${MAX_TEMPLATE_CHARS} characters with the {tools} and {tool_names} slots`);
  }
  const lines = tools.map(tool => `- ${tool.name}: ${tool.description}\n  Input schema: ${JSON.stringify(tool.inputSchema)}`);
  return replaceSlots((template as string | undefined) ?? DEFAULT_REACT_PROMPT_TEMPLATE, lines.join("\n"), tools.map(tool => tool.name).join(", "));
}

// ---------------------------------------------------------------------------------------------------------
// Parser

type Label = "thought" | "action" | "action_input" | "final";
const LABELS: ReadonlyArray<readonly [Label, string]> = [
  ["action_input", "action input:"], ["action", "action:"], ["thought", "thought:"], ["final", "final answer:"]
];

/** The label a line starts with (case-insensitive, after leading spaces) and the text after it, or undefined. */
function labelOf(line: string): { label: Label; rest: string } | undefined {
  let start = 0;
  while (start < line.length && (line[start] === " " || line[start] === "\t")) start++;
  const head = line.slice(start, start + 14).toLowerCase();
  for (const [label, text] of LABELS) {
    if (head.startsWith(text)) return { label, rest: line.slice(start + text.length) };
  }
  return undefined;
}

function stripWrapping(value: string): string {
  let text = value.trim();
  if (text.length >= 2) {
    const first = text[0]!, last = text[text.length - 1]!;
    if ((first === "\"" || first === "'" || first === "`") && first === last) text = text.slice(1, -1).trim();
  }
  return text;
}

function stripFence(value: string): string {
  const text = value.trim();
  if (!text.startsWith("```")) return text;
  const newline = text.indexOf("\n");
  if (newline === -1) return text;
  let body = text.slice(newline + 1).trimEnd();
  if (body.endsWith("```")) body = body.slice(0, -3);
  return body.trim();
}

function parseActionInput(raw: string): JsonObject | undefined {
  const text = stripFence(raw);
  if (text === "") return {};
  if (text.length > REACT_MAX_ACTION_INPUT_CHARS) return undefined;
  const first = text[0];
  if (first === "{" || first === "[") {
    const parsed = toolCallArguments(text);
    if (parsed.argumentsError === CONTROL_PROTOCOL_ARGUMENTS_ERROR) throw new ReActParseError("protocol_marker", text.length);
    return parsed.argumentsError === undefined ? parsed.arguments : undefined;
  }
  if (first === "\"") {
    try {
      const value = JSON.parse(text) as unknown;
      return typeof value === "string" ? { input: value } : undefined;
    } catch { return undefined; }
  }
  return { input: text }; // a bare string, as LangChain's single-input parser takes it
}

/**
 * Parse one model reply. Labels are matched line by line, case-insensitively; the first `Action:` and its
 * `Action Input:` win. The input is a JSON object, or a bare string wrapped as `{ input }`, with one code fence
 * stripped. A reply with both an action and a `Final Answer:` is refused, as LangChain refuses it; an `Action:` line
 * with no `Action Input:` after it is text there. A final answer runs to the end. Throws {@link ReActParseError}.
 */
export function parseReActText(text: string, toolNames: readonly string[]): ReActStep {
  if (text.length > REACT_MAX_RESPONSE_CHARS) throw new ReActParseError("too_long", text.length);
  const sections: Array<{ label: Label; lines: string[] }> = [];
  for (const line of text.split("\n")) {
    const found = labelOf(line);
    if (found !== undefined) sections.push({ label: found.label, lines: [found.rest] });
    else if (sections.length > 0) sections[sections.length - 1]!.lines.push(line);
  }
  const first = (label: Label) => sections.find(section => section.label === label);
  const body = (section: { lines: string[] } | undefined) => (section === undefined ? undefined : section.lines.join("\n").trim());
  const thoughtText = body(first("thought"));
  const thought = thoughtText === undefined || thoughtText === "" ? {} : { thought: thoughtText };
  const action = first("action"), final = first("final");
  const inputSection = action && sections.find((section, index) => section.label === "action_input" && index > sections.indexOf(action));
  if (final !== undefined && inputSection !== undefined) throw new ReActParseError("both_action_and_final", text.length);
  if (final !== undefined) return { kind: "final", ...thought, answer: answerWithoutTools(text) };
  if (action === undefined) throw new ReActParseError("no_action_or_final", text.length);
  const tool = stripWrapping(action.lines[0] ?? "");
  if (!toolNames.includes(tool)) throw new ReActParseError("unknown_tool", text.length);
  if (inputSection === undefined) throw new ReActParseError("invalid_action_input", text.length);
  const input = parseActionInput(inputSection.lines.join("\n"));
  if (input === undefined) throw new ReActParseError("invalid_action_input", text.length);
  return { kind: "action", ...thought, tool, input };
}

// ---------------------------------------------------------------------------------------------------------
// Request rewriting

function messageText(content: Message["content"]): string {
  if (typeof content === "string") return content;
  const parts: string[] = [];
  let omitted = false;
  for (const part of content) {
    if (part.type === "text" && typeof part.text === "string") parts.push(part.text);
    else omitted = true;
  }
  if (omitted) parts.push("[non-text content omitted]");
  return parts.join("\n");
}

function isWriteTool(tool: ModelToolSchema): boolean {
  const annotations = tool.metadata === undefined ? undefined : own(tool.metadata, "annotations");
  return typeof annotations === "object" && annotations !== null && own(annotations, "destructive") === true;
}

function validToolName(name: unknown): name is string {
  if (typeof name !== "string" || name === "" || name.length > MAX_TOOL_NAME_CHARS) return false;
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
}

interface Offered {
  readonly tools: ModelToolSchema[];
  readonly names: string[];
}

function offeredTools(request: ModelRequest, settings: ResolvedOptions): Offered {
  const choice = request.toolChoice;
  let tools = request.tools.filter(tool => settings.includeWriteTools || !isWriteTool(tool));
  if (choice === "none") tools = [];
  else if (typeof choice === "object" && choice !== null && choice.type === "tool") tools = tools.filter(tool => tool.name === choice.name);
  const names = new Set<string>();
  for (const tool of tools) {
    if (!validToolName(tool.name)) throw new TypeError("Tool names must be non-empty strings of at most 128 characters with no whitespace or control characters.");
    if (names.has(tool.name)) throw new TypeError("Tool names must be unique.");
    names.add(tool.name);
  }
  return { tools, names: [...names] };
}

function capped(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}${TRUNCATED}`;
}

function replayMessage(message: Message, settings: ResolvedOptions): Message {
  const base = {
    ...(message.id !== undefined ? { id: message.id } : {}),
    ...(message.createdAt !== undefined ? { createdAt: message.createdAt } : {}),
    ...(message.metadata !== undefined ? { metadata: message.metadata } : {})
  };
  if (message.role === "tool") {
    return { ...base, role: "user", content: `Observation: ${capped(messageText(message.content), settings.maxObservationChars)}` };
  }
  if (message.role === "assistant" && message.toolCalls !== undefined && message.toolCalls.length > 0) {
    const thought = messageText(message.content).trim();
    const calls = message.toolCalls.map(call => `Action: ${call.name}\nAction Input: ${JSON.stringify(call.arguments)}`);
    return { ...base, role: "assistant", content: [thought === "" ? "" : `Thought: ${thought}`, ...calls].filter(part => part !== "").join("\n") };
  }
  const { toolCalls: _calls, toolCallId: _id, name: _name, ...rest } = message;
  return { ...base, ...rest };
}

function withPrompt(messages: Message[], prompt: string): Message[] {
  const index = messages.findIndex(message => message.role === "system");
  if (index === -1) return [{ role: "system", content: prompt }, ...messages];
  const system = messages[index]!;
  const content = typeof system.content === "string"
    ? `${prompt}\n\n${system.content}`
    : [{ type: "text" as const, text: `${prompt}\n\n` }, ...system.content];
  return messages.map((message, at) => (at === index ? { ...system, content } : message));
}

function mergedStops(request: ModelRequest, settings: ResolvedOptions): string[] {
  const merged: string[] = [];
  for (const stop of [...settings.stopSequences, ...(request.stop ?? [])]) { // the wrapper's own stops first, so the cap keeps them
    if (!merged.includes(stop) && merged.length < MAX_STOP_SEQUENCES) merged.push(stop);
  }
  return merged;
}

function rewriteRequest(request: ModelRequest, settings: ResolvedOptions): { request: ModelRequest; names: string[] } {
  const offered = offeredTools(request, settings);
  const prompt = offered.tools.length === 0 ? undefined : renderReActToolPrompt(offered.tools, { promptTemplate: settings.promptTemplate });
  const history = request.messages.map(message => replayMessage(message, settings));
  const { toolChoice: _choice, parallelToolCalls: _parallel, stop: _stop, ...rest } = request;
  const stops = mergedStops(request, settings);
  return {
    names: offered.names,
    request: { ...rest, messages: prompt === undefined ? history : withPrompt(history, prompt), tools: [], ...(stops.length > 0 ? { stop: stops } : {}) }
  };
}

// ---------------------------------------------------------------------------------------------------------
// Provider wrapper

const CORRECTIONS: Record<ReActParseErrorCode, string> = {
  no_action_or_final: "Your last reply used neither format. Reply with \"Thought:\" and then either \"Action:\" and \"Action Input:\", or \"Final Answer:\".",
  both_action_and_final: "Your last reply had both an Action and a Final Answer. Reply with an Action and its Action Input, or with a Final Answer, not both.",
  unknown_tool: "Your last reply named a tool that is not offered. Use one of the listed tool names.",
  invalid_action_input: "Your last Action Input was not valid. Put a JSON object with the tool's arguments after \"Action Input:\".",
  protocol_marker: "Your last Action Input contained a chat-template or tool-protocol marker. Keep those tokens as literal tool data unless they are part of the tool-call envelope.",
  too_long: "Your last reply was too long. Reply again, briefly, in the same format.",
  too_many_steps: "Your last reply took too many steps. Give a Final Answer."
};

function sumUsage(total: ModelUsage | undefined, next: ModelUsage | undefined): ModelUsage | undefined {
  if (next === undefined) return total;
  if (total === undefined) return next;
  const merged: Record<string, unknown> = { ...total };
  for (const [key, value] of Object.entries(next)) {
    const before = merged[key];
    merged[key] = typeof value === "number" && typeof before === "number" ? before + value : value;
  }
  return merged as ModelUsage;
}

/**
 * The answer when no tool is offered (`toolChoice: "none"`, or every tool filtered out): the model was not taught
 * the format, so the reply is not parsed. A `Final Answer:` section wins; otherwise the text, minus a leading
 * `Thought:` line, is the answer.
 */
function answerWithoutTools(text: string): string {
  if (text.length > REACT_MAX_RESPONSE_CHARS) return text;
  const lines = text.trim().split("\n");
  for (let index = 0; index < lines.length; index++) {
    const found = labelOf(lines[index]!);
    if (found?.label === "final") return [found.rest, ...lines.slice(index + 1)].join("\n").trim();
  }
  const answer = (labelOf(lines[0] ?? "")?.label === "thought" ? lines.slice(1) : lines).join("\n").trim();
  return answer === "" ? text.trim() : answer;
}

function toolCallCount(messages: readonly Message[]): number {
  let count = 0;
  for (const message of messages) count += message.toolCalls?.length ?? 0;
  return count;
}

function declaresNativeTools(provider: ModelProvider): boolean {
  return provider.capabilities?.toolCalling?.value === "yes";
}

/**
 * Let a model without native tool calling use tools. The wrapper prepends the tool prompt to the system
 * message, rewrites tool calls and tool results in the history as `Action` and `Observation` text, parses the
 * reply and returns a native tool call (or the final answer), so the runtime runs the tool behind its normal
 * approval. A reply that does not parse is re-asked up to `maxParseRetries` times with a short corrective
 * message, then {@link ReActParseError} is thrown. Usage from every call is summed. When the request offers no
 * tool the model may call (`toolChoice: "none"`, as in the runtime's turn-limit answer), the reply is not parsed:
 * its `Final Answer:` section, or else its text, is the answer.
 *
 * The request passes through unchanged when it offers no tools, or when the provider declares native tool
 * calling and `onlyWhenNoNativeTools` is on. The wrapper does not stream: like `withModelFallback`, it answers
 * through `generate` only.
 */
export function withTextToolCalling(provider: ModelProvider, options?: TextToolCallingOptions): ModelProvider {
  if (typeof provider !== "object" || provider === null || typeof ownField(provider, "generate") !== "function") {
    throw new TypeError("provider must be an object with a generate function");
  }
  const settings = resolveOptions(options);
  const passesThrough = (request: ModelRequest) =>
    request.tools.length === 0 || (settings.onlyWhenNoNativeTools && declaresNativeTools(provider));
  const hardBudget = provider.hardBudget;
  return {
    id: provider.id,
    ...modelProviderDeclaration(provider),
    get supports() { return provider.supports; },
    ...(provider.honorsMaxOutputTokens !== undefined ? { honorsMaxOutputTokens: provider.honorsMaxOutputTokens } : {}),
    ...(provider.billing !== undefined ? { billing: provider.billing } : {}),
    ...(hardBudget === undefined ? {} : {
      hardBudget: { estimateInputTokens: (request: ModelRequest) => hardBudget.estimateInputTokens(passesThrough(request) ? request : rewriteRequest(request, settings).request) }
    }),
    ...(provider[OMEGA_MODEL_PROVIDER_SPEND_BINDING] !== undefined ? { [OMEGA_MODEL_PROVIDER_SPEND_BINDING]: provider[OMEGA_MODEL_PROVIDER_SPEND_BINDING] } : {}),
    [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: map => withTextToolCalling(map(provider), options),
    async generate(request: ModelRequest): Promise<ModelResponse> {
      if (passesThrough(request)) return provider.generate(request);
      const { request: base, names } = rewriteRequest(request, settings);
      const firstCall = toolCallCount(request.messages);
      let messages = base.messages;
      let usage: ModelUsage | undefined;
      for (let attempt = 1; ; attempt++) {
        request.signal?.throwIfAborted();
        const response = await provider.generate({ ...base, messages });
        request.signal?.throwIfAborted();
        usage = sumUsage(usage, response.usage);
        const { toolCalls: _ignored, usage: _usage, ...rest } = response;
        const finish = (fields: Partial<ModelResponse>): ModelResponse => ({ ...rest, ...(usage !== undefined ? { usage } : {}), ...fields } as ModelResponse);
        if (response.decline !== undefined) return finish({});
        const text = messageText(response.content);
        if (names.length === 0) return finish({ content: answerWithoutTools(text) });
        try {
          const step = parseReActText(text, names);
          if (step.kind === "final") return finish({ content: step.answer, ...(step.thought !== undefined ? { metadata: { ...response.metadata, reactThought: step.thought } } : {}) });
          const call: ToolCall = { id: `react_call_${firstCall}`, name: step.tool, ...toolCallArguments(step.input) };
          return finish({ content: "", toolCalls: [call], ...(step.thought !== undefined ? { metadata: { ...response.metadata, reactThought: step.thought } } : {}) });
        } catch (error) {
          if (!(error instanceof ReActParseError)) throw error;
          if (attempt > settings.maxParseRetries) throw new ReActParseError(error.code, error.length, attempt);
          messages = [
            ...messages,
            ...(error.code === "too_long" ? [] : [{ role: "assistant" as const, content: text }]),
            { role: "user", content: CORRECTIONS[error.code] }
          ];
        }
      }
    }
  };
}
