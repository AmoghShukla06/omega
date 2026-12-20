import type { ToolDefinition } from "@omega/core";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

const MANUAL_SKILL_PROTOCOL = "omega-manual-skill/v1" as const;

export interface ManualSkillCommandContext {
  pendingTurnInput: string | undefined;
}

/** `/skill <name> [arguments]` reads the same admitted load_skill surface the model sees, then queues one turn. */
export function createManualSkillSlashCommand<Ctx extends ManualSkillCommandContext>(
  input: { readonly json: boolean; readonly tools: readonly ToolDefinition[] },
  io: ChatCommandIo,
): ChatSlashCommand<Ctx> {
  return {
    name: "/skill",
    summary: "run a loaded skill by name",
    acceptsArgs: true,
    source: "builtin",
    run: async (line, context) => {
      const tokens = line.trim().split(/\s+/u).slice(1);
      const json = input.json || tokens.includes("--json");
      const positional = tokens.filter((token) => token !== "--json");
      const requested = positional[0]?.replace(/^@/u, "");
      const args = positional.slice(1).join(" ").trim();
      if (requested === undefined || requested.length === 0) {
        writeOut(io, "Usage: /skill <name> [arguments] — use /skills to see loaded names.\n");
        return;
      }
      const tool = input.tools.find((candidate) => candidate.name === "load_skill");
      if (tool === undefined) {
        writeOut(
          io,
          "Skill loading is unavailable in this session; /skills shows the available surfaces.\n",
        );
        return;
      }
      try {
        const loaded = (await tool.execute({ name: requested }, {} as never)) as {
          readonly text?: unknown;
          readonly kind?: unknown;
        };
        const text = typeof loaded.text === "string" ? loaded.text : "";
        if (text.length === 0) {
          writeOut(io, `Skill "${requested}" did not provide instructions, so nothing was sent.\n`);
          return;
        }
        if (json) {
          writeOut(
            io,
            `${JSON.stringify({
              protocol: MANUAL_SKILL_PROTOCOL,
              name: requested,
              kind: loaded.kind ?? "unknown",
              execution: {
                status: "loaded",
                modelTurn: false,
                nonJsonInvocationQueuesModelTurn: true,
              },
              next: args.length > 0 ? `/skill ${requested} ${args}` : `/skill ${requested}`,
            })}\n`,
          );
          return;
        }
        writeOut(
          io,
          `✓ loaded skill "${requested}"${args.length > 0 ? " with arguments" : ""}; sending it to the model.\n`,
        );
        context.pendingTurnInput = args.length > 0 ? `${text}\n\n${args}` : text;
      } catch (error) {
        const reason = error instanceof Error ? error.message : "the skill could not be loaded";
        writeOut(io, `Could not load skill "${requested}": ${reason}\n`);
      }
    },
  };
}
