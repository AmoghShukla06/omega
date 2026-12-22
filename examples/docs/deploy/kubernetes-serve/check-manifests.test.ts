// Static manifest checks for the single-replica `omega serve` Kubernetes deployment.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { MANIFEST_DIR, REPO, inspectManifests, main, read } from "./check-manifests.ts";

test("deployment enforces IfNotPresent, fsGroup 1000, /health probes, Secret ref, Service 8080, and no :latest", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const summary = await main();

  assert.equal(summary.namespace, "omega-serve");
  assert.equal(summary.pvcName, "omega-data");
  assert.equal(summary.storageRequest, "1Gi");
  assert.equal(summary.deploymentName, "omega");
  assert.equal(summary.replicas, "1");
  assert.equal(summary.strategyType, "Recreate");
  assert.equal(summary.terminationGracePeriodSeconds, "30");
  assert.equal(summary.runAsUser, "1000");
  assert.equal(summary.runAsGroup, "1000");
  assert.equal(summary.fsGroup, "1000");
  assert.equal(summary.image, "support-bot:1.0");
  assert.equal(summary.imagePullPolicy, "IfNotPresent");
  assert.equal(summary.containerPort, "8080");
  assert.equal(summary.tokenEnvName, "OMEGA_SERVE_TOKEN");
  assert.equal(summary.secretName, "omega-serve");
  assert.equal(summary.secretKey, "digest");
  assert.equal(summary.mountPath, "/data");
  assert.equal(summary.probePathCount, 2);
  assert.equal(summary.serviceName, "omega-serve");
  assert.equal(summary.servicePort, "8080");
  assert.equal(summary.serviceTargetPort, "8080");
  assert.equal(summary.supportBotModel, "echo");
  assert.equal(summary.supportBotEntry, "support");
  assert.deepEqual(
    log.mock.calls.map((call) => call.arguments[0]),
    summary.lines,
  );
});

test("all manifests omit :latest, set ReadWriteOnce PVC, and avoid inline token values", () => {
  const files = ["00-namespace.yaml", "10-pvc.yaml", "20-deployment.yaml", "30-service.yaml"];
  const all = files.map((file) => read(`${MANIFEST_DIR}/${file}`)).join("\n---\n");

  assert.doesNotMatch(all, /:latest\b/, "manifests must never reference :latest");
  assert.match(read(`${MANIFEST_DIR}/10-pvc.yaml`), /ReadWriteOnce/);

  const deployment = read(`${MANIFEST_DIR}/20-deployment.yaml`);
  assert.match(
    deployment,
    /readinessProbe:\s*\n\s+httpGet:\s*\n\s+path:\s*\/health\s*\n\s+port:\s*8080/,
  );
  assert.match(
    deployment,
    /livenessProbe:\s*\n\s+httpGet:\s*\n\s+path:\s*\/health\s*\n\s+port:\s*8080/,
  );
  assert.match(deployment, /claimName:\s*omega-data/);
  assert.doesNotMatch(deployment, /name:\s*OMEGA_SERVE_TOKEN\s*\n\s+value:/);

  const inspected = inspectManifests();
  assert.ok(!inspected.image.endsWith(":latest"));
});

test("kind prover and CI workflow are wired beside the manifests", () => {
  assert.ok(existsSync(join(REPO, MANIFEST_DIR, "prove-kind-serve.ts")));
  assert.ok(existsSync(join(REPO, MANIFEST_DIR, "prove-kind-serve.docker.test.ts")));
  assert.ok(existsSync(join(REPO, ".github/workflows/kind-serve.yml")));
});
