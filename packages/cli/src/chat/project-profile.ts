import type { ChatProfileSelection } from "./types.js";

/** Commands a chat prints for another terminal, and whose answer or setting is saved in the profile they run in. */
const PROFILE_COMMANDS =
  /omega (?:permissions trust-directory|plugins (?:add|enable)|mcp trust)\b/gu;

/**
 * A profile the project chose is set for this chat only, not in another terminal, and an answer is saved per profile: a
 * command meant for another terminal has to name it.
 */
export function withProjectProfile(
  text: string,
  profile: ChatProfileSelection | undefined,
): string {
  if (profile?.source !== "project") return text;
  return text.replace(PROFILE_COMMANDS, (command) => `OMEGA_PROFILE=${profile.name} ${command}`);
}
