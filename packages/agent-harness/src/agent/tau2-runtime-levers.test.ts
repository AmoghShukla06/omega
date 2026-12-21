import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { defineTool, type ModelProvider, type ModelRequest, type ModelResponse } from "@omega/core";
import { createHarnessAgent, createHarnessRuntimeComposition, fullProfile, leanProfile } from "./index.js";

function scripted(turns: readonly (ModelResponse | ((req: ModelRequest) => ModelResponse))[]): ModelProvider {
  let i = 0;
  return {
    id: "scripted-harness",
    supports: ["text"] as const,
    async generate(request) {
      const next = turns[Math.min(i, turns.length - 1)]!;
      i += 1;
      return typeof next === "function" ? next(request) : next;
    }
  };
}

describe("harness opt-in runtime levers (dedupeIdenticalMutations, rawStringToolResults, strictAllowedTools, preWriteVerify)", () => {
  it("keeps default profileFingerprint byte-identical when all new flags are off", () => {
    const base = createHarnessRuntimeComposition({ profile: fullProfile() }).provenance.profileFingerprint;
    const explicitOff = createHarnessRuntimeComposition({
      profile: fullProfile({
        dedupeIdenticalMutations: false,
        rawStringToolResults: false,
        strictAllowedTools: false,
        preWriteVerify: false
      })
    }).provenance.profileFingerprint;
    expect(explicitOff).toBe(base);
  });

  it("enforces strictAllowedTools (blocks silent forge_tool injection) while keeping omega_subgoal and omega_plan_action", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-tau2-levers-"));
    try {
      const lookup = {
        ...defineTool({
          name: "lookup_order",
          description: "Look up an order",
          inputSchema: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
          annotations: { readOnly: true },
          async execute() {
            return '{"order_id":"O1","status":"pending"}';
          }
        }),
        mutating: false
      };
      const cancel = {
        ...defineTool({
          name: "cancel_order",
          description: "Cancel an order",
          inputSchema: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
          async execute() {
            return '{"canceled":true}';
          }
        }),
        mutating: true
      };

      const seenTools: string[][] = [];
      const seenToolContent: string[] = [];
      const provider = scripted([
        (req) => {
          seenTools.push((req.tools ?? []).map((t) => t.name));
          return { content: "", toolCalls: [{ id: "c1", name: "lookup_order", arguments: { order_id: "O1" } }] };
        },
        (req) => {
          for (const m of req.messages) {
            if (m.role === "tool" && typeof m.content === "string") seenToolContent.push(m.content);
          }
          return { content: "Order O1 is pending." };
        }
      ]);

      const agent = createHarnessAgent({
        profile: fullProfile({
          webSearch: false,
          verifyGate: "off",
          carryGoalStack: true,
          completionAudit: true,
          dedupeIdenticalMutations: true,
          rawStringToolResults: true,
          strictAllowedTools: true
        }),
        provider,
        extraTools: [lookup, cancel],
        sandboxKind: "local"
      });

      const res = await agent.runTask({
        taskId: "t1",
        sessionId: "s1",
        goal: "Check order O1",
        workdir: dir,
        allowedTools: ["lookup_order", "cancel_order"]
      });

      expect(res.status).toBe("completed");
      expect(seenTools[0]).not.toContain("forge_tool");
      expect(seenTools[0]).toContain("lookup_order");
      expect(seenTools[0]).toContain("cancel_order");
      expect(seenTools[0]).toContain("omega_subgoal");
      expect(seenTools[0]).toContain("omega_plan_action");
      expect(seenToolContent[0]).toBe('{"order_id":"O1","status":"pending"}');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("suppresses exact duplicate mutating calls when dedupeIdenticalMutations is enabled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-tau2-dedupe-"));
    try {
      let mutCalls = 0;
      const charge = {
        ...defineTool({
          name: "issue_refund",
          description: "Issue a refund",
          inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
          async execute() {
            mutCalls += 1;
            return '{"refunded":true}';
          }
        }),
        mutating: true
      };

      const provider = scripted([
        { content: "", toolCalls: [{ id: "m1", name: "issue_refund", arguments: { id: "R9" } }] },
        { content: "", toolCalls: [{ id: "m2", name: "issue_refund", arguments: { id: "R9" } }] },
        { content: "Refunded once." }
      ]);

      const agent = createHarnessAgent({
        profile: leanProfile({ webSearch: false, verifyGate: "off", dedupeIdenticalMutations: true }),
        provider,
        extraTools: [charge],
        sandboxKind: "local"
      });
      const res = await agent.runTask({ taskId: "t2", goal: "Refund R9", workdir: dir, allowedTools: ["issue_refund"] });
      expect(res.status).toBe("completed");
      expect(mutCalls).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
