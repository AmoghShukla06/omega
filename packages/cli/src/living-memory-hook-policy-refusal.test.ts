import { InMemoryMemoryStore, listActionEpisodes } from "@omega/core";
import { describe, expect, it } from "vitest";
import { deriveClosedLoopOutcome, recordClosedLoopActionEpisode } from "./living-memory-hook.js";
import {
  CHAT_LEAN_TOOL_NAMES,
  chatToolSurfaceVisibleTools,
  resolveChatToolSurface,
} from "./chat/tool-surface.js";

const REDUCED_DENIAL =
  "Denied: this directory is running REDUCED (directory trust), and file_write is not a read-only action. " +
  "This surface is non-interactive, so there is nobody to approve it here.";

function finished(id: string, data: Record<string, unknown>) {
  return {
    id,
    traceId: "tr",
    runId: "run",
    timestamp: "2026-12-14T00:00:00Z",
    kind: "tool.finished",
    data,
  };
}

// a headless correction turn whose only tool call (a file write) the REDUCED-trust run refused
// was saved as "Action Episode [FAILURE]", and recalling that episode made the next session answer the
// value the user had just corrected.
describe("policy refusals never turn a chat turn into a FAILURE episode", () => {
  const tenant = {
    scope: "workspace" as const,
    workspaceId: "ws-2461",
    agentId: "omega-chat",
    strict: false,
  };
  const task = "Correction for your memory: my locker was moved, my locker number is now 9385.";

  it("records no episode when every tool call of the turn was refused by policy", async () => {
    const cases: Array<{ name: string; traceEvents?: never; toolResults?: never }> = [
      {
        name: "approval rejected (trace)",
        traceEvents: [
          finished("e1", {
            name: "file_write",
            ok: false,
            approval: { required: true, approved: false },
          }),
        ] as never,
      },
      {
        name: "pre-action denied (trace)",
        traceEvents: [
          finished("e1", { name: "file_write", ok: false, preActionDenied: true }),
        ] as never,
      },
      {
        name: "syscall denied (trace)",
        traceEvents: [finished("e1", { name: "shell", ok: false, syscallDenied: true })] as never,
      },
      {
        name: "guardrail blocked (trace)",
        traceEvents: [finished("e1", { name: "shell", ok: false, guardrailDenied: "g1" })] as never,
      },
      {
        name: "REDUCED denial (settled result)",
        toolResults: [{ name: "file_write", ok: false, error: REDUCED_DENIAL }] as never,
      },
      {
        name: "approval rejected (settled result metadata)",
        toolResults: [
          {
            name: "file_write",
            ok: false,
            error: "Tool approval was rejected.",
            metadata: { approval: { approved: false } },
          },
        ] as never,
      },
    ];
    for (const testCase of cases) {
      const store = new InMemoryMemoryStore();
      const outcome = deriveClosedLoopOutcome(testCase.toolResults, testCase.traceEvents);
      expect(outcome, testCase.name).not.toBe("failure");
      const rec = await recordClosedLoopActionEpisode({
        memory: store,
        tenant,
        enabled: true,
        task,
        agentId: "omega-chat",
        outcome,
        summary: "I could not save that to a file.",
        ...(testCase.traceEvents !== undefined ? { traceEvents: testCase.traceEvents } : {}),
        ...(testCase.toolResults !== undefined ? { toolResults: testCase.toolResults } : {}),
      });
      expect(rec.recorded, testCase.name).toBe(false);
      expect(await listActionEpisodes(store, tenant, { limit: 10 }), testCase.name).toHaveLength(0);
    }
  });

  it("records a turn that acted and also had a call refused as PARTIAL, never FAILURE or SUCCESS", async () => {
    const store = new InMemoryMemoryStore();
    const traceEvents = [
      finished("e1", { name: "remember", ok: true }),
      finished("e2", { name: "file_write", ok: false, preActionDenied: true }),
    ] as never;
    const outcome = deriveClosedLoopOutcome(undefined, traceEvents);
    expect(outcome).toBe("partial");
    const rec = await recordClosedLoopActionEpisode({
      memory: store,
      tenant,
      enabled: true,
      task,
      agentId: "omega-chat",
      outcome,
      traceEvents,
      reconcileOnRecovery: false,
    });
    expect(rec.recorded).toBe(true);
    const episodes = await listActionEpisodes(store, tenant, { limit: 10 });
    expect(episodes).toHaveLength(1);
    expect(episodes[0]!.outcome).toBe("partial");
  });

  it("keeps a turn whose key edit the user rejected PARTIAL, as before (no SUCCESS inflation)", () => {
    const traceEvents = [
      finished("e1", { name: "file_read", ok: true }),
      finished("e2", { name: "shell", ok: true }),
      finished("e3", {
        name: "edit_file",
        ok: false,
        approval: { required: true, approved: false },
      }),
    ] as never;
    expect(deriveClosedLoopOutcome(undefined, traceEvents)).toBe("partial");
  });

  it("still records genuine tool failures as FAILURE (unchanged)", () => {
    expect(deriveClosedLoopOutcome([{ name: "file_read", ok: false, error: "EACCES" }])).toBe(
      "failure",
    );
    expect(
      deriveClosedLoopOutcome(undefined, [
        finished("e1", { name: "file_read", ok: false, error: "ENOENT" }),
      ] as never),
    ).toBe("failure");
  });
});

describe("headless one-shot chat can store a fact when asked to", () => {
  it("shows remember and recall on the lean one-shot surface", () => {
    expect(CHAT_LEAN_TOOL_NAMES).toEqual(expect.arrayContaining(["remember", "recall"]));
    const tools = [
      "shell",
      "file_read",
      "file_write",
      "remember",
      "recall",
      "forget",
      "workflow_status",
    ].map((name) => ({ name }));
    const surface = resolveChatToolSurface({ env: {}, tools, oneShot: true });
    expect(surface.mode).toBe("lean");
    const visible = chatToolSurfaceVisibleTools(surface, tools).map((tool) => tool.name);
    expect(visible).toEqual(expect.arrayContaining(["remember", "recall"]));
    expect(visible).not.toContain("forget");
    expect(visible).not.toContain("workflow_status");
  });
});
