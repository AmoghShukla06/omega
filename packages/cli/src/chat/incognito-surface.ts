import { writeOut } from "./utils.js";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatCommandIo } from "./types.js";

export interface IncognitoSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly isIncognito: () => boolean;
  readonly enableIncognito: () => void;
}

/** Enable a no-persistence chat for the rest of the current process. */
export function createIncognitoSlashCommand<Ctx>(
  input: IncognitoSlashCommandInput,
): ChatSlashCommand<Ctx> {
  return {
    name: "/incognito",
    summary: "stop saving this chat's transcript, memory, and learning",
    source: "builtin",
    run: async () => {
      if (!input.isIncognito()) {
        input.enableIncognito();
      }
      const result = {
        command: "/incognito",
        ok: true,
        enabled: true,
        detail:
          "Incognito is on for this chat. New turns will not be saved to the transcript, memory, learning, or trajectory store.",
      } as const;
      writeOut(
        input.io,
        input.json ? `${JSON.stringify({ incognito: result })}\n` : `✓ ${result.detail}\n`,
      );
    },
  };
}
