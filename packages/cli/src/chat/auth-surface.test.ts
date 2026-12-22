import { describe, expect, it } from "vitest";
import { createAuthSlashCommands } from "./auth-surface.js";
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

function authCommands(input: {
  readonly json?: boolean;
  readonly workflowReceipt?: ChatWorkflowTurnReceipt;
  readonly backend?: string;
} = {}) {
  const out = capture();
  const backend = input.backend ?? "anthropic";
  const commands = createAuthSlashCommands<void>({
    io: { stdout: out.stdout },
    json: input.json ?? false,
    workspaceRoot: "/workspace/project",
    getProviderId: () => backend,
    getModel: () => (backend === "echo" ? "echo" : "claude-test"),
    getBackend: () => backend,
    ...(input.workflowReceipt !== undefined ? { getLastWorkflowReceipt: () => input.workflowReceipt } : {})
  });
  return { commands, out };
}

function parseJsonOutput(out: { readonly text: () => string }): unknown {
  const line = out.text().split("\n").find((item) => item.trim().length > 0);
  expect(line).toBeDefined();
  return JSON.parse(line!);
}

describe("auth chat surface", () => {
  it("preserves interior literal --json in login args while stripping boundary receipt flags", () => {
    const surface = authCommands();
    surface.commands.login.run("/login --json anthropic --json --api-key --json", undefined);

    expect(parseJsonOutput(surface.out)).toEqual({
      auth: expect.objectContaining({
        protocol: "omega-chat-auth/v0",
        action: "login",
        requestedArgs: ["anthropic", "--json", "--api-key"],
        commands: expect.objectContaining({
          login: "omega login anthropic --json --api-key"
        }),
        boundary: expect.objectContaining({
          chatMutatesCredentials: false,
          readsSecrets: false,
          modelTurn: false
        })
      })
    });
  });

  it("preserves interior literal --json in logout args in human and global JSON modes", () => {
    const human = authCommands();
    human.commands.logout.run("/logout openai --json --force", undefined);
    // Human view keeps the requested args woven into the ONE copy-pasteable fix command.
    expect(human.out.text()).toContain("Log out");
    expect(human.out.text()).toContain("run `omega auth logout openai --json --force` in a terminal");
    expect(human.out.text()).toContain("Details: /logout --json");

    const json = authCommands({ json: true });
    json.commands.logout.run("/logout openai --json --force", undefined);
    expect(parseJsonOutput(json.out)).toEqual({
      auth: expect.objectContaining({
        action: "logout",
        requestedArgs: ["openai", "--json", "--force"],
        commands: expect.objectContaining({
          logout: "omega auth logout openai --json --force"
        })
      })
    });
  });

  it("threads latest workflow cockpit evidence through login and logout guidance", () => {
    const receipt = authWorkflowReceipt();
    const json = authCommands({ workflowReceipt: receipt });

    json.commands.login.run("/login anthropic --json", undefined);

    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /login --json before claiming provider auth readiness.",
      blocker: "needs setup: next action Inspect /login --json before claiming provider auth readiness.",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true }
    };
    expect(parseJsonOutput(json.out)).toEqual({
      auth: expect.objectContaining({
        action: "login",
        workflow: expect.objectContaining({
          ...expectedWorkflow,
          last: expect.objectContaining({ available: true })
        })
      })
    });

    // Human view stays plain-words: workflow evidence lives in --json only, never on the human card.
    const human = authCommands({ workflowReceipt: receipt });
    human.commands.logout.run("/logout", undefined);
    expect(human.out.text()).not.toContain("preflight blocker");
    expect(human.out.text()).toContain("run `omega auth logout` in a terminal");
  });

  it("login human view is a short plain card: current sign-in, one fix, details pointer", () => {
    const human = authCommands();
    human.commands.login.run("/login", undefined);
    const text = human.out.text();
    expect(text).toContain("Log in — connect an AI model");
    expect(text).toContain("Signed in now: anthropic · model claude-test");
    expect(text).toContain("run `omega login` in a terminal");
    expect(text).toContain("Details: /login --json");
    // no receipt/boundary jargon on the human card
    expect(text).not.toContain("boundary");
    expect(text).not.toContain("receipt");
    // short: at most 8 content lines
    expect(text.split("\n").filter((line) => line.trim().length > 0).length).toBeLessThanOrEqual(8);
  });
});

function authWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "auth readiness integration work",
      signalCount: 3,
      signals: ["auth", "provider", "workflow"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-auth",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /login --json before claiming provider auth readiness."]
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

