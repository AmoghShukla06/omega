import {
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  withTextToolCalling,
  type ModelProvider,
  type ModelProviderPhysicalMapper,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";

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
  const calls = withTextToolCalling({
    id: provider.id,
    supports: provider.supports,
    generate: async (request) => labelPlainAnswer(await provider.generate(request)),
  });
  return Object.assign(withTextToolCalling(provider), {
    generate: (request: ModelRequest) =>
      request.tools.length === 0 ? provider.generate(request) : calls.generate(request),
    [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: (map: ModelProviderPhysicalMapper) =>
      adaptTextToolCalls(map(provider)),
  });
}

const REACT_LABEL = /^[ \t]*(?:thought|action|action input|final answer):/im;

/** Small models often answer a plain question without the format. That reply is the answer, not a parse error. */
function labelPlainAnswer(response: ModelResponse): ModelResponse {
  const { content, decline } = response;
  return decline !== undefined || typeof content !== "string" || REACT_LABEL.test(content)
    ? response
    : { ...response, content: `Final Answer: ${content}` };
}
