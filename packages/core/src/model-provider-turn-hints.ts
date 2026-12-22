import { ownField } from "./own-fields.js";
import type { ModelProvider } from "./types.js";

/**
 * What a provider says about the transcript the runtime sends it, for one provider or for a fan-in over several. Route
 * policy, modality filtering and circuit breakers can change the selected child between turns, so none of them narrow
 * this declaration. Kept separate from route identity/limits so a facade never borrows those from one child.
 * Internal: single-child wrappers get this through modelProviderDeclaration.
 *
 * - `keepsTurnHints` only when EVERY possible child opts in. Empty, inherited and accessor declarations do not opt in.
 * - `holdsConversation` when ANY child says so: leaving out a tool result the server waits for fails its request.
 */
export function modelProviderTranscriptDeclaration(providers: readonly ModelProvider[]): Pick<ModelProvider, "keepsTurnHints" | "holdsConversation"> {
  const keepsTurnHints = providers.length > 0 && providers.every((provider) => {
    const field = Object.getOwnPropertyDescriptor(provider, "keepsTurnHints");
    return field !== undefined && Object.hasOwn(field, "value") && field.value === true;
  });
  const holdsConversation = providers.some((provider) => ownField(provider, "holdsConversation") === true);
  return { ...(keepsTurnHints ? { keepsTurnHints: true } : {}), ...(holdsConversation ? { holdsConversation: true } : {}) };
}
