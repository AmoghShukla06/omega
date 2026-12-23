import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { chatCommand } from "../chat-command.js";
import { CHAT_STARTUP_RETRY_EXIT_CODE, runChatStartupRemediationShell } from "./startup-remediation-shell.js";
import { PROJECT_PROVIDER_UNCONFIRMED } from "../connect/project-provider-boundary.js";
import {
  buildChatStartupActionableFailure,
  buildChatStartupLiveTerminalUx,
  type ChatStartupFailureContext
} from "./startup-runtime.js";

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

async function* scriptedLines(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) {
    yield line;
  }
}

function startupContext(overrides: Partial<ChatStartupFailureContext> = {}): ChatStartupFailureContext {
  return {
    json: false,
    workspaceRoot: "/workspace",
    projectId: "project",
    config: {},
    configDiagnostics: [],
    cfgArgs: ["--backend", "anthropic"],
    rich: false,
    usingReadline: false,
    backend: "anthropic",
    model: "claude-sonnet-4-6",
    liveTerminalUx: buildChatStartupLiveTerminalUx({
      json: false,
      rich: false,
      usingReadline: false,
      backend: "anthropic",
      model: "claude-sonnet-4-6",
      status: "recovery",
      reason: "startup-auth-failure"
    }),
    ...overrides
  };
}

