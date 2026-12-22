// Opt-in kind integration proof for serving support-bot on Kubernetes:
//   OMEGA_DOCS_KIND=1 node --import tsx --import ./examples/docs/_shared/preload.ts --test examples/docs/deploy/kubernetes-serve/prove-kind-serve.docker.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { main as proveKindServe } from "./prove-kind-serve.ts";

const wanted = process.env.OMEGA_DOCS_KIND === "1";
const skip = !wanted ? "set OMEGA_DOCS_KIND=1 to run the live kind cluster proof" : undefined;

test("support-bot builds, loads into kind, serves /health, enforces bearer auth, and answers POST /studio/v1/runs", {
  skip,
}, async () => {
  for (const tool of ["docker", "kind", "kubectl"]) {
    const args =
      tool === "docker" ? ["info"] : tool === "kubectl" ? ["version", "--client"] : ["version"];
    const check = spawnSync(tool, args, {
      stdio: "ignore",
      timeout: 10_000,
    });
    assert.equal(check.status, 0, `OMEGA_DOCS_KIND=1 requires a working ${tool}`);
  }
  const summary = await proveKindServe();
  assert.ok(summary.total > 0 && summary.passed === summary.total);
});
