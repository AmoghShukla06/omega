import { describe, expect, it } from "vitest";
import { createPromptWorkflowSlashCommands, type PromptWorkflowSlashContext } from "./prompt-workflow-surface.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        buffer.push(value);
        return true;
      }
    },
    text: () => buffer.join("")
  };
}

function createHarness(globalJson = false, workflowReceipt?: ChatWorkflowTurnReceipt): {
  readonly out: ReturnType<typeof capture>;
  readonly ctx: PromptWorkflowSlashContext;
  readonly run: (line: string) => void;
} {
  const out = capture();
  const ctx: PromptWorkflowSlashContext = { pendingTurnInput: undefined };
  const commands = createPromptWorkflowSlashCommands<PromptWorkflowSlashContext>({
    io: { stdout: out.stdout },
    json: globalJson,
    ...(workflowReceipt !== undefined ? { getLastWorkflowReceipt: () => workflowReceipt } : {})
  });
  return {
    out,
    ctx,
    run(line: string): void {
      const token = line.trim().split(/\s+/, 1)[0] ?? "";
      const command = commands.find((candidate) => candidate.name === token);
      if (command === undefined) {
        throw new Error(`No command for ${line}`);
      }
      void command.run(line, ctx);
    }
  };
}

function jsonLines(output: string): unknown[] {
  return output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as unknown);
}

function previewLines(output: string): Array<{
  promptWorkflowPreview: {
    protocol: string;
    command: string;
    invokedAs: string;
    workflow: string;
    args: string;
    prompt: { included: boolean; chars: number; sourceBuilder: string };
    execution: { status: string; modelTurn: boolean; pendingTurnQueued: boolean };
    safety: { noShell: boolean; noWrites: boolean; noLiveNetwork: boolean; noSecretReads: boolean };
    next: string[];
    workflowCockpit?: { summary: string; blocker?: string; last: { available: boolean } };
  };
}> {
  return jsonLines(output).filter((line): line is {
    promptWorkflowPreview: {
      protocol: string;
      command: string;
      invokedAs: string;
      workflow: string;
      args: string;
      prompt: { included: boolean; chars: number; sourceBuilder: string };
      execution: { status: string; modelTurn: boolean; pendingTurnQueued: boolean };
      safety: { noShell: boolean; noWrites: boolean; noLiveNetwork: boolean; noSecretReads: boolean };
      next: string[];
      workflowCockpit?: { summary: string; blocker?: string; last: { available: boolean } };
    };
  } => typeof line === "object" && line !== null && "promptWorkflowPreview" in line);
}