/**
 * OMEGA-QA-034, the JSON half. The text surface was fixed first: on a backend that holds no account
 * it says "nothing to sign out of". The JSON beside it still carried `logout: "omega auth logout"`
 * and the Anthropic/OpenAI restart commands, so the two surfaces described the same session
 * differently and a script reading the receipt would have run a credential revoke for an account
 * that does not exist.
 */
describe("/logout on a backend that holds no account", () => {
  function logoutReceipt(backend: string): { readonly auth: Record<string, any> } {
    const surface = authCommands({ json: true, backend });
    surface.commands.logout.run("/logout", undefined);
    return parseJsonOutput(surface.out) as { readonly auth: Record<string, any> };
  }

  it("offers no sign-out and no credentialed restart, and says why", () => {
    const { auth } = logoutReceipt("echo");

    expect(auth.current.credentialPosture).toBe("credential-free");
    expect(auth.commands.logout).toBeNull();
    expect(auth.commands.restart).toEqual([]);
    expect(String(auth.credentialActionsUnavailable)).toContain("no sign-in to end");
    // The whole receipt, not just `next`, is free of the proposed credential revoke.
    expect(JSON.stringify(auth)).not.toContain("omega auth logout");
    expect(JSON.stringify(auth)).not.toContain("--backend anthropic");
  });

  it("still names how to ACQUIRE a credential, which is the real next step", () => {
    const { auth } = logoutReceipt("echo");
    expect(auth.commands.login).toBe("omega login");
    expect(auth.commands.apiKey).toContain("omega auth login --anthropic --api-key");
    expect(auth.commands.status).toBe("omega auth status");
    expect(auth.next).toEqual(["omega auth status", "start a new chat process"]);
  });

  it("leaves a credentialed backend's receipt exactly as it was", () => {
    const { auth } = logoutReceipt("anthropic");

    expect(auth.current.credentialPosture).toBe("credentialed");
    expect(auth.commands.logout).toBe("omega auth logout");
    expect(auth.commands.restart).toEqual([
      "omega chat --backend anthropic --workspace /workspace/project",
      "omega chat --backend openai --workspace /workspace/project"
    ]);
    expect(auth.credentialActionsUnavailable).toBeUndefined();
    expect(auth.next).toEqual(["omega auth logout", "omega auth status", "start a new chat process"]);
  });
});

/**
 * Q-f: `omega login claude` opens the Anthropic Console for an API key, and `--anthropic --reuse`
 * checks for Claude Code and names its route. Neither is an OAuth login or a login reuse, so the
 * catalogue lists them under names that say what they do. Anthropic has no direct OAuth sign-in in
 * this surface, so `--anthropic --oauth` is never offered.
 */
describe("the /login --json catalogue names the Anthropic commands for what they do", () => {
  function loginReceipt(): { readonly auth: Record<string, any> } {
    const surface = authCommands({ json: true });
    surface.commands.login.run("/login --json", undefined);
    return parseJsonOutput(surface.out) as { readonly auth: Record<string, any> };
  }

  it("oauth lists every direct Connect OAuth vendor, plus gateway, reuse, Console key sign-in, and Claude Code route check", () => {
    const { auth } = loginReceipt();
    expect(auth.commands.oauth).toContain("omega auth login --anthropic --oauth");
    expect(auth.commands.oauth).toEqual([
      "omega auth login --anthropic --oauth",
      "omega auth login --openai --oauth",
      "omega auth login --openai-chatgpt --oauth",
      "omega auth login --google --oauth",
      "omega auth login --vertex --adc",
      "omega auth login --github-copilot --oauth",
      "omega auth login --openrouter --oauth",
      "omega auth login --xai --oauth",
      "omega auth login --gitlab --oauth",
      "omega auth login --qwen --oauth",
      "omega auth login --moonshot --oauth",
      "omega auth login --huggingface --oauth",
      "omega auth login --opencode --oauth",
      "omega auth login --snowflake-cortex --oauth --account <account>",
      "omega auth login --digitalocean --oauth",
      "omega auth login --poe --oauth"
    ]);
    expect(auth.commands.gateway).toBe("omega login --api-key <key> --gateway-url <url>");
    expect(auth.commands.reuse).toEqual([
      "omega auth login --openai --reuse",
      "omega auth login --opencode --reuse",
      "omega auth login --anthropic --reuse"
    ]);
    expect(auth.commands.anthropicConsoleKey).toBe("omega login claude");
    expect(auth.commands.claudeCodeRouteCheck).toBe("omega auth login --anthropic --reuse");
    expect(auth.commands.apiKey).toEqual([
      "omega auth login --anthropic --api-key",
      "omega auth login --openai --api-key"
    ]);
  });
});
