// Omega Agent Harness OS - SDK defineTool tests (Phase 8A.5, governed admission - anti-theater).
//
// Proves the two honest modes. DRAFT (no probes): callable in-process, never admitted, never
// graduatable (`toGrant()`/`admit()` refuse). GOVERNED (probes): `call()`/`toGrant()` refuse until
// `admit()` runs the probes WITH vs WITHOUT the tool through the ONE promotion ledger - a genuine
// empowerment gain promotes (receipt is honest strong/execution, verifier independent of the producer),
// a zero-gain tool is REFUSED and the refusal is ledger-recorded. A final case drives the DEFAULT
// sandbox path end to end: a real `source` materialized into a real workspace, measured by a REAL
// subprocess probe.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { defineHarness, HarnessSdkError, isHarnessSdkError } from "./harness-os-sdk.js";
import type { HarnessHandle, ToolProbeEnv } from "./harness-os-sdk.js";

const tmpDirs: string[] = [];
function scratchDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-sdk-tool-"));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

/** An in-memory probe environment: baseline exit code vs. with-tool exit code (ignores the script). */
function fixedEnv(withoutCode: number, withCode: number): ToolProbeEnv {
  return {
    executeWithout: async () => ({ exitCode: withoutCode, stdout: "", stderr: "", timedOut: false }),
    executeWith: async () => ({ exitCode: withCode, stdout: "", stderr: "", timedOut: false })
  };
}

const probe = { id: "outcome-1", script: "#!/usr/bin/env sh\nexit 0\n" };

async function startHarness(name: string): Promise<HarnessHandle> {
  return defineHarness({ name, rootDir: scratchDir(), sandbox: "local" }).start();
}

describe("defineTool - draft mode (no probes, never durable)", () => {
  it("is callable in-process but never admitted, and refuses grant/admit", async () => {
    const h = await startHarness("tool-draft");
    const tool = h.defineTool<{ x: number }, number>({
      name: "adder",
      description: "adds one",
      handler: async (input) => input.x + 1
    });
    expect(tool.admitted).toBe(false);
    expect(await tool.call({ x: 41 })).toBe(42); // draft is callable for dev
    expect(() => tool.toGrant()).toThrow(HarnessSdkError);
    try {
      tool.toGrant();
    } catch (error) {
      expect(isHarnessSdkError(error, "tool_not_admitted")).toBe(true);
    }
    await expect(tool.admit()).rejects.toMatchObject({ code: "tool_not_admitted" });
    await h.stop();
  });
});

describe("defineTool - governed mode (probes => admit through the one ledger)", () => {
  it("refuses call/grant before admit, then promotes on a genuine capability gain", async () => {
    const h = await startHarness("tool-gain");
    const tool = h.defineTool<{ nm: number }, number>({
      name: "converter",
      description: "converts nm",
      source: "module.exports = (i) => i.nm;",
      probes: [probe],
      probeEnv: fixedEnv(1, 0) // unreachable at baseline, reachable with the tool
    });

    // Fail-closed before admission.
    await expect(tool.call({ nm: 633 })).rejects.toMatchObject({ code: "tool_not_admitted" });
    expect(() => tool.toGrant()).toThrow(HarnessSdkError);

    const before = h.os.promotion.ledger.size();
    const res = await tool.admit();
    expect(res.admitted).toBe(true);
    expect(res.decision.decision).toBe("promote");
    expect(res.delta?.dReachable).toBe(1);
    // The receipt is honest fresh execution with an independent verifier (not the producer).
    expect(res.receipt.status).toBe("passed");
    expect(res.receipt.verifier.trustTier).toBe("strong");
    expect(res.receipt.verifier.independent).toBe(true);
    expect(res.receipt.verifier.id).toBe("omega-empowerment-probes");
    // The decision landed in the ONE promotion ledger.
    expect(h.os.promotion.ledger.size()).toBe(before + 1);

    // Now durable + graduatable.
    expect(tool.admitted).toBe(true);
    expect(tool.toGrant()).toBe("converter");
    await expect(tool.call({ nm: 633 })).rejects.toMatchObject({ code: "invalid_tool" });
    await h.stop();
  });

  it("refuses a zero-gain tool and records the refusal in the ledger (still not graduatable)", async () => {
    const h = await startHarness("tool-nogain");
    const tool = h.defineTool({
      name: "noop",
      description: "changes nothing",
      source: "module.exports = () => 0;",
      probes: [probe],
      probeEnv: fixedEnv(0, 0) // reachable both ways => no empowerment delta
    });
    const before = h.os.promotion.ledger.size();
    const res = await tool.admit();
    expect(res.admitted).toBe(false);
    expect(res.decision.decision).not.toBe("promote");
    expect(h.os.promotion.ledger.size()).toBe(before + 1); // the refusal is durable
    expect(tool.admitted).toBe(false);
    expect(() => tool.toGrant()).toThrow(HarnessSdkError);
    await h.stop();
  });
});