describe("prompt workflow slash surface", () => {
  it("emits typed JSON command errors for missing branch names", () => {
    const h = createHarness();

    h.run("/branch --json");

    expect(h.ctx.pendingTurnInput).toBeUndefined();
    expect(jsonLines(h.out.text())[0]).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        input: "/branch --json",
        token: "/branch",
        reason: "missing-arguments",
        args: "--json",
        detail: "missing branch name",
        valid: ["/branch <name>", "--json"],
        examples: ["/branch feature/chat-polish"],
        next: {
          help: "/help branch",
          commandsJson: "/commands branch --json",
          forkConversation: "/fork [session-id]"
        }
      })
    });
  });

  it("uses global JSON mode and human errors for missing branch names", () => {
    const json = createHarness(true);
    json.run("/branch");

    expect(json.ctx.pendingTurnInput).toBeUndefined();
    expect(jsonLines(json.out.text())[0]).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        input: "/branch",
        token: "/branch",
        reason: "missing-arguments",
        detail: "missing branch name"
      })
    });

    const human = createHarness();
    human.run("/branch");

    expect(human.ctx.pendingTurnInput).toBeUndefined();
    expect(jsonLines(human.out.text())).toEqual([]);
    expect(human.out.text()).toContain("Command not run: /branch missing branch name.");
    expect(human.out.text()).toContain("Arguments: none");
    expect(human.out.text()).toContain("Search: /help branch");
  });

  it("previews valid prompt workflows as no-turn JSON receipts", () => {
    const cases = [
      {
        line: "/review src/chat --json",
        command: "/review",
        workflow: "review",
        args: "src/chat",
        sourceBuilder: "buildReviewPrompt"
      },
      {
        line: "/code-review src/chat --json",
        command: "/code-review",
        workflow: "code-review",
        args: "src/chat",
        sourceBuilder: "buildReviewPrompt"
      },
      {
        line: "/security-review src/auth --json",
        command: "/security-review",
        workflow: "security-review",
        args: "src/auth",
        sourceBuilder: "buildSecurityReviewPrompt"
      },
      {
        line: "/simplify src/chat --json",
        command: "/simplify",
        workflow: "simplify",
        args: "src/chat",
        sourceBuilder: "buildSimplifyPrompt"
      },
      {
        line: "/commit ship preview receipts --json",
        command: "/commit",
        workflow: "commit",
        args: "ship preview receipts",
        sourceBuilder: "buildCommitPrompt"
      },
      {
        line: "/branch --json feature/chat-preview --json",
        command: "/branch",
        workflow: "branch",
        args: "feature/chat-preview",
        sourceBuilder: "buildBranchPrompt"
      }
    ];

    for (const item of cases) {
      const h = createHarness();

      h.run(item.line);

      expect(h.ctx.pendingTurnInput, item.line).toBeUndefined();
      expect(previewLines(h.out.text())).toEqual([
        {
          promptWorkflowPreview: expect.objectContaining({
            protocol: "omega-chat-prompt-workflow-preview/v0",
            command: item.command,
            invokedAs: item.line,
            workflow: item.workflow,
            args: item.args,
            prompt: expect.objectContaining({
              included: false,
              chars: expect.any(Number),
              sourceBuilder: item.sourceBuilder
            }),
            execution: {
              status: "preview",
              modelTurn: false,
              pendingTurnQueued: false
            },
            safety: {
              noShell: true,
              noWrites: true,
              noLiveNetwork: true,
              noSecretReads: true
            }
          })
        }
      ]);
      expect(previewLines(h.out.text())[0]!.promptWorkflowPreview.prompt.chars).toBeGreaterThan(40);
      expect(h.out.text()).not.toContain("Return findings first");
      expect(h.out.text()).not.toContain("Use governed shell commands only");
    }
  });

  it("CHAT-LINE-003 global JSON queues prompt workflows without an inline preview flag", () => {
    const h = createHarness(true);

    h.run("/review src/chat");

    expect(h.ctx.pendingTurnInput).toContain("src/chat");
    expect(previewLines(h.out.text())[0]?.promptWorkflowPreview).toEqual(expect.objectContaining({
      protocol: "omega-chat-prompt-workflow-preview/v0",
      command: "/review",
      workflow: "review",
      args: "src/chat"
    }));
  });

  it("preserves valid branch prompts without JSON control flags", () => {
    const h = createHarness();

    h.run("/branch feature/chat-polish");

    expect(h.out.text()).toContain("workflow queued: /branch -> model turn");
    expect(h.out.text()).toContain("scope: feature/chat-polish");
    expect(h.out.text()).toContain("effects: read files, run governed shell, modify git state");
    expect(h.out.text()).toContain("safety: nothing has executed; sandbox and approval gates apply. Tool results reach the model with secret-named fields and scanSecretsAndPii secret findings masked; session saves also mask selected credential values of at least eight characters.");
    expect(h.out.text()).toContain("during: /activity --json | /status --json | /stop | /cancel");
    expect(h.ctx.pendingTurnInput).toContain("Create or switch to git branch 'feature/chat-polish'");
    expect(h.ctx.pendingTurnInput).toContain("Use governed shell commands only");
    expect(h.ctx.pendingTurnInput).not.toContain("--json");
  });

  it("preserves literal JSON flag text inside branch prompts", () => {
    const h = createHarness();

    h.run("/branch feature --json migration");

    expect(h.out.text()).toContain("workflow queued: /branch -> model turn");
    expect(h.out.text()).toContain("scope: feature --json migration");
    expect(h.ctx.pendingTurnInput).toContain("Create or switch to git branch 'feature --json migration'");
  });

  it("keeps non-JSON review, commit, security-review, and simplify commands as model-turn prompts", () => {
    const cases = [
      { line: "/review src/chat", expected: "Review src/chat." },
      { line: "/code-review src/chat", expected: "Review src/chat." },
      { line: "/security-review src/auth", expected: "Security-review src/auth." },
      { line: "/simplify src/chat", expected: "Simplify src/chat." },
      { line: "/commit ship it", expected: "Requested commit message: ship it" }
    ];

    for (const item of cases) {
      const h = createHarness();
      h.run(item.line);
      expect(h.out.text()).toContain(`workflow queued: ${item.line.split(/\s+/, 1)[0]} -> model turn`);
      expect(h.out.text()).toContain("prompt text is not printed");
      expect(h.out.text()).toContain("nothing has executed");
      expect(h.ctx.pendingTurnInput).toContain(item.expected);
    }
  });

  it("keeps internal protocol ids and prompt-builder names out of the human queued card (f0003, f0001)", () => {
    // The card a person reads used to say `receipt: omega-chat-prompt-workflow-queued/v0` and
    // `prompt: 369 chars from buildCommitPrompt`. Both are machine facts; they stay in the JSON receipt.
    for (const line of ["/review", "/code-review src/chat", "/security-review", "/simplify src/index.ts", "/commit add verbose flag", "/branch feature/x"]) {
      const h = createHarness();
      h.run(line);
      const text = h.out.text();
      expect(text, line).toContain("-> model turn");
      expect(text, line).not.toContain("omega-chat-prompt-workflow-queued/v0");
      expect(text, line).not.toMatch(/build[A-Z]\w*Prompt/);
      expect(text, line).not.toMatch(/^\s*receipt:/m);
      expect(text, line).toMatch(/prompt: \d+ chars \(prompt text is not printed\)/);
    }
    const json = createHarness();
    json.run("/commit add verbose flag --json");
    expect(previewLines(json.out.text())[0]?.promptWorkflowPreview.prompt.sourceBuilder).toBe("buildCommitPrompt");
    expect(previewLines(json.out.text())[0]?.promptWorkflowPreview.protocol).toBe("omega-chat-prompt-workflow-preview/v0");
  });

  it("threads workflow cockpit evidence through prompt workflow previews and queued receipts", () => {
    const preview = createHarness(false, promptWorkflowReceipt());

    preview.run("/review src/chat --json");

    expect(preview.ctx.pendingTurnInput).toBeUndefined();
    expect(previewLines(preview.out.text())[0]?.promptWorkflowPreview).toMatchObject({
      command: "/review",
      workflow: "review",
      workflowCockpit: {
        summary: "needs setup: next action Inspect /review src/chat --json and /commit --json before claiming prompt workflow readiness.",
        blocker: "needs setup: next action Inspect /review src/chat --json and /commit --json before claiming prompt workflow readiness.",
        last: { available: true }
      }
    });

    const queued = createHarness(false, promptWorkflowReceipt());
    queued.run("/commit ship prompt workflow evidence");

    expect(queued.ctx.pendingTurnInput).toContain("Prepare a governed git commit");
    expect(queued.out.text()).toContain("workflow queued: /commit -> model turn");
    expect(queued.out.text()).toContain("workflow: needs setup: next action Inspect /review src/chat --json and /commit --json before claiming prompt workflow readiness.");
    expect(queued.out.text()).toContain("inspect=/route last --json");
    expect(queued.out.text()).toContain("control=/route elastic|auto|direct|organism|society");
  });
});

function promptWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "prompt workflow integration work",
      signalCount: 3,
      signals: ["review", "commit", "prompt workflow"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-prompt-workflow",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /review src/chat --json and /commit --json before claiming prompt workflow readiness."]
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
