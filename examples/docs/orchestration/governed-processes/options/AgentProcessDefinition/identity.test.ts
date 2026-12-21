// The definition's name, duty, scopes and societyId land on the process row; an empty name or a
// main that is not a function is refused with invalid_member when the process is defined.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { defineHarness, type AgentProcessDefinition } from "@omega/core";
import { tempRoot } from "../../temp-root.ts";
import { main } from "./identity.ts";

test("identity fields are recorded on the process", async () => {
  const result = await main();
  rmSync(result.root, { recursive: true, force: true });
  assert.deepEqual(result.identity, { role: "invoice-reader", duty: "read supplier invoices and extract totals" });
  assert.deepEqual(result.permissions, ["invoices:read"]);
  assert.equal(result.societyId, "finance-crew");
  assert.equal(result.kind, "worker");
  assert.match(String(result.memoryScope), /^process:agent_process_/);
});

test("a nameless definition or one without a main function is refused", async () => {
  const root = tempRoot();
  const harness = await defineHarness({ name: "desk", sandboxOptions: { baseDir: join(root, "sandboxes") }, sandbox: "local" }).start();
  assert.throws(() => harness.defineAgentProcess({ name: "", main: async () => 1 }), { code: "invalid_member" });
  const noMain = { name: "idle" } as unknown as AgentProcessDefinition;
  assert.throws(() => harness.defineAgentProcess(noMain), { code: "invalid_member" });
  await harness.stop();
  rmSync(root, { recursive: true, force: true });
});
