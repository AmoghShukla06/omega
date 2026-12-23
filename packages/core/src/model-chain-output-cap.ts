import type { ModelProvider } from "./types.js";

/**
 * What a chain of routes says about an output cap, as a spread: `true` only if every member enforces it, `false` if any
 * member refuses capped requests, else absent. A member that declares nothing is unknown, which is not a refusal.
 */
export function chainOutputCap(
  members: readonly ModelProvider[],
): Pick<ModelProvider, "honorsMaxOutputTokens"> {
  if (members.every((member) => member.honorsMaxOutputTokens === true))
    return { honorsMaxOutputTokens: true };
  return members.some((member) => member.honorsMaxOutputTokens === false)
    ? { honorsMaxOutputTokens: false }
    : {};
}
