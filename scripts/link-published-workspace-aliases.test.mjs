import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { linkPublishedWorkspaceAliases } from "./link-published-workspace-aliases.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("plain node resolves @future-agi/omega-* packages in a built checkout without any preload", () => {
  const linked = linkPublishedWorkspaceAliases(REPO);
  assert.ok(linked.includes("@future-agi/omega-core"), "core alias linked");
  assert.ok(linked.includes("@future-agi/omega-sdk"), "sdk alias linked");
  assert.ok(linked.includes("@future-agi/omega-memory"), "memory alias linked");

  const probe = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
        const core = await import("@future-agi/omega-core");
        const wsCore = await import("@omega/core");
        const testing = await import("@future-agi/omega-core/testing");
        const sdk = await import("@future-agi/omega-sdk");
        const mem = await import("@future-agi/omega-memory");
        const harness = await import("@future-agi/omega-agent-harness");
        if (typeof core.runAgent !== "function") throw new Error("missing core.runAgent");
        if (core.runAgent !== wsCore.runAgent) throw new Error("module identity mismatch");
        if (typeof testing.liveOrScripted !== "function") throw new Error("missing testing.liveOrScripted");
        if (typeof sdk.runAgent !== "function") throw new Error("missing sdk.runAgent");
        if (typeof mem.FileMemoryStore !== "function") throw new Error("missing mem.FileMemoryStore");
        if (typeof sdk.defineHarness !== "function") throw new Error("missing sdk.defineHarness");
        if (Object.keys(harness).length === 0) throw new Error("empty agent-harness");
        console.log("RESOLVED_OK");
      `,
    ],
    { cwd: REPO, encoding: "utf8" },
  );
  assert.equal(probe.status, 0, probe.stderr);
  assert.match(probe.stdout, /RESOLVED_OK/);
});

test("a cookbook recipe rewritten to import @future-agi/omega-core runs with plain node and no preload", () => {
  linkPublishedWorkspaceAliases(REPO);
  const src = readFileSync(
    path.join(REPO, "examples/cookbook/02-tool-calling-agent/index.mjs"),
    "utf8",
  )
    .replaceAll('"@omega/core/testing"', '"@future-agi/omega-core/testing"')
    .replaceAll('"@omega/core"', '"@future-agi/omega-core"')
    .replaceAll(
      "../_shared/fixtures.mjs",
      path.join(REPO, "examples/cookbook/_shared/fixtures.mjs"),
    );
  const tempFile = path.join(
    REPO,
    "examples/cookbook/02-tool-calling-agent/.tmp-published-check.mjs",
  );
  writeFileSync(tempFile, src, "utf8");
  try {
    const run = spawnSync(process.execPath, [tempFile], { cwd: REPO, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
  } finally {
    rmSync(tempFile, { force: true });
  }
});

test("live provider calls using @future-agi/omega-core reach the network without preload network blocking", async () => {
  linkPublishedWorkspaceAliases(REPO);
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      const reqJson = JSON.parse(body || "{}");
      if (reqJson.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({ id: "chatcmpl-live-check", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "live-ok" }, finish_reason: null }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ id: "chatcmpl-live-check", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-live-check",
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model: "test-model",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "live-ok" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
          }),
        );
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const tempScript = path.join(REPO, ".tmp-live-published-import-check.ts");
  writeFileSync(
    tempScript,
    `
      import { chatCompletionsModel, runAgent } from "@future-agi/omega-core";
      const model = chatCompletionsModel({ id: "live-standin", baseUrl: "http://127.0.0.1:${port}/v1", model: "test-model", apiKey: "test-key" });
      const res = await runAgent({ name: "Live", instructions: "Reply.", model: model.id }, "ping", { providers: [model] });
      console.log("ANSWER:" + res.content);
    `,
    "utf8",
  );
  try {
    for (const args of [
      ["--import", "tsx", tempScript],
      ["--import", "tsx", "--import", "./examples/docs/_shared/resolve.mjs", tempScript],
    ]) {
      const run = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, args, {
          cwd: REPO,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "",
          stderr = "";
        child.stdout.on("data", (d) => {
          stdout += d.toString();
        });
        child.stderr.on("data", (d) => {
          stderr += d.toString();
        });
        child.on("error", reject);
        child.on("close", (status) => resolve({ status, stdout, stderr }));
      });
      assert.equal(run.status, 0, `args=${args.join(" ")} stderr=${run.stderr}`);
      assert.match(run.stdout, /ANSWER:live-ok/);
    }
    assert.equal(hits, 2);
  } finally {
    rmSync(tempScript, { force: true });
    await new Promise((resolve) => server.close(resolve));
  }
});