describe("startup remediation shell", () => {
  it("emits startup-safe command inventory while auth is blocked", async () => {
    const out = capture();

    const code = await runChatStartupRemediationShell({
      args: [],
      io: {
        stdout: out.stdout,
        stdin: scriptedLines(["/commands --json", "/exit"]),
        isTty: false
      },
      context: startupContext(),
      message: "anthropic provider/auth setup is incomplete",
      quitCommands: new Set(["/exit"])
    });

    expect(code).toBe(0);
    const line = out.text()
      .split("\n")
      .find((entry) => entry.startsWith("{\"startupCommands\":"));
    expect(line).toBeDefined();
    const parsed = JSON.parse(line!) as {
      startupCommands: {
        protocol: string;
        status: string;
        modelTurnsBlocked: boolean;
        normalCommandInventoryHidden: boolean;
        firstRunPath: {
          next: string;
          priority: {
            protocol: string;
            policy: string;
            sourceCommand: string;
            stages: Array<{ order: number; id: string; ownerCommand: string }>;
          };
          visibleSafeLocalCommands: string[];
          hiddenBackendCommands: string[];
          steps: Array<{
            order: number;
            id: string;
            command: string;
            localCommands: string[];
            hiddenCommands: string[];
          }>;
        };
        available: Array<{
          command: string;
          status: string;
          safety: { modelTurn: boolean; liveNetwork: boolean; writes: boolean };
        }>;
        blocked: Array<{
          command: string;
          status: string;
          replacement: string;
          component?: { id: string; releaseReceipt: string; delivery: string; nextAfterStartup: string[] };
          safety: { modelTurn: boolean; liveNetwork: boolean; writes: boolean };
        }>;
        next: string[];
        nextAfterStartup: string[];
        safety: { modelTurn: boolean; liveNetwork: boolean; writes: boolean };
      };
    };

    expect(parsed.startupCommands).toMatchObject({
      protocol: "omega-chat-startup-remediation-commands/v0",
      status: "startup-remediation",
      modelTurnsBlocked: true,
      normalCommandInventoryHidden: true
    });
    expect(parsed.startupCommands.firstRunPath).toMatchObject({
      next: "/instructions --json",
      priority: expect.objectContaining({
        protocol: "omega-chat-release-priority/v0",
        policy: "pm-ordered-release-slices",
        sourceCommand: "/instructions --json",
        stages: expect.arrayContaining([
          expect.objectContaining({ order: 1, id: "onboarding", ownerCommand: "/instructions --json" }),
          expect.objectContaining({ order: 5, id: "release-proof", ownerCommand: "/release checklist --json" })
        ])
      }),
      visibleSafeLocalCommands: expect.arrayContaining([
        "/instructions --json",
        "/onboarding --json",
        "/setup questions --json",
        "/components --json",
        "/channels --json",
        "/notifications --json",
        "/retry-start"
      ]),
      hiddenBackendCommands: ["omega setup", "omega login anthropic --api-key", "export ANTHROPIC_API_KEY=...", "omega chat --backend anthropic --model claude-sonnet-4-6"],
      steps: expect.arrayContaining([
        expect.objectContaining({
          order: 1,
          id: "model-auth",
          command: "/login --json",
          localCommands: expect.arrayContaining(["/login --json", "/instructions --json", "/onboarding --json", "/setup questions --json"]),
          hiddenCommands: expect.arrayContaining(["omega setup", "omega login anthropic --api-key"])
        }),
        expect.objectContaining({
          order: 7,
          id: "messaging-handoff",
          command: "/channels --json",
          localCommands: expect.arrayContaining(["/channels --json", "/notifications --json"]),
          hiddenCommands: []
        })
      ])
    });
    expect(parsed.startupCommands.firstRunPath.visibleSafeLocalCommands).not.toContain("/copy-context --json");
    expect(parsed.startupCommands.firstRunPath.visibleSafeLocalCommands).not.toContain("/handoff --json");
    expect(parsed.startupCommands.firstRunPath.visibleSafeLocalCommands).not.toContain("/connect messaging --json");
    const handoffStep = parsed.startupCommands.firstRunPath.steps.find((step) => step.id === "messaging-handoff");
    expect(handoffStep).toBeDefined();
    expect(handoffStep!.localCommands).not.toContain("/copy-context --json");
    expect(handoffStep!.localCommands).not.toContain("/handoff --json");
    expect(parsed.startupCommands.next).toEqual(expect.arrayContaining([
      "/instructions --json",
      "/channels --json",
      "/notifications --json"
    ]));
    expect(parsed.startupCommands.next).not.toContain("/copy-context --json");
    expect(parsed.startupCommands.next).not.toContain("/handoff --json");
    expect(parsed.startupCommands.nextAfterStartup).toEqual(expect.arrayContaining([
      "/copy-context --json",
      "/handoff --json"
    ]));
    expect(parsed.startupCommands.next).not.toContain("/connect messaging --json");
    expect(parsed.startupCommands.available).toEqual(expect.arrayContaining([
      expect.objectContaining({ command: "/instructions", status: "available-receipt" }),
      expect.objectContaining({ command: "/status", status: "available-receipt" }),
      expect.objectContaining({ command: "/setup", status: "available-receipt" }),
      expect.objectContaining({ command: "/components", status: "available-receipt" }),
      expect.objectContaining({ command: "/exit", status: "available-receipt" })
    ]));
    expect(parsed.startupCommands.blocked).toEqual(expect.arrayContaining([
      expect.objectContaining({
        command: "/copy-context",
        status: "blocked-by-startup-remediation",
        replacement: "/channels --json",
        component: expect.objectContaining({
          id: "session-handoff"
        })
      }),
      expect.objectContaining({
        command: "/handoff",
        status: "blocked-by-startup-remediation",
        replacement: "/channels --json",
        component: expect.objectContaining({
          id: "session-handoff"
        })
      }),
      expect.objectContaining({
        command: "/memory",
        status: "blocked-by-startup-remediation",
        replacement: "/components --json",
        component: expect.objectContaining({
          id: "memory-learning",
          releaseReceipt: "/components --json"
        })
      }),
      expect.objectContaining({
        command: "/tools",
        replacement: "/components --json",
        component: expect.objectContaining({
          id: "tools-mcp-apps"
        })
      }),
      expect.objectContaining({
        command: "/realtime",
        replacement: "/activity --json",
        component: expect.objectContaining({
          id: "realtime-notifications",
          delivery: "receipt-only-until-explicit-live"
        })
      })
    ]));
    expect(parsed.startupCommands.safety).toMatchObject({
      modelTurn: false,
      liveNetwork: false,
      writes: false
    });
    for (const record of [...parsed.startupCommands.available, ...parsed.startupCommands.blocked]) {
      expect(record.safety).toMatchObject({
        modelTurn: false,
        liveNetwork: false,
        writes: false
      });
    }
    expect(out.text()).not.toContain("\"omega-chat-commands/v0\"");
  });

  it("executes /instructions receipts while auth is blocked", async () => {
    const out = capture();
    // The setup note in this hand-built config has no provenance record, so it applies only in a folder the operator
    // trusted: the fixture records a trusted decision for its own workspace under a throwaway Omega home.
    const workspaceRoot = mkdtempSync(join(tmpdir(), "omega-remediation-ws-"));
    const omegaHome = mkdtempSync(join(tmpdir(), "omega-remediation-home-"));
    const env = { ...process.env, OMEGA_HOME: omegaHome };
    recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "fixture-trusted", env });

    const code = await (async () => {
      try {
        return await runChatStartupRemediationShell({
          args: [],
          io: {
            stdout: out.stdout,
            stdin: scriptedLines(["/instructions --json", "/exit"]),
            isTty: false,
            env
          },
          context: startupContext({
            workspaceRoot,
            config: {
              setup: {
                projectInstructions: "Startup remediation must expose project instructions before onboarding."
              }
            }
          }),
          message: "anthropic provider/auth setup is incomplete",
          quitCommands: new Set(["/exit"])
        });
      } finally {
        rmSync(workspaceRoot, { recursive: true, force: true });
        rmSync(omegaHome, { recursive: true, force: true });
      }
    })();

    expect(code).toBe(0);
    const line = out.text()
      .split("\n")
      .find((entry) => entry.startsWith("{\"projectInstructions\":"));
    expect(line).toBeDefined();
    const parsed = JSON.parse(line!) as {
      projectInstructions: {
        protocol: string;
        status: string;
        appliedChars: number;
        sources: Array<{ title: string; included: boolean; preview: string }>;
        next: string[];
      };
    };

    expect(parsed.projectInstructions).toMatchObject({
      protocol: "omega-chat-project-instructions/v0",
      status: "active"
    });
    expect(parsed.projectInstructions.appliedChars).toBeGreaterThan(0);
    expect(parsed.projectInstructions.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({
        title: "setup.projectInstructions",
        included: true,
        preview: expect.stringContaining("Startup remediation must expose project instructions")
      })
    ]));
    expect(parsed.projectInstructions.next).toEqual(expect.arrayContaining(["/instructions --json", "/setup wizard"]));
    expect(out.text()).not.toContain("Unknown slash command");
    expect(out.text()).not.toContain("Echo:");
  });

  it("returns component-level blocked receipts for release chat organs while auth is blocked", async () => {
    const out = capture();

    const code = await runChatStartupRemediationShell({
      args: [],
      io: {
        stdout: out.stdout,
        stdin: scriptedLines([
          "/memory --json",
          "/tools --json",
          "/capabilities --json",
          "/mcp list --json",
          "/permissions --json",
          "/tasks --json",
          "/realtime --json",
          "/copy-context --json",
          "/handoff --json",
          "/exit"
        ]),
        isTty: false
      },
      context: startupContext(),
      message: "anthropic provider/auth setup is incomplete",
      quitCommands: new Set(["/exit"])
    });

    expect(code).toBe(0);
    const receipts = out.text()
      .split("\n")
      .filter((line) => line.startsWith("{\"startupBlockedCommand\":"))
      .map((line) => JSON.parse(line) as {
        startupBlockedCommand: {
          command: string;
          replacement: string;
          component?: {
            id: string;
            releaseReceipt: string;
            delivery: string;
            nextAfterStartup: string[];
          };
          safeNow: string[];
          safety: { liveNetwork: boolean; modelTurn: boolean; writes: boolean };
        };
      })
      .map((record) => record.startupBlockedCommand);

    expect(receipts).toHaveLength(9);
    expect(receipts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        command: "/copy-context",
        replacement: "/channels --json",
        component: expect.objectContaining({
          id: "session-handoff",
          nextAfterStartup: expect.arrayContaining(["/copy-context --json", "/handoff --json"])
        }),
        safeNow: expect.arrayContaining(["/channels --json", "/notifications --json"])
      }),
      expect.objectContaining({
        command: "/handoff",
        replacement: "/channels --json",
        component: expect.objectContaining({
          id: "session-handoff",
          nextAfterStartup: expect.arrayContaining(["/handoff next --json", "/copy-context --json", "/handoff --json"])
        }),
        safeNow: expect.arrayContaining(["/channels --json", "/notifications --json"])
      }),
      expect.objectContaining({
        command: "/memory",
        replacement: "/components --json",
        component: expect.objectContaining({
          id: "memory-learning",
          releaseReceipt: "/components --json",
          nextAfterStartup: expect.arrayContaining(["/memory --json", "/memory conflicts --json"])
        })
      }),
      expect.objectContaining({
        command: "/tools",
        replacement: "/components --json",
        component: expect.objectContaining({
          id: "tools-mcp-apps",
          nextAfterStartup: expect.arrayContaining(["/capabilities --json", "/tools --json"])
        })
      }),
      expect.objectContaining({
        command: "/capabilities",
        replacement: "/components --json",
        component: expect.objectContaining({
          id: "tools-mcp-apps",
          nextAfterStartup: expect.arrayContaining(["/mcp list --json"])
        })
      }),
      expect.objectContaining({
        command: "/mcp",
        replacement: "/components --json",
        component: expect.objectContaining({
          id: "tools-mcp-apps",
          nextAfterStartup: expect.arrayContaining(["/mcp list --json", "/resources --json", "/prompts --json"])
        })
      }),
      expect.objectContaining({
        command: "/permissions",
        replacement: "/components --json",
        component: expect.objectContaining({
          id: "safety-health",
          nextAfterStartup: expect.arrayContaining(["/permissions queue --json", "/permissions grants --json"])
        })
      }),
      expect.objectContaining({
        command: "/tasks",
        replacement: "/actions --json",
        component: expect.objectContaining({
          id: "society-team",
          nextAfterStartup: expect.arrayContaining(["/tasks --json", "/task <id> --json"])
        })
      }),
      expect.objectContaining({
        command: "/realtime",
        replacement: "/activity --json",
        component: expect.objectContaining({
          id: "realtime-notifications",
          delivery: "receipt-only-until-explicit-live",
          nextAfterStartup: expect.arrayContaining(["/realtime list --json", "/realtime notifications --once --json"])
        })
      })
    ]));
    const copyReceipt = receipts.find((receipt) => receipt.command === "/copy-context");
    const handoffReceipt = receipts.find((receipt) => receipt.command === "/handoff");
    expect(copyReceipt?.safeNow).not.toContain("/copy-context --json");
    expect(copyReceipt?.safeNow).not.toContain("/handoff --json");
    expect(handoffReceipt?.safeNow).not.toContain("/copy-context --json");
    expect(handoffReceipt?.safeNow).not.toContain("/handoff --json");
    for (const receipt of receipts) {
      expect(receipt.safeNow).toEqual(expect.arrayContaining(["/components --json", "/status --json", "/instructions --json", "/onboarding --json", "/retry-start"]));
      expect(receipt.safety).toEqual({
        modelTurn: false,
        runsShell: false,
        writes: false,
        readsSecrets: false,
        liveNetwork: false
      });
    }
    expect(out.text()).not.toContain("Unknown slash command");
    expect(out.text()).not.toContain("Echo:");
  });

  it("keeps quickstart handoff receipts limited to commands available during startup", async () => {
    const out = capture();

    const code = await runChatStartupRemediationShell({
      args: [],
      io: {
        stdout: out.stdout,
        stdin: scriptedLines(["/quickstart --json", "/exit"]),
        isTty: false
      },
      context: startupContext(),
      message: "anthropic provider/auth setup is incomplete",
      quitCommands: new Set(["/exit"])
    });

    expect(code).toBe(0);
    const line = out.text()
      .split("\n")
      .find((entry) => entry.startsWith("{\"startupQuickstart\":"));
    expect(line).toBeDefined();
    const parsed = JSON.parse(line!) as {
      startupQuickstart: {
        start: string[];
        firstRunPath: {
          next: string;
          priority: { sourceCommand: string };
          visibleSafeLocalCommands: string[];
        };
        handoff: string[];
        nextAfterStartup: string[];
      };
    };

    expect(parsed.startupQuickstart.start).toEqual([
      "/now --json",
      "/instructions --json",
      "/onboarding --json",
      "/login --json",
      "/setup wizard",
      "/retry-start"
    ]);
    expect(parsed.startupQuickstart.firstRunPath).toMatchObject({
      next: "/instructions --json",
      priority: { sourceCommand: "/instructions --json" },
      visibleSafeLocalCommands: expect.arrayContaining(["/instructions --json", "/onboarding --json"])
    });
    expect(parsed.startupQuickstart.handoff).toEqual([
      "/channels --json",
      "/notifications --json"
    ]);
    expect(parsed.startupQuickstart.handoff).not.toContain("/copy-context --json");
    expect(parsed.startupQuickstart.handoff).not.toContain("/handoff --json");
    expect(parsed.startupQuickstart.nextAfterStartup).toEqual(expect.arrayContaining([
      "/copy-context --json",
      "/handoff --json"
    ]));
  });

  it("answers a blocked command in plain words: what's wrong, the one fix, dim detail — no receipt maze", async () => {
    const out = capture();

    const code = await runChatStartupRemediationShell({
      args: [],
      io: {
        stdout: out.stdout,
        stdin: scriptedLines(["/permissions", "/exit"]),
        isTty: false
      },
      context: startupContext(),
      message: "anthropic provider/auth setup is incomplete",
      quitCommands: new Set(["/exit"])
    });

    expect(code).toBe(0);
    const text = out.text();
    // The startup banner itself: what happened + the one fix, in 4 lines.
    expect(text).toContain("Omega can't chat yet");
    expect(text).toContain("Fix: run `omega setup` in another terminal");
    // The blocked command answers with "finish setup first", not a circular meta-receipt.
    expect(text).toContain("/permissions isn't available yet — Omega is still waiting for setup.");
    expect(text).toContain("then /retry-start and try /permissions again");
    expect(text).toContain("Startup detail: startup-auth-failure");
    // The old bureaucratic explanation and replacement-command indirection stay out of human output.
    expect(text).not.toContain("explain why permission posture is blocked");
    expect(text).not.toContain("blocked-by-startup-remediation");
    expect(text).not.toContain("/components --json"); // the circular replacement is --json only
  });
});

