import { describe, expect, it } from "vitest";
import {
  BRANCH_FORK_POINTER,
  buildBranchPrompt,
  createPromptWorkflowSlashCommands,
  type PromptWorkflowSlashContext,
} from "./prompt-workflow-surface.js";

function run(
  line: string,
  json = false,
): { readonly text: string; readonly ctx: PromptWorkflowSlashContext } {
  const chunks: string[] = [];
  const ctx: PromptWorkflowSlashContext = { pendingTurnInput: undefined };
  const commands = createPromptWorkflowSlashCommands<PromptWorkflowSlashContext>({
    io: {
      stdout: {
        write: (value: string) => {
          chunks.push(value);
          return true;
        },
      },
    },
    json,
  });
  const branch = commands.find((command) => command.name === "/branch");
  if (branch === undefined) throw new Error("no /branch command");
  void branch.run(line, ctx);
  return { text: chunks.join(""), ctx };
}

describe("/branch points to /fork for branching the conversation", () => {
  it("names /fork in its help summary", () => {
    const commands = createPromptWorkflowSlashCommands<PromptWorkflowSlashContext>({
      io: { stdout: { write: () => true } },
      json: false,
    });
    expect(commands.find((command) => command.name === "/branch")?.summary).toContain(
      "to branch this conversation, use /fork",
    );
  });

  it("prints the pointer with usage when no branch name is given, and queues nothing", () => {
    const human = run("/branch");
    expect(human.ctx.pendingTurnInput).toBeUndefined();
    expect(human.text).toContain(`${BRANCH_FORK_POINTER}: /fork [session-id]`);
    expect(human.text).toContain("Try: /branch feature/chat-polish");

    const json = run("/branch --json");
    expect(json.ctx.pendingTurnInput).toBeUndefined();
    expect(JSON.parse(json.text)).toEqual({
      commandError: expect.objectContaining({
        reason: "missing-arguments",
        hint: BRANCH_FORK_POINTER,
        next: {
          help: "/help branch",
          commandsJson: "/commands branch --json",
          forkConversation: "/fork [session-id]",
        },
      }),
    });
  });

  it("keeps /branch <name> as the git-branch turn and prints the pointer after the receipt", () => {
    const human = run("/branch feature/x");
    expect(human.ctx.pendingTurnInput).toBe(buildBranchPrompt("feature/x"));
    expect(human.text).toContain(`${BRANCH_FORK_POINTER}.`);
    expect(buildBranchPrompt("feature/x")).not.toContain("/fork");

    const json = run("/branch feature/x --json");
    expect(json.text.trim().split("\n")).toHaveLength(1);
    expect(json.text).not.toContain(BRANCH_FORK_POINTER);
  });
});
