// StartBrowserSessionInput against a stand-in Docker CLI: the defaults, each override on the
// `docker run -d` line, both ports published on loopback only, the network the start created for
// that launch, and a launch that fails as a CLI with no daemon does, reported as service_start_failed
// once that network is removed (a removal it cannot prove is reported as unsafe_destroy instead).
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createContainerSandboxProvider } from "@omega/core";
import { main } from "./browser-no-key.ts";
import { SESSIONS } from "./browser.ts";

test("defaults and overrides land on the browser container's run line", async (t) => {
  t.mock.method(console, "log", () => {});
  const { outcomes, flags } = await main();
  assert.deepEqual(Object.keys(outcomes), Object.keys(SESSIONS));
  assert.deepEqual(outcomes, { defaults: "service_start_failed", overrides: "service_start_failed" });
  const [defaults, overrides] = flags as [string, string];
  assert.equal(
    defaults,
    "run -d --network omega-bt-net-<nonce> --shm-size 1g --memory 2g --memory-swap 2g --pids-limit 1024 --security-opt no-new-privileges --cap-drop ALL --cap-add SETUID --cap-add SETGID --tmpfs /run/omega-cdp:rw,noexec,nosuid,nodev,size=64k,mode=0700,uid=0,gid=0 -p 127.0.0.1::6080 -p 127.0.0.1::9222 omega-browser-takeover:dev"
  );
  assert.equal(
    overrides,
    "run -d --network omega-bt-net-<nonce> --shm-size 512m --memory 1g --memory-swap 1g --pids-limit 512 --security-opt no-new-privileges --cap-drop ALL --cap-add SETUID --cap-add SETGID --tmpfs /run/omega-cdp:rw,noexec,nosuid,nodev,size=64k,mode=0700,uid=0,gid=0 -p 127.0.0.1::6081 -p 127.0.0.1::9223 --env START_URL=https://example.com/checkout registry.example.com/browser:1.4"
  );
  for (const line of flags) {
    assert.ok(!line.includes("--read-only"), "no read-only root");
    assert.deepEqual(line.match(/--cap-\S+ \S+/g), ["--cap-drop ALL", "--cap-add SETUID", "--cap-add SETGID"], "every capability but two dropped");
    assert.ok(!line.includes(" -v "), "no workspace is mounted");
  }
});

test("a blank sessionId is refused before the CLI is called", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "omega-browser-")));
  try {
    const provider = createContainerSandboxProvider({ binaryPath: "/nonexistent/docker", baseDir: join(base, "w") });
    await assert.rejects(provider.startBrowserSession({ sessionId: "  " }), { code: "invalid_service" });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