describe("startup remediation shell: the cause and the exit code", () => {
  const actionable = {
    summary: "openai could not start — No openai credential is configured here.",
    fixes: [{ label: "set", text: "OPENAI_API_KEY=… in this shell" }]
  };

  it("leads with the resolver's own cause, and exits 1 when input ends before chat could start", async () => {
    const out = capture();
    const code = await runChatStartupRemediationShell({
      args: [],
      io: { stdout: out.stdout, stdin: scriptedLines([]), isTty: false },
      context: startupContext({ backend: "openai" }),
      message: "openai could not start",
      actionable,
      quitCommands: new Set(["/exit"])
    });
    expect(code).toBe(1);
    expect(out.text()).toContain("⚠ Omega can't chat yet: openai could not start — No openai credential is configured here.");
    expect(out.text()).not.toContain("no working openai sign-in");
  });

  it("a project provider that waits for an answer: names the command that asks, not /trust or omega setup", async () => {
    const out = capture();
    await runChatStartupRemediationShell({
      args: [],
      io: { stdout: out.stdout, stdin: scriptedLines([]), isTty: false },
      context: startupContext({ backend: "team" }),
      message: "team could not start",
      actionable: buildChatStartupActionableFailure({
        backend: "team",
        detail: `provider team is not in use: defined in this project's .omega/models.json: ${PROJECT_PROVIDER_UNCONFIRMED}`
      } as Parameters<typeof buildChatStartupActionableFailure>[0]),
      quitCommands: new Set(["/exit"])
    });
    expect(out.text()).toContain("check it and confirm with omega permissions trust-directory trusted");
    expect(out.text()).toContain("Fix: run `omega permissions trust-directory trusted` in this folder in another terminal, then type /retry-start here.");
    expect(out.text()).not.toMatch(/\/trust\b|omega setup/u);
  });

  it("keeps a stream open across repeated retries and closes it on quit", async () => {
    const out = capture();
    let closed = false;
    async function* lines(): AsyncIterable<string> {
      try {
        yield "/retry-start";
        yield "/retry-start";
        yield "/exit";
      } finally {
        closed = true;
      }
    }
    let stdin = lines();
    const run = () => runChatStartupRemediationShell({
      args: [],
      io: { stdout: out.stdout, stdin, isTty: false },
      context: startupContext(),
      message: "anthropic provider/auth setup is incomplete",
      quitCommands: new Set(["/exit"]),
      onRetryInput: (remaining) => { stdin = remaining; }
    });

    expect(await run()).toBe(CHAT_STARTUP_RETRY_EXIT_CODE);
    expect(closed).toBe(false);
    expect(await run()).toBe(CHAT_STARTUP_RETRY_EXIT_CODE);
    expect(closed).toBe(false);
    expect(await run()).toBe(0);
    expect(closed).toBe(true);
  });

  it("an explicit quit still exits 0", async () => {
    const out = capture();
    const code = await runChatStartupRemediationShell({
      args: [],
      io: { stdout: out.stdout, stdin: scriptedLines(["/exit"]), isTty: false },
      context: startupContext(),
      message: "anthropic provider/auth setup is incomplete",
      actionable,
      quitCommands: new Set(["/exit"])
    });
    expect(code).toBe(0);
  });

  it.each(["/cost", "/approve", "/history", "/compact --keep-recent 2"])(
    "%s explains it needs a live session instead of calling itself unknown",
    async (line) => {
      const out = capture();
      await runChatStartupRemediationShell({
        args: [],
        io: { stdout: out.stdout, stdin: scriptedLines([line, "/exit"]), isTty: false },
        context: startupContext(),
        message: "anthropic provider/auth setup is incomplete",
        actionable: { code: "startup-auth-failure", message: "x", fix: "run omega setup" } as never,
        quitCommands: new Set(["/exit"])
      });
      expect(out.text()).toContain(`${line.split(" ")[0]} isn't available yet`);
      expect(out.text()).not.toContain("Unknown slash command");
      expect(out.text()).not.toContain("does not accept arguments");
    }
  );

  it("answers /model and /models in startup remediation mode without a model turn", async () => {
    const out = capture();
    await runChatStartupRemediationShell({
      args: [],
      io: { stdout: out.stdout, stdin: scriptedLines(["/model", "/models", "/model openai:gpt-5.4", "/exit"]), isTty: false },
      context: startupContext({ model: "huggingface:qwen", backend: "huggingface" }),
      message: "huggingface provider/auth setup is incomplete",
      actionable: { code: "startup-auth-failure", message: "x", fix: "run omega setup" } as never,
      quitCommands: new Set(["/exit"])
    });
    const text = out.text();
    expect(text).toContain("Current model: huggingface:qwen (backend: huggingface)");
    expect(text).toContain('Cannot switch directly to "openai:gpt-5.4" while startup is blocked');
    expect(text).not.toContain("Unknown slash command: /model");
    expect(text).not.toContain("Did you mean: /model");
  });

  it("returns structured JSON for /model when --json is set in startup remediation mode", async () => {
    const out = capture();
    await runChatStartupRemediationShell({
      args: ["--json"],
      io: { stdout: out.stdout, stdin: scriptedLines(["/model", "/exit"]), isTty: false },
      context: startupContext({ json: true, model: "anthropic:claude-opus-5-5", backend: "anthropic" }),
      message: "anthropic provider/auth setup is incomplete",
      actionable: { code: "startup-auth-failure", message: "x", fix: "run omega setup" } as never,
      quitCommands: new Set(["/exit"])
    });
    const modelLine = out.text().split("\n").find((line) => line.includes('"mode":"startup-remediation"'));
    expect(modelLine).toBeDefined();
    const parsed = JSON.parse(modelLine ?? "{}") as Record<string, unknown>;
    expect(parsed).toMatchObject({
      ok: true,
      mode: "startup-remediation",
      model: "anthropic:claude-opus-5-5",
      backend: "anthropic",
      modelTurn: false
    });
  });

  it("never suggests commands absent from the active startup remediation registry", async () => {
    const out = capture();
    await runChatStartupRemediationShell({
      args: [],
      io: { stdout: out.stdout, stdin: scriptedLines(["/nonexistent-remediation-cmd", "/them", "/exit"]), isTty: false },
      context: startupContext(),
      message: "anthropic provider/auth setup is incomplete",
      actionable: { code: "startup-auth-failure", message: "x", fix: "run omega setup" } as never,
      quitCommands: new Set(["/exit"])
    });
    const text = out.text();
    expect(text).toContain("Unknown command /nonexistent-remediation-cmd");
    expect(text).not.toContain("Did you mean: /nonexistent-remediation-cmd");
    expect(text).not.toContain("/theme");
  });

  it("answers piped /model in line mode (omega chat --backend huggingface --no-tui) without HF_TOKEN", async () => {
    const omegaHome = mkdtempSync(join(tmpdir(), "omega-hf-notoken-"));
    try {
      const out = capture();
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: omegaHome,
        OMEGA_HOME: omegaHome
      };
      await chatCommand(["--backend", "huggingface", "--no-tui"], {
        stdout: out.stdout,
        stdin: scriptedLines(["/model"]),
        isTty: false,
        env
      });
      const text = out.text();
      expect(text).toContain("Current model:");
      expect(text).toContain("backend: huggingface");
      expect(text).not.toContain("Unknown slash command: /model");
      expect(text).not.toContain("Did you mean: /model");
    } finally {
      rmSync(omegaHome, { recursive: true, force: true });
    }
  });
});
