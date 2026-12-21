import { describe, expect, it, vi } from "vitest";
import { createManualSkillSlashCommand } from "../manual-skill-command.js";
import type { ChatCommandIo } from "../types.js";

async function commandFor(text: string) {
  const output: string[] = [];
  const load = vi.fn(async ({ name }: { readonly name: string }) => ({
    kind: "skill file",
    name,
    text: "Follow the release checklist.",
  }));
  const command = createManualSkillSlashCommand(
    { json: false, tools: [{ name: "load_skill", execute: load } as never] },
    {
      stdout: {
        write: (value: string) => {
          output.push(value);
          return true;
        },
      },
    } as ChatCommandIo,
  );
  const context = { pendingTurnInput: undefined as string | undefined };
  await command.run(text, context);
  return { context, load, output };
}

describe("manual skill slash command", () => {
  it("loads a known skill and queues its instructions with inline arguments", async () => {
    const result = await commandFor("/skill release-notes from the last release");
    expect(result.load).toHaveBeenCalledWith({ name: "release-notes" }, expect.anything());
    expect(result.context.pendingTurnInput).toBe(
      "Follow the release checklist.\n\nfrom the last release",
    );
    expect(result.output.join("")).toContain("sending it to the model");
  });

  it("accepts the @name spelling and emits a receipt for --json", async () => {
    const output: string[] = [];
    const command = createManualSkillSlashCommand(
      {
        json: false,
        tools: [
          {
            name: "load_skill",
            execute: async () => ({ kind: "learned skill", text: "instructions" }),
          } as never,
        ],
      },
      {
        stdout: {
          write: (value: string) => {
            output.push(value);
            return true;
          },
        },
      } as ChatCommandIo,
    );
    const context = { pendingTurnInput: undefined as string | undefined };
    await command.run("/skill @release-notes --json", context);
    expect(context.pendingTurnInput).toBeUndefined();
    expect(JSON.parse(output.join("")).protocol).toBe("omega-manual-skill/v1");
  });
});
