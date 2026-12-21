// hierarchy sees the user's own scope and the broader team and org scopes that contain it; exact
// sees only the named scope ids; a sibling user's note is never visible. version only labels the
// view.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { createMemoryScopeRef, defineHarness } from "@omega/core";
import { main } from "./scopes.ts";

test("scope resolution per scopeInheritance and parentScopes", async () => {
  const result = await main();
  rmSync(result.root, { recursive: true, force: true });
  assert.deepEqual(result.hierarchy, ["org policy", "team runbook", "ana's note"]);
  assert.deepEqual(result.exact, ["ana's note"]);
  assert.deepEqual(result.exactPlusTeam, ["team runbook", "ana's note"]);
  assert.equal(result.header, "ana-context v2 (hierarchy)");
});

test("a view with an empty id or a scope without an id is refused", async () => {
  const harness = await defineHarness({ name: "desk", sandbox: "local" }).start();
  const scope = createMemoryScopeRef({ id: "user:ana", scope: "user", userId: "ana" });
  assert.throws(() => harness.defineMemoryView({ id: "", scope }), { code: "invalid_config" });
  assert.throws(() => harness.defineMemoryView({ id: "v", scope: { ...scope, id: "" } }), { code: "invalid_config" });
  await harness.stop();
});
