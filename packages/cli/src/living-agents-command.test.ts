import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { livingAgentsCommand, type LivingAgentsCommandIo } from "./living-agents-command.js";

function harness(): { io: LivingAgentsCommandIo; lines: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "omega-la-"));
  const lines: string[] = [];
  return {
    io: { stdout: { write: (s: string) => { lines.push(s); return true; } }, stateDir: dir, now: () => "2026-06-22T00:00:00.000Z" },
    lines
  };
}

describe("living-agents-command — the moat's operator surface", () => {
  it("deploy → record → history reflects the execution-graded score (durable across invocations)", async () => {
    const { io, lines } = harness();
    expect(await livingAgentsCommand(["deploy", "--agent", "bot", "--tenant", "t", "--spec", "answer questions"], io)).toBe(0);
    expect(await livingAgentsCommand(["record", "--agent", "bot", "--tenant", "t", "--input", "q1", "--outcome", "success", "--score", "1"], io)).toBe(0);
    expect(await livingAgentsCommand(["record", "--agent", "bot", "--tenant", "t", "--input", "q2", "--outcome", "failure", "--score", "0"], io)).toBe(0);
    lines.length = 0;
    expect(await livingAgentsCommand(["history", "--agent", "bot", "--tenant", "t"], io)).toBe(0);
    const out = lines.join("");
    expect(out).toContain("v0");
    expect(out).toContain("graded=2");
    expect(out).toContain("rate=0.500");
  });

  it("record says how history grades the run, and history agrees", async () => {
    const { io, lines } = harness();
    await livingAgentsCommand(["deploy", "--agent", "triage", "--tenant", "t1", "--spec", "triage tickets"], io);
    lines.length = 0;
    await livingAgentsCommand(["record", "--agent", "triage", "--tenant", "t1", "--input", "hi", "--outcome", "success", "--score", "0.9"], io);
    expect(lines.join("")).toBe(
      "recorded success for triage@v0 (1 total); graded: not passed (score 0.9 < 1; --outcome does not change the grade)\n"
    );
    lines.length = 0;
    await livingAgentsCommand(["record", "--agent", "triage", "--tenant", "t1", "--input", "hi", "--outcome", "success", "--score", "1"], io);
    expect(lines.join("")).toBe("recorded success for triage@v0 (2 total); graded: passed (score 1)\n");
    lines.length = 0;
    await livingAgentsCommand(["record", "--agent", "triage", "--tenant", "t1", "--input", "hi", "--outcome", "failure"], io);
    expect(lines.join("")).toBe("recorded failure for triage@v0 (3 total); ungraded (no --score; history counts only scored runs)\n");
    lines.length = 0;
    await livingAgentsCommand(["history", "--agent", "triage", "--tenant", "t1"], io);
    expect(lines.join("")).toContain("v0  graded=2 passed=1 rate=0.500");
  });

  it("record keeps the prior versions rollback needs", async () => {
    const { io } = harness();
    await livingAgentsCommand(["deploy", "--agent", "bot", "--tenant", "t", "--spec", "v1 spec"], io);
    const file = join(io.stateDir!, "t__bot.json");
    const persisted = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...persisted, agent: { ...persisted.agent, activeVersion: "v1" }, priorVersions: [{ version: "v0", spec: "v0 spec" }] }));
    await livingAgentsCommand(["record", "--agent", "bot", "--tenant", "t", "--input", "x", "--outcome", "success", "--score", "1"], io);
    expect(JSON.parse(readFileSync(file, "utf8")).priorVersions).toEqual([{ version: "v0", spec: "v0 spec" }]);
    expect(await livingAgentsCommand(["rollback", "--agent", "bot", "--tenant", "t"], io)).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8")).agent.activeVersion).toBe("v0");
  });

  it("help says the improvement tick is SDK-only", async () => {
    const { io, lines } = harness();
    await livingAgentsCommand(["help"], io);
    expect(lines.join("")).toContain("runs from the SDK");
  });

  it("TENANT ISOLATION: the same agentId in two tenants is independent", async () => {
    const { io, lines } = harness();
    await livingAgentsCommand(["deploy", "--agent", "bot", "--tenant", "A", "--spec", "s"], io);
    await livingAgentsCommand(["deploy", "--agent", "bot", "--tenant", "B", "--spec", "s"], io);
    await livingAgentsCommand(["record", "--agent", "bot", "--tenant", "A", "--input", "x", "--outcome", "success", "--score", "1"], io);
    lines.length = 0;
    await livingAgentsCommand(["history", "--agent", "bot", "--tenant", "B", "--json"], io);
    expect(JSON.parse(lines.join("")).versions[0].score.graded).toBe(0); // B unaffected by A's run
  });

  it("record/history on an undeployed agent fails closed", async () => {
    const { io } = harness();
    await expect(livingAgentsCommand(["history", "--agent", "ghost", "--tenant", "t"], io)).rejects.toThrow(/no agent/);
    await expect(livingAgentsCommand(["record", "--agent", "ghost", "--tenant", "t", "--input", "x", "--outcome", "success"], io)).rejects.toThrow(/no agent/);
  });

  it("rejects an invalid outcome (fail-closed on bad input)", async () => {
    const { io } = harness();
    await livingAgentsCommand(["deploy", "--agent", "bot", "--tenant", "t", "--spec", "s"], io);
    await expect(
      livingAgentsCommand(["record", "--agent", "bot", "--tenant", "t", "--input", "x", "--outcome", "bogus"], io)
    ).rejects.toThrow(/outcome must be/);
  });

  it("list shows deployed agents and respects the tenant filter", async () => {
    const { io, lines } = harness();
    await livingAgentsCommand(["deploy", "--agent", "a1", "--tenant", "t", "--spec", "s"], io);
    await livingAgentsCommand(["deploy", "--agent", "a2", "--tenant", "other", "--spec", "s"], io);
    lines.length = 0;
    await livingAgentsCommand(["list", "--tenant", "t", "--json"], io);
    expect(JSON.parse(lines.join(""))).toEqual([{ tenant: "t", agentId: "a1" }]);
  });

  it("rejects a --score outside 0..1 and records nothing (F-044)", async () => {
    const { io, lines } = harness();
    await livingAgentsCommand(["deploy", "--agent", "bot", "--tenant", "t", "--spec", "s"], io);
    await expect(
      livingAgentsCommand(["record", "--agent", "bot", "--tenant", "t", "--input", "x", "--outcome", "success", "--score", "7"], io)
    ).rejects.toThrow(/--score must be a number from 0 to 1/);
    await expect(
      livingAgentsCommand(["record", "--agent", "bot", "--tenant", "t", "--input", "x", "--outcome", "success", "--score", "abc"], io)
    ).rejects.toThrow(/--score must be a number from 0 to 1/);
    lines.length = 0;
    await livingAgentsCommand(["history", "--agent", "bot", "--tenant", "t", "--json"], io);
    expect(JSON.parse(lines.join("")).versions[0].score.graded).toBe(0);
    // Boundaries stay valid.
    expect(await livingAgentsCommand(["record", "--agent", "bot", "--tenant", "t", "--input", "x", "--outcome", "success", "--score", "0"], io)).toBe(0);
    expect(await livingAgentsCommand(["record", "--agent", "bot", "--tenant", "t", "--input", "x", "--outcome", "success", "--score", "1"], io)).toBe(0);
  });

  it("help states the pass rule history applies (F-044)", async () => {
    const { io, lines } = harness();
    expect(await livingAgentsCommand(["help"], io)).toBe(0);
    const help = lines.join("");
    expect(help).toMatch(/only runs recorded with --score are graded/);
    expect(help).toMatch(/--score >= 1 counts as passed/);
    expect(help).toMatch(/--outcome is informational/);
  });

  it("rollback restores an applied AgentSpec modification via rollbackAgentSpecModification", async () => {
    const { writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { applyAgentSpecModification, proposeAgentSpecModification } = await import("@omega/core");
    const { io, lines } = harness();
    const original = {
      id: "bot",
      name: "Bot",
      instructions: "v1 instructions",
      model: { provider: "echo", model: "echo" },
      tools: ["search"]
    };
    const proposal = proposeAgentSpecModification(
      original as never,
      { toolFailures: { search: 4 } },
      { toolFailureThreshold: 3, fallbackTools: { search: "search_fallback" } } as never
    );
    const applied = applyAgentSpecModification(original as never, proposal, {
      baseline: { t1: { passed: true }, t2: { passed: false } },
      candidate: { t1: { passed: true }, t2: { passed: true } }
    } as never);
    const appliedFile = join(io.stateDir!, "applied.json");
    const outFile = join(io.stateDir!, "restored.json");
    writeFileSync(appliedFile, JSON.stringify(applied), "utf8");
    const code = await livingAgentsCommand(["rollback", "--applied", appliedFile, "--out", outFile, "--json"], io);
    expect(code).toBe(0);
    const restored = JSON.parse(lines.join(""));
    expect(restored.tools).toEqual(["search"]);
  });
});
