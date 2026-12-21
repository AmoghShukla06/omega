// The exit code decides the receipt, cwd is resolved inside the workspace, and arguments reach the
// command as they are, with no shell expansion.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { defineHarness } from "@omega/core";
import { main } from "./command.ts";

test("exit 0 promotes, a non-zero exit rejects, and no shell touches the arguments", async () => {
  const result = await main();
  rmSync(result.root, { recursive: true, force: true });
  assert.equal(result.passing, "passed -> promote");
  assert.equal(result.failing, "failed -> reject");
  assert.equal(result.literal, "passed -> promote");
});

test("an empty command is a TypeError", async () => {
  const harness = await defineHarness({ name: "desk", sandbox: "local" }).start();
  await assert.rejects(harness.runGovernedCommand({ command: "" }), TypeError);
  await harness.stop();
});
