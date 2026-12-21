// The hosted-deploy docs must state the confirmed default hosted origin (see PLATFORM_FA_BASE_DEFAULT in
// packages/cli/src/deploy-platform.ts), and the deploy quickstart must say where an omega-deploy/1 control plane
// comes from. These pages are the source that the docs site sync copies, so the text has to live here or the next
// sync drops it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8");
const managed = read("docs/public-docs/deploy/managed-offering.md");
const quickstart = read("docs/public-docs/deploy/quickstart.md");

test("deploy docs: managed-offering names the default hosted origin without unconfirmed hedge", () => {
  assert.ok(managed.includes("For the hosted Future AGI platform, the origin defaults to `https://app.futureagi.com`; set `OMEGA_PLATFORM_FA_URL` to override it."));
  assert.ok(!managed.includes("not confirmed yet"));
  assert.ok(!managed.includes("has no built-in host"));
  assert.ok(managed.includes("web app (the address you sign in at), not its API origin"));
});

test("deploy docs: the quickstart says where an omega-deploy/1 control plane comes from", () => {
  const line = quickstart.split("\n").find((l) => l.startsWith("- A control plane that speaks `omega-deploy/1`"));
  assert.ok(line, "the control-plane prerequisite exists");
  assert.ok(line.includes("(self-hosting.md)"));
  assert.ok(line.includes("OMEGA_WORKSPACE_DEPLOYMENTS"));
  assert.ok(line.includes("(deployment-operations.md)"));
  assert.ok(line.includes("omega deploy --local-docker"));
  assert.ok(line.includes("(managed-offering.md)"));
});