describe("defineTool - validation", () => {
  it("rejects a governed source paired with an unrelated handler", async () => {
    const h = await startHarness("tool-mismatch");
    try {
      expect(() => h.defineTool({
        name: "mismatch", description: "measures one body, calls another",
        source: "process.stdout.write('safe');",
        handler: async () => "unmeasured",
        probes: [probe], probeEnv: fixedEnv(1, 0)
      })).toThrowError(/handler/);
    } finally {
      await h.stop();
    }
  });

  it("rejects a tool with neither handler nor source, and a governed tool with no measurement", async () => {
    const h = await startHarness("tool-invalid");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(() => h.defineTool({ name: "x", description: "d" } as any)).toThrow(HarnessSdkError);
    try {
      // governed (probes) but no source and no probeEnv => cannot measure
      h.defineTool({ name: "y", description: "d", handler: async () => 1, probes: [probe] });
      throw new Error("should have thrown");
    } catch (error) {
      expect(isHarnessSdkError(error, "invalid_tool")).toBe(true);
    }
    await h.stop();
  });
});

describe("defineTool - default sandbox path (real subprocess, materialized source)", () => {
  it("materializes source to $OMEGA_TOOL and measures a real before/after, then promotes", async () => {
    const h = await startHarness("tool-sandbox");
    const tool = h.defineTool<{ n: number }, number>({
      name: "doubler",
      description: "doubles argv[2] via a real node body",
      source: "const n = Number(process.argv[2]); process.stdout.write(String(n * 2));",
      probes: [
        {
          id: "double-21",
          script:
            '#!/usr/bin/env node\n' +
            'const { execFileSync } = require("node:child_process");\n' +
            'try {\n' +
            '  const out = execFileSync("node", [process.env.OMEGA_TOOL, "21"], { encoding: "utf8" }).trim();\n' +
            '  process.exit(out === "42" ? 0 : 1);\n' +
            '} catch { process.exit(1); }\n'
        }
      ]
    });
    const res = await tool.admit();
    expect(res.admitted).toBe(true);
    expect(res.decision.decision).toBe("promote");
    expect(res.delta?.dReachable).toBe(1);
    expect(tool.toGrant()).toBe("doubler");
    await h.stop();
  }, 30_000);
});

describe("defineTool - an admission survives a restart on the same rootDir", () => {
  const def = (source: string) => ({
    name: "converter",
    description: "converts nm",
    source,
    probes: [probe],
    probeEnv: fixedEnv(1, 0)
  });

  it("a fresh harness sees the earlier promote for the same source, not for a changed one", async () => {
    const rootDir = scratchDir();
    const first = await defineHarness({ name: "tool-durable", rootDir, sandbox: "local" }).start();
    expect((await first.defineTool(def("module.exports = (i) => i.nm;")).admit()).admitted).toBe(true);
    await first.stop();

    const second = await defineHarness({ name: "tool-durable", rootDir, sandbox: "local" }).start();
    const same = second.defineTool(def("module.exports = (i) => i.nm;"));
    expect(same.admitted).toBe(true);
    expect(same.decision?.decision).toBe("promote");
    await expect(same.call({ nm: 7 })).rejects.toMatchObject({ code: "invalid_tool" });
    expect(same.toGrant()).toBe("converter");

    const changed = second.defineTool(def("module.exports = (i) => i.nm * 2;"));
    expect(changed.admitted).toBe(false);
    await expect(changed.call({ nm: 7 })).rejects.toMatchObject({ code: "tool_not_admitted" });
    await second.stop();
  });

  it("a redefinition measured under other probes, trials, threshold or environment is measured again", async () => {
    const rootDir = scratchDir();
    const source = "module.exports = (i) => i.nm;";
    const first = await defineHarness({ name: "tool-criteria", rootDir, sandbox: "local" }).start();
    expect((await first.defineTool(def(source)).admit()).admitted).toBe(true);
    await first.stop();

    const second = await defineHarness({ name: "tool-criteria", rootDir, sandbox: "local" }).start();
    expect(second.defineTool(def(source)).admitted).toBe(true);
    // Stating the defaults explicitly is the same measurement.
    expect(second.defineTool({ ...def(source), reliability: { trials: 1, threshold: 1 } }).admitted).toBe(true);
    const moreProbes = { ...def(source), probes: [probe, { id: "outcome-2", script: "exit 0" }] };
    expect(second.defineTool(moreProbes).admitted).toBe(false);
    expect(second.defineTool({ ...def(source), reliability: { trials: 5 } }).admitted).toBe(false);
    expect(second.defineTool({ ...def(source), reliability: { threshold: 0.5 } }).admitted).toBe(false);
    const otherEnv: ToolProbeEnv = {
      executeWithout: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
      executeWith: async () => ({ exitCode: 0, stdout: "always", stderr: "", timedOut: false })
    };
    expect(second.defineTool({ ...def(source), probeEnv: otherEnv }).admitted).toBe(false);
    await second.stop();
  });

  it("a rolled-back admission is not restored", async () => {
    const rootDir = scratchDir();
    const first = await defineHarness({ name: "tool-rollback", rootDir, sandbox: "local" }).start();
    const result = await first.defineTool(def("module.exports = (i) => i.nm;")).admit();
    first.os.promotion.rollback(result.decision.id, { reason: "regressed", actor: "ops" });
    await first.stop();
    const second = await defineHarness({ name: "tool-rollback", rootDir, sandbox: "local" }).start();
    expect(second.defineTool(def("module.exports = (i) => i.nm;")).admitted).toBe(false);
    await second.stop();
  });
});
