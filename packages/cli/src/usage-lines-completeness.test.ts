import { describe, expect, it } from "vitest";
import { AGENT_MAILBOX_COMMANDS } from "./family-inventories/agent-mailbox.js";
import { PROMPT_COMMANDS } from "./family-inventories/prompt.js";
import { SUPPLEMENTAL_FAMILY_REFERENCES } from "./family-reference-supplement.js";
import { subagentTaskFromArgs } from "./subagent-command.js";

// Usage lines must name every flag the command reads: a user who reads only the help would
// otherwise never learn that a subcommand takes --store, or how the task reaches the worker.

describe("usage lines name the flags the commands read", () => {
  it("help --all lists the learn loop and its nested commands", () => {
    const learn = SUPPLEMENTAL_FAMILY_REFERENCES.find((family) => family.family === "learn");
    expect(learn?.lines).toEqual(expect.arrayContaining([
      expect.stringMatching(/^omega learn loop --dataset/),
      expect.stringMatching(/^omega learn loop retention --receipts/),
      expect.stringMatching(/^omega learn loop imitate --peer-trace/)
    ]));
  });

  it("every agent-mailbox subcommand line names --store", () => {
    for (const line of AGENT_MAILBOX_COMMANDS.lines) {
      expect(line.usage, line.usage).toContain("[--store .omega/agent-mailboxes.json]");
    }
  });

  it("subagent run's missing-task usage names --task-file and stdin delivery", async () => {
    await expect(subagentTaskFromArgs(["--command", "agent-cli"])).rejects.toThrow(
      /--task-file <path\|->[\s\S]*standard input/
    );
  });

  it("help --all lists --store on prompt get", () => {
    const get = PROMPT_COMMANDS.lines.find((line) => line.usage.startsWith("omega prompt get"))?.usage;
    expect(get).toContain("[--store .omega/prompts.json]");
  });
});
