/**
 * The session's model as a person reads it.
 *
 * `omega chat --backend anthropic --model fable` runs Claude Fable 5.1, so the session's model is `claude-fable-5-1`,
 * the id the backend resolved. Anything keyed by the model reads that id alone: the turn's price, the route, `/cost`,
 * the saved session. Where a person reads it (the HUD, the welcome line, `/model`, `/status`), the name typed stays
 * beside it: `claude-fable-5-1 (from fable)`. A full id typed as itself has no suffix, and neither does a route that
 * names the id (`--model anthropic/claude-fable-5-1`).
 */

/** The name typed for the session's model (`--model fable`, `/model fable`) and the id it resolved to. */
export interface ChatRequestedModel {
  /** The name as typed, trimmed: `fable`. */
  readonly name: string;
  /** The id the backend resolved it to: `claude-fable-5-1`. */
  readonly model: string;
}

/**
 * `{ name, model }` when `typed` names a different id than `model`, else `undefined`: nothing was typed, the name is
 * the id itself, or it names the id as a route (`anthropic/claude-fable-5-1`, `ollama/qwen2.5:3b`).
 */
export function chatRequestedModel(typed: string | undefined, model: string): ChatRequestedModel | undefined {
  const name = typed?.trim();
  if (name === undefined || name.length === 0 || name === model || name.endsWith(`/${model}`)) {
    return undefined;
  }
  return { name, model };
}

/** The typed name while `model` is still the id it resolved to; `undefined` once a later switch replaced that id. */
export function requestedModelName(model: string, requested: ChatRequestedModel | undefined): string | undefined {
  return requested !== undefined && requested.model === model ? requested.name : undefined;
}

/** `claude-fable-5-1 (from fable)`, or `model` alone when no other name was typed for it. */
export function formatChatModelLabel(model: string, requestedName?: string): string {
  return requestedName !== undefined && requestedName !== model ? `${model} (from ${requestedName})` : model;
}

/** Providers whose own models need no provider name: the id already says who made it and who serves it. */
const HOME_PROVIDERS: readonly (readonly [idPattern: RegExp, provider: string])[] = [
  [/^(?:gpt-|chatgpt-|codex-|o\d)/u, "openai"],
  [/^claude-/u, "anthropic"],
  [/^gemini-/u, "google"],
];

/**
 * The model with the provider that serves it, as `/model` takes it: `fx/gpt-4o`. Two providers can serve one id, so a
 * reader cannot tell from the id alone which one answers. The provider is left out where the id says it
 * (`gpt-4o` on openai), where the id starts with it, and on the built-in echo and test routes.
 */
export function modelWithProvider(model: string, provider: string | undefined): string {
  if (provider === undefined || provider.length === 0 || provider === model || provider === "echo" || provider === "injected") return model;
  if (model.startsWith(`${provider}/`) || HOME_PROVIDERS.some(([id, home]) => home === provider && id.test(model))) return model;
  return `${provider}/${model}`;
}
