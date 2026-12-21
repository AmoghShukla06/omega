// Omega Agent Harness OS - the 8A.5 + graduation proof (defineTool / defineSkill / defineMemoryView).
//
// One file that exercises the three remaining SDK surfaces AND graduates a one-file agent into the
// daemon-managed world over the SAME kernels:
//
//   1. boot a durable, governed harness
//   2. defineMemoryView  - a read-only, deterministic projection over os.memory (hides unverified by default)
//   3. defineTool        - a GOVERNED tool: call() is REFUSED before admission; admit() runs REAL probes
//                          (materialized source, real subprocess) WITH vs WITHOUT the tool through the ONE
//                          promotion ledger; only a measured capability gain promotes
//   4. defineSkill       - a signed skill: HMAC-signed with the configured key and verified through the
//                          supply-chain gate
//   5. graduate          - map the one-file agent into a ManagedAgentSpecInput (admitted tool -> allowedTools,
//                          admitted skill -> allowedSkills), feed it to createManagedAgentSpec + an
//                          in-process managed registry: both worlds share the same governed kernels.
//
// Build first:  pnpm --filter @omega/core build
// Run:          node examples/harness-os-tool-skill-memory/index.mjs
// Exits non-zero on ANY fail-closed breach.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defineHarness, isHarnessSdkError } from "../../packages/core/dist/harness-os-sdk.js";
import { createManagedAgentSpec } from "../../packages/core/dist/harness-os-managed-agents.js";

const rootDir = mkdtempSync(path.join(tmpdir(), "omega-tool-skill-memory-"));

async function main() {
  // 1. Boot a durable, governed harness.
  const harness = await defineHarness({ name: "tsm-demo", rootDir, sandbox: "local" }).start();
  console.log(`[boot]   harness "${harness.name}" up; durable=${harness.durable}`);

  // 2. defineMemoryView - append two notes (one verified observe, one unverified claim) and project them.
  const scope = harness.os.contracts.createMemoryScopeRef({ id: "agent:reporter", scope: "agent", agentId: "reporter" });
  const producer = { id: "demo", source: "runtime" };
  harness.os.memory.append({ kind: "observe", scope, producer, content: { text: "reporter booted" } });
  harness.os.memory.append({ kind: "claim", scope, producer, content: { text: "unverified guess" } });
  const view = harness.defineMemoryView({ id: "reporter-view", scope });
  const visible = view.entries().map((e) => e.text);
  console.log(`[memory] view sees ${visible.length} entr(ies): ${JSON.stringify(visible)} (unverified claim hidden)`);

  // 3. defineTool - a GOVERNED tool. call() is refused before admission; admit() measures a real gain.
  const tool = harness.defineTool({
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
  let refusedBeforeAdmit = false;
  try {
    await tool.call({ n: 21 });
  } catch (error) {
    refusedBeforeAdmit = isHarnessSdkError(error, "tool_not_admitted");
  }
  const admission = await tool.admit();
  console.log(
    `[tool]   call before admit refused=${refusedBeforeAdmit}; admit -> admitted=${admission.admitted} ` +
      `decision=${admission.decision.decision} +${admission.delta?.dReachable ?? 0} reachable outcome(s)`
  );

  // 4. defineSkill - sign with the configured key and verify through the supply-chain gate.
  process.env.OMEGA_SKILL_SIGNING_KEY = "demo-signing-key";
  const skill = harness.defineSkill({
    manifest: { name: "reporter-skill", version: "1.0.0", description: "how the reporter works" },
    signature: { keyEnv: "OMEGA_SKILL_SIGNING_KEY" }
  });
  const skillResult = await skill.admit();
  console.log(`[skill]  verified=${skill.verified} admitted=${skillResult.admitted} (${skillResult.reason})`);

  // 5. Graduate the one-file agent into a managed spec over the SAME kernels.
  const agent = harness.defineAgentProcess({
    name: "Reporter",
    duty: "produce a verified report",
    scopes: ["fs:read", "fs:write"],
    budget: { maxCostUsd: 1.0, maxTokens: 1000 },
    main: async () => "ok"
  });
  const specInput = agent.graduate({
    accountId: "acct-demo",
    toolGrants: [tool],
    skillGrants: [skill],
    schedule: "0 9 * * 1"
  });
  // Graduation ends at the SPEC, which is the portable, framework-level artifact. Storing and running
  // that spec is a hosted concern: the durable managed-agent registry lives in the commercial
  // control plane, not in this repository, so this example deliberately stops here.
  const spec = createManagedAgentSpec(specInput);
  console.log(
    `[grad]   managed spec "${spec.id}" v${spec.version}: tools=${JSON.stringify(spec.allowedTools)} ` +
      `skills=${JSON.stringify(spec.allowedSkills)} scope=${spec.memoryScope.id} risky=${spec.approvalPolicy.riskyActions}`
  );
  console.log(`[ledger] promotion ledger recorded ${harness.os.promotion.ledger.size()} decision(s) (the tool admission lives here)`);

  await harness.stop();

  const ok =
    refusedBeforeAdmit &&
    admission.admitted &&
    admission.decision.decision === "promote" &&
    skillResult.admitted &&
    visible.length === 1 &&
    spec.allowedTools.includes("doubler") &&
    spec.allowedSkills.includes("reporter-skill");
  console.log(`\n${ok ? "OK" : "FAIL"}: governed tool + signed skill + read-only memory view, graduated to a managed spec.`);
  return ok ? 0 : 1;
}

main()
  .then((code) => {
    rmSync(rootDir, { recursive: true, force: true });
    process.exit(code);
  })
  .catch((error) => {
    rmSync(rootDir, { recursive: true, force: true });
    console.error("tool-skill-memory example failed:", error);
    process.exit(1);
  });
