import { describe, expect, it } from "vitest";
import { createCopySlashCommand, handleCopyCommand } from "./copy-surface.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const chunks: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        chunks.push(value);
        return true;
      }
    },
    text: () => chunks.join("")
  };
}

describe("copy surface OSC 52 clipboard", () => {
  it("emits the exact OSC 52 escape sequence on a TTY even without an OS clipboard bridge", async () => {
    const out = capture();
    await handleCopyCommand({
      io: { stdout: out.stdout, isTty: true },
      json: false,
      text: "hi"
    });

    // base64("hi") === "aGk="
    expect(out.text()).toContain("\x1b]52;c;aGk=\x07");
  });

  it("also emits OSC 52 when the OS clipboard path succeeds", async () => {
    const out = capture();
    const copied: string[] = [];
    await handleCopyCommand({
      io: {
        stdout: out.stdout,
        isTty: true,
        copyText: (text) => {
          copied.push(text);
        }
      },
      json: false,
      text: "hi"
    });

    expect(copied).toEqual(["hi"]);
    expect(out.text()).toContain("\x1b]52;c;aGk=\x07");
    expect(out.text()).toContain("Copied");
  });

  it("does not inject the OSC 52 escape when output is not a TTY", async () => {
    const out = capture();
    await handleCopyCommand({
      io: { stdout: out.stdout, isTty: false },
      json: false,
      text: "hi"
    });

    expect(out.text()).not.toContain("\x1b]52;c;");
  });

  it("suppresses the OSC 52 escape in JSON mode so the receipt line stays parseable on a TTY", async () => {
    const out = capture();
    await handleCopyCommand({
      io: { stdout: out.stdout, isTty: true },
      json: true,
      text: "hi"
    });

    expect(out.text()).not.toContain("\x1b]52;c;");
    // The escape would otherwise prepend non-JSON bytes onto the machine-parsed line.
    expect(() => JSON.parse(out.text())).not.toThrow();
  });

  it("does not emit OSC 52 for empty text", async () => {
    const out = capture();
    await handleCopyCommand({
      io: { stdout: out.stdout, isTty: true },
      json: false,
      text: ""
    });

    expect(out.text()).not.toContain("\x1b]52;c;");
  });

  it("threads workflow cockpit evidence through /copy JSON output", async () => {
    const out = capture();
    const copied: string[] = [];
    const command = createCopySlashCommand({
      io: {
        stdout: out.stdout,
        copyText: async (text) => { copied.push(text); }
      },
      json: false,
      getText: () => "assistant reply",
      getLastWorkflowReceipt: copyWorkflowReceipt
    });

    await command.run("/copy --json", undefined as never);

    const receipt = JSON.parse(out.text()) as {
      copy: {
        ok: boolean;
        status: string;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
        modelTurn: boolean;
      };
    };
    expect(copied).toEqual(["assistant reply"]);
    expect(receipt.copy).toMatchObject({
      ok: true,
      status: "copied",
      workflow: {
        summary: "needs setup: next action Inspect /copy --json and /save <path> --json before claiming output handoff readiness.",
        blocker: "needs setup: next action Inspect /copy --json and /save <path> --json before claiming output handoff readiness.",
        last: { available: true }
      },
      modelTurn: false
    });
  });

  it("threads workflow cockpit evidence through empty /copy human output", async () => {
    const out = capture();
    const command = createCopySlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getText: () => "",
      getLastWorkflowReceipt: copyWorkflowReceipt
    });

    await command.run("/copy", undefined as never);

    expect(out.text()).toContain("Nothing to copy yet");
    expect(out.text()).toContain("Workflow: needs setup: next action Inspect /copy --json and /save <path> --json before claiming output handoff readiness.");
    expect(out.text()).toContain("inspect=/route last --json");
    expect(out.text()).toContain("control=/route elastic|auto|direct|organism|society");
  });
});

function copyWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "output handoff integration work",
      signalCount: 3,
      signals: ["copy", "save", "handoff"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-copy",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /copy --json and /save <path> --json before claiming output handoff readiness."]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked",
        organCoverage: {
          externalResearchNodeCount: 1,
          runtimeOrganNodeCount: 1,
          capabilityMapNodeCount: 1,
          coveredNodeCount: 3,
          coveredOrgans: ["external research", "runtime organs", "capability map"],
          fullStackOrganCoverage: true
        }
      }
    }
  };
}

describe("/copy code [n] copies one code block of the latest reply", () => {
  const reply = "Two snippets:\n\n```ts\nconst a = 1;\n```\n\n```sh\npnpm test\n```\n";

  function copyCommand(text: string) {
    const out = capture();
    const copied: string[] = [];
    const command = createCopySlashCommand({
      io: { stdout: out.stdout, copyText: async (value) => { copied.push(value); } },
      json: false,
      getText: (ordinal) => (ordinal === 1 ? text : "")
    });
    return { out, copied, run: (line: string) => command.run(line, undefined as never) };
  }

  it("lists the blocks with their first lines and copies nothing when there are several and no n", async () => {
    const h = copyCommand(reply);
    await h.run("/copy code");
    expect(h.copied).toEqual([]);
    expect(h.out.text()).toContain("The latest reply has 2 code blocks. Copy one with /copy code <n>:");
    expect(h.out.text()).toContain("1. [ts] const a = 1;");
    expect(h.out.text()).toContain("2. [sh] pnpm test");
  });

  it("copies block n without its fences, through the same delivery as /copy", async () => {
    const h = copyCommand(reply);
    await h.run("/copy code 2");
    expect(h.copied).toEqual(["pnpm test"]);
    expect(h.out.text()).toContain("Copied code block 2 of 2 (sh, 1 line)");
  });

  it("copies the only block when the reply has one", async () => {
    const h = copyCommand("```py\nprint(1)\n```");
    await h.run("/copy code --json");
    expect(h.copied).toEqual(["print(1)"]);
    expect(JSON.parse(h.out.text())).toEqual({
      copy: expect.objectContaining({ command: "/copy code --json", ok: true, status: "copied", target: "code_block", chars: 8, modelTurn: false })
    });
  });

  it("reports a number past the last block, a reply without blocks, and no reply, copying nothing", async () => {
    const past = copyCommand(reply);
    await past.run("/copy code 3");
    expect(past.copied).toEqual([]);
    expect(past.out.text()).toContain("There is no code block 3: the latest reply has 2 code blocks. /copy code lists them.");

    const prose = copyCommand("no code here");
    await prose.run("/copy code --json");
    expect(prose.copied).toEqual([]);
    expect(JSON.parse(prose.out.text())).toEqual({
      copy: expect.objectContaining({ ok: false, status: "empty", target: "code_block", reason: "no_code_blocks" })
    });

    const empty = copyCommand("");
    await empty.run("/copy code");
    expect(empty.copied).toEqual([]);
    expect(empty.out.text()).toContain("Nothing to copy yet");
  });

  it("returns the numbered list as JSON with the next commands", async () => {
    const h = copyCommand(reply);
    await h.run("/copy code --json");
    expect(JSON.parse(h.out.text())).toEqual({
      copy: expect.objectContaining({
        status: "choose",
        target: "code_block",
        blocks: [
          { n: 1, lang: "ts", lines: 1, firstLine: "const a = 1;" },
          { n: 2, lang: "sh", lines: 1, firstLine: "pnpm test" }
        ],
        next: ["/copy code 1", "/copy code 2"],
        copiedToClipboard: false
      })
    });
  });

  it("strips terminal escapes from block previews", async () => {
    const h = copyCommand("```\n\u001b]0;title\u0007evil()\n```\n```\nok()\n```");
    await h.run("/copy code");
    expect(h.out.text()).not.toContain("\u001b");
    expect(h.out.text()).toContain("evil()");
  });

  it("keeps /copy and /copy <n> unchanged and refuses other arguments", async () => {
    const h = copyCommand(reply);
    await h.run("/copy");
    expect(h.copied).toEqual([reply]);
    await h.run("/copy code two");
    expect(h.out.text()).toContain("Command not run: /copy only accepts");
    expect(h.copied).toHaveLength(1);
  });
});
