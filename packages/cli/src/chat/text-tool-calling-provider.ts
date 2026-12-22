import {
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  withTextToolCalling,
  type ModelProvider,
  type ModelProviderPhysicalMapper,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { createIdentifierSuffix } from "../identifiers.js";

/** Opts a model whose tool support is unknown into text tool-calling. */
export const CHAT_TEXT_TOOL_CALLING_FLAG = "--text-tool-calling";

/**
 * Lets a model without native tool calls use the chat's tools, through core's ReAct text adapter.
 *
 * A route resolved as `toolCalling: no` is adapted on its own, an unknown one only with `optIn`, and a native one
 * never. Wrap outside the retry, budget and admission layers: the adapter re-asks a malformed reply, and every
 * re-ask is a physical call those layers must see.
 */
export function withChatTextToolCalling(
  provider: ModelProvider,
  optIn: boolean,
  onActive: (notice: string) => void,
): ModelProvider {
  const toolCalling = provider.capabilities?.toolCalling?.value ?? "unknown";
  if (toolCalling !== "no" && !(toolCalling === "unknown" && optIn)) return provider;
  onActive(`Text tool-calling active for ${provider.id}; responses will not stream.`);
  return adaptTextToolCalls(provider);
}

function adaptTextToolCalls(provider: ModelProvider): ModelProvider {
  return Object.assign(withTextToolCalling(provider), {
    generate: (request: ModelRequest) =>
      request.tools.length === 0
        ? provider.generate(request)
        : generateWithTools(provider, request),
    [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: (map: ModelProviderPhysicalMapper) =>
      adaptTextToolCalls(map(provider)),
  });
}

/** Core's parser refuses a long reply, so it reads only tool calls: an answer waits here and goes back on the result. */
async function generateWithTools(
  provider: ModelProvider,
  request: ModelRequest,
): Promise<ModelResponse> {
  let answer: string | undefined;
  const adapter = withTextToolCalling({
    id: provider.id,
    supports: provider.supports,
    generate: async (textRequest) => {
      const response = await provider.generate(textRequest);
      answer = answerOf(response);
      return answer === undefined ? response : { ...response, content: "Final Answer:" };
    },
  });
  const response = await adapter.generate(request);
  return answer === undefined ? withUniqueCallIds(response) : { ...response, content: answer };
}

/**
 * Core numbers calls from the tool calls in the request. Chat keeps only text between turns, so that number
 * restarts every turn, and the TUI keys its cards by id. The id stays under the 40 characters some providers allow.
 */
function withUniqueCallIds(response: ModelResponse): ModelResponse {
  if (response.toolCalls === undefined) return response;
  const uniqueId = () => `react_${createIdentifierSuffix().replaceAll("-", "")}`;
  return {
    ...response,
    toolCalls: response.toolCalls.map((call) => ({ ...call, id: uniqueId() })),
  };
}

const ACTION = /(?:^|\n)[ \t]*action:/i;
const ACTION_INPUT = /\n[ \t]*action input:/i;
/** Everything up to the first `Final Answer:` label. */
const FINAL_ANSWER = /^(?:[\s\S]*?\n)?[ \t]*final answer:/i;
/** A first `Thought:` line, when there is text after it. */
const LEADING_THOUGHT = /^\s*thought:[^\n]*\n(?=[\s\S]*\S)/i;

/**
 * Small models often answer without the format, and an answer can hold an `action:` line of its own (a YAML key, a
 * to-do). Only an `Action:` line with an `Action Input:` line after it asks for a tool; any other reply is the answer,
 * without its `Final Answer:` label or leading thought.
 */
function answerOf({ content, decline }: ModelResponse): string | undefined {
  if (decline !== undefined || typeof content !== "string" || asksForTool(content))
    return undefined;
  return content.replace(FINAL_ANSWER.test(content) ? FINAL_ANSWER : LEADING_THOUGHT, "").trim();
}

function asksForTool(text: string): boolean {
  const action = text.search(ACTION);
  return action !== -1 && ACTION_INPUT.test(text.slice(action + 1));
}
