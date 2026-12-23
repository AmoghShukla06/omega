// The container provider's policy: no network, capped memory, CPU and processes, a read-only root
// with a /tmp tmpfs, every capability dropped and no privilege escalation, unless an option says
// otherwise. exec-overrides.test.ts shows each value on the `docker run` line.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./container.ts";

test("the defaults are hardened, and options change the policy", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { defaults, custom, podman } = await main();
  assert.equal(podman.binaryPath, "podman");
  assert.equal(podman.runtime, "podman");
  assert.deepEqual(defaults, {
    binaryPath: "docker",
    runtime: "docker",
    image: "alpine:latest",
    network: "none",
    memory: "512m",
    cpus: "1",
    pidsLimit: 256,
    readOnlyRootfs: true,
    tmpfsSize: "64m",
    capDropAll: true,
    noNewPrivileges: true
  });
  assert.deepEqual(
    { image: custom.image, network: custom.network, memory: custom.memory, cpus: custom.cpus, pidsLimit: custom.pidsLimit, readOnlyRootfs: custom.readOnlyRootfs, user: custom.user },
    { image: "node:22-slim", network: "bridge", memory: "1g", cpus: "2", pidsLimit: 128, readOnlyRootfs: false, user: "1000:1000" }
  );
  assert.equal(custom.capDropAll, true, "an option left unset keeps its hardened default");
  assert.equal(log.mock.calls.length, 3);
});
