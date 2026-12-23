// The container provider's hardened defaults, keyless and without a container runtime: the resolved
// policy and the run arguments are computed, not executed.
import assert from "node:assert/strict";
import { basename } from "node:path";
import { test } from "node:test";
import { main } from "./container-defaults.ts";

test("with nothing set, a container runs with no network, a read-only root and no capabilities", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { policy, argv } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "docker run ... --network none --memory 512m --memory-swap 512m --cpus 1 --pids-limit 256 --read-only --tmpfs /tmp:rw,size=64m --cap-drop ALL --security-opt no-new-privileges ... alpine:latest node build.js"
  ]);
  assert.ok(policy.runtime === "docker" || policy.runtime === "podman", "the CLI installed on this host is used");
  assert.equal(basename(policy.binaryPath), policy.runtime);
  assert.equal(policy.user, undefined, "user: null keeps the image's default user");
  assert.ok(argv.includes("--rm"), "the container is removed when the command ends");
  assert.ok(argv.includes("/srv/omega/ws-1:/workspace"), "only the workspace is mounted");
});

test("unset, the user is your uid:gid on Linux (not as root) and the image's user elsewhere", async () => {
  const { buildRunArgs, createContainerSandboxProvider } = await import("@omega/core/harness-os-sandbox-docker");
  const policy = createContainerSandboxProvider().isolationPolicy;
  const uid = process.geteuid?.();
  const expected = process.platform === "linux" && uid !== undefined && uid !== 0
    ? `${uid}:${process.getgid?.()}`
    : undefined;
  assert.equal(policy.user, expected);
  const argv = buildRunArgs(policy, {
    containerName: "c", workspaceId: "w", providerId: "p", ownershipNonce: "o", launchNonce: "l",
    workspaceHostRoot: "/srv/w", containerWorkdir: "/workspace", network: policy.network,
    envArgs: [], command: "true", commandArgs: []
  });
  assert.equal(argv.includes("--user"), expected !== undefined);
  assert.equal(createContainerSandboxProvider({ user: "1000:1000" }).isolationPolicy.user, "1000:1000");
});
