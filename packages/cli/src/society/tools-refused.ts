/**
 * A model that takes no tools (many local ones) refuses every request that offers some. The members of
 * `omega society run` are offered tools to read the workspace, so such a model would answer none of them: here the
 * refused call is sent again without tools, and the member is told that it has none. The Future AGI gateway may
 * already have charged for a call it refused, so there the refusal is that member's error and only the calls after it
 * go without tools.
 */
import {
  isOneKeyFailoverForbidden,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import { wrapModelCalls } from "./model-call-wrapper.js";

/** What the run's report says when its members worked without tools. */
export const SOCIETY_RUN_NO_TOOLS_NOTE =
  "the model takes no tools, so members could not read this directory; check what the answer says about its files";

/** Ollama's, OpenRouter's, Groq's, vLLM's and llama.cpp's words for a model or a server that takes no tools at all. */
const TOOLS_REFUSED =
  /does not support (?:tools|tool (?:use|calls?|calling)|function calling)\b|no endpoints found that support tool use|\btool (?:use|calling)[`'"]? is not supported|requires --enable-auto-tool-choice|tools param requires --jinja/iu;

const NO_TOOLS_INSTRUCTION =
  "This model takes no tools, so you have none in this run: you cannot read files, search, run anything or ask another member, whatever is said above. When the task needs something only a file holds, say that you could not read it; never guess it.";

export interface ToolsFallbackModel {
  readonly provider: ModelProvider;
  /** Whether the model refused tools and is called without them. */
  refused(): boolean;
}

/**
 * Whether the CLI's `gateway` backend calls the Future AGI gateway here (`omega login` or `AGENTCC_API_KEY`) and not the
 * server of `OMEGA_MODEL_BASE_URL`. That backend's errors do not carry what core's shared rule reads.
 */
export function callsFutureAgiGateway(provider: ModelProvider, env: NodeJS.ProcessEnv): boolean {
  if (provider.route?.providerId !== "gateway") return false;
  const ownServer = (env.OMEGA_MODEL_BASE_URL?.trim() ?? "") !== "";
  return !ownServer || env.OMEGA_MODEL_API_KEY?.trim().startsWith("sk-agentcc-") === true;
}

/**
 * `inner`, called without tools from the first call it refuses because it takes none. With `sendOnce` the refused call
 * itself is never sent again, only the calls after it go without tools.
 */
export function withoutRefusedTools(inner: ModelProvider, sendOnce = false): ToolsFallbackModel {
  let refused = false;
  const offered = (request: ModelRequest): boolean => (request.tools?.length ?? 0) > 0;
  const refusal = (error: unknown): boolean => {
    if (!TOOLS_REFUSED.test(error instanceof Error ? error.message : String(error))) return false;
    refused = true;
    // Later calls offer no tools. This one goes out again only when core's shared rule for a gateway call allows it.
    return !(sendOnce || isOneKeyFailoverForbidden(error));
  };
  const generate: ModelProvider["generate"] = async (request) => {
    if (!offered(request)) return await inner.generate(request);
    if (refused) return await inner.generate(withoutTools(request));
    try {
      return await inner.generate(request);
    } catch (error) {
      if (!refusal(error)) throw error;
      return await inner.generate(withoutTools(request));
    }
  };
  const stream = async function* (request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (!offered(request)) return yield* inner.stream!(request);
    if (refused) return yield* inner.stream!(withoutTools(request));
    let answered = false;
    try {
      for await (const event of inner.stream!(request)) {
        answered ||= event.kind !== "model.stream.started";
        yield event;
      }
    } catch (error) {
      if (answered || !refusal(error)) throw error;
      yield* inner.stream!(withoutTools(request));
    }
  };
  return { provider: wrapModelCalls(inner, { generate, stream }), refused: () => refused };
}

function withoutTools(request: ModelRequest): ModelRequest {
  const { toolChoice: _toolChoice, ...rest } = request;
  const [first, ...others] = request.messages;
  const messages =
    first?.role === "system" && typeof first.content === "string"
      ? [{ ...first, content: `${first.content}\n\n${NO_TOOLS_INSTRUCTION}` }, ...others]
      : [{ role: "system" as const, content: NO_TOOLS_INSTRUCTION }, ...request.messages];
  return { ...rest, tools: [], messages };
}
