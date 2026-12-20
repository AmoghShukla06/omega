import type { RunInput } from "@omega/core";

const TURN_CONTEXT_HEADER = "Prior Omega work (reference only):";

/**
 * Keep recalled context out of the agent instructions so a per-turn hint cannot invalidate a
 * provider's reusable system-prompt/tool prefix. The returned content is still part of this user
 * turn, after the user's text and any multimodal parts.
 */
export function appendTurnPromptContext(
  input: RunInput["input"],
  context: string | undefined,
): RunInput["input"] {
  const trimmedContext = context?.trim();
  if (trimmedContext === undefined || trimmedContext.length === 0) {
    return input;
  }

  const contextText = `${TURN_CONTEXT_HEADER}\n${trimmedContext}`;
  if (typeof input === "string") {
    return input.length === 0 ? contextText : `${input}\n\n${contextText}`;
  }

  return [...input, { type: "text", text: contextText }];
}
