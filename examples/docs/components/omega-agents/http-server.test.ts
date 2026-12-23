import assert from "node:assert/strict";
import { test } from "node:test";
import { main, createHttpServer } from "./http-server.ts";
import { inWorkspace } from "./quickstart-replay.ts";
import { createOmegaAgent } from "@omega/agent-harness/agents";
import { functionModel } from "@omega/core/testing";
import type { AddressInfo } from "node:net";

test("the facade HTTP example answers over loopback and validates requests", async () => {
  await inWorkspace(async (root) => {
    const server = await main(root, 0);
    const post = (body: string) => fetch(`${server.url}/run`, { method: "POST", body });
    try {
      const response = await post(JSON.stringify({ task: "Hello" }));
      assert.equal(response.status, 200);
      const body = await response.json() as { status: string; output: string };
      assert.equal(body.status, "completed");
      assert.match(body.output, /Hello/);
      assert.equal((await fetch(`${server.url}/run`)).status, 404);
      assert.equal((await fetch(`${server.url}/other`, { method: "POST", body: "{}" })).status, 404);
      const page = { method: "POST", headers: { origin: "https://other.example" }, body: '{"task":"Hello"}' };
      assert.equal((await fetch(`${server.url}/run`, page)).status, 403, "a web page cannot start a run");
      for (const body of ["{", "null", "{}", '{"task":" "}', '{"task":42}']) {
        assert.equal((await post(body)).status, 400);
      }
      assert.equal((await post(JSON.stringify({ task: "x".repeat(8192) }))).status, 413);
    } finally { await server.close(); }
  });
});

test("a shared handle refuses concurrent requests instead of leaking a busy error", async () => {
  await inWorkspace(async (root) => {
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const provider = functionModel({ id: "docs-http-hold", respond: async () => { entered(); await hold; return "Done"; } });
    const agent = await createOmegaAgent({ workspaceRoot: root, provider });
    const server = createHttpServer(agent);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/run`;
    const first = fetch(url, { method: "POST", body: '{"task":"First"}' });
    try {
      await started;
      const second = await fetch(url, { method: "POST", body: '{"task":"Second"}' });
      assert.equal(second.status, 409);
      assert.deepEqual(await second.json(), { error: "Agent busy" });
      release();
      assert.equal((await first).status, 200);
      assert.equal(provider.requests.length, 1);
    } finally {
      release(); await first; await agent.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
