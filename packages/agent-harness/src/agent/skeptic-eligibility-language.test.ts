// The user-input request detector reads English only. A reply it cannot read keeps the model
// skeptic eligible, so a non-English conversation is verified as the default profile verifies it
// without the eligibility gate.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defineTool, type ModelProvider, type ModelRequest, type ModelResponse } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { fullProfile, type HarnessProfile } from "./profiles.js";

const dirs: string[] = [];
function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir, `${dir}.audit`);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const lookupBooking = {
  ...defineTool({
    name: "lookup_booking",
    description: "Read booking details",
    inputSchema: { type: "object", properties: { booking_id: { type: "string" } } },
    annotations: { readOnly: true, approval: { mode: "never" } },
    execute: async () => JSON.stringify({ booking_id: "B1", tier: "basic" })
  }),
  mutating: false
};

async function runSingleShot(agentTurns: readonly ModelResponse[], goal: string) {
  const calls: ModelRequest[] = [];
  let idx = 0;
  const provider: ModelProvider = {
    id: "openrouter:google/gemini-3.5-flash",
    supports: ["text"],
    async generate(request) {
      calls.push(request);
      if (request.agent.id.includes("skeptic")) return { content: "VERDICT: WRONG\nFLAW: the booking was not cancelled" };
      const next = agentTurns[Math.min(idx, agentTurns.length - 1)]!;
      idx += 1;
      return next;
    }
  };
  const base = fullProfile({ webSearch: false, maxTurns: 20 });
  const profile: HarnessProfile = { ...base, organs: { ...base.organs, foraging: false, toolForgeEngine: false } };
  const agent = createHarnessAgent({ profile, provider, instructions: "Support agent.", extraTools: [lookupBooking], sandboxKind: "local" });
  const result = await agent.runTask({
    taskId: "language",
    goal,
    workdir: scratch("skeptic-language-"),
    allowedTools: [lookupBooking.name]
  });
  return { result, skepticCalls: calls.filter((c) => c.agent.id.includes("skeptic")).length };
}

describe("default skeptic eligibility on non-English replies", () => {
  it("keeps the skeptic eligible on a Spanish confirmation request that the English one abstains on", async () => {
    const english = await runSingleShot(
      [
        { content: "", toolCalls: [{ id: "c1", name: "lookup_booking", arguments: { booking_id: "B1" } }] },
        { content: "I found booking B1. Would you like me to proceed with canceling it?" }
      ],
      "Cancel booking B1."
    );
    expect(english.skepticCalls).toBe(0);
    expect(english.result.verification).toMatchObject({ status: "abstained", capability: "verifiable_contract" });

    const spanish = await runSingleShot(
      [
        { content: "", toolCalls: [{ id: "c1", name: "lookup_booking", arguments: { booking_id: "B1" } }] },
        { content: "He encontrado la reserva B1. ¿Desea que proceda con la cancelación?" }
      ],
      "Cancele la reserva B1."
    );
    expect(spanish.skepticCalls).toBeGreaterThan(0);
    expect(spanish.result.verification).toMatchObject({ status: "refuted" });
  });

  it("keeps the skeptic eligible on a first-turn French clarifying question that the English one abstains on", async () => {
    const english = await runSingleShot(
      [{ content: "Could you confirm your booking number?" }],
      "I want to cancel my booking."
    );
    expect(english.skepticCalls).toBe(0);
    expect(english.result.verification).toMatchObject({ status: "abstained", capability: "verifiable_contract" });

    const french = await runSingleShot(
      [{ content: "Pouvez-vous confirmer votre numéro de réservation ?" }],
      "Je veux annuler ma réservation."
    );
    expect(french.skepticCalls).toBeGreaterThan(0);
    expect(french.result.verification).not.toMatchObject({ status: "abstained" });
  });
});
