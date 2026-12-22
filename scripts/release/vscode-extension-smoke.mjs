// Unpack a packaged .vsix, start its bundled ACP server from an unrelated folder and finish one prompt.
// Usage: node scripts/release/vscode-extension-smoke.mjs --vsix <file>
// `--echo-test` picks the server's deterministic backend, so no model key is needed: this proves that the
// packaged file starts and answers. The permission and diff flow is covered by extension.test.ts.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { accessSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

const DEADLINE_MS = 60_000;

const [flag, vsix] = process.argv.slice(2);
if (flag !== "--vsix" || !vsix) {
  process.stderr.write("usage: vscode-extension-smoke.mjs --vsix <file>\n");
  process.exit(2);
}

async function finishOnePrompt(server, workspace) {
  const child = spawn(process.execPath, [server, "--echo-test"], {
    cwd: workspace,
    // Not process.env: the publish job holds a marketplace token, and a release build can send telemetry.
    env: { PATH: process.env.PATH, HOME: workspace, OMEGA_TELEMETRY: "0", DO_NOT_TRACK: "1" },
    stdio: ["pipe", "pipe", "inherit"],
    timeout: DEADLINE_MS,
    killSignal: "SIGKILL",
  });
  const closed = once(child, "close");
  child.stdin.on("error", () => {}); // a server that is gone is reported by the ended output below
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const updates = [];
  let id = 0;
  const call = async (method, params) => {
    id += 1;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    for (;;) {
      const { value, done } = await lines.next();
      if (done) throw new Error(`the bundled ACP server stopped before it answered ${method}`);
      const message = JSON.parse(value);
      if (message.id === id) {
        assert.equal(
          message.error,
          undefined,
          `${method} failed: ${JSON.stringify(message.error)}`,
        );
        return message.result;
      }
      if (message.method === "session/update") updates.push(message.params.update);
    }
  };

  try {
    const { agentInfo } = await call("initialize", { protocolVersion: 1, clientCapabilities: {} });
    assert.equal(agentInfo?.name, "omega-acp");
    const { sessionId } = await call("session/new", { cwd: workspace, mcpServers: [] });
    const text = "Say hello from the installed Omega extension";
    const { stopReason } = await call("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text }],
    });
    assert.equal(stopReason, "end_turn");
    const reply = updates.filter((update) => update.sessionUpdate === "agent_message_chunk");
    assert.ok(
      reply
        .map((update) => update.content.text)
        .join("")
        .includes(text),
      "the reply echoes the prompt",
    );
  } finally {
    child.kill("SIGKILL");
    await closed;
  }
}

const root = mkdtempSync(path.join(tmpdir(), "omega-vscode-smoke-"));
try {
  execFileSync("python3", ["-I", "-m", "zipfile", "-e", path.resolve(vsix), root]);
  const extension = path.join(root, "extension");
  const manifest = JSON.parse(readFileSync(path.join(extension, "package.json"), "utf8"));
  assert.equal(`${manifest.publisher}.${manifest.name}`, "future-agi.omega-vscode");
  accessSync(path.join(extension, manifest.main));
  const workspace = path.join(root, "workspace");
  mkdirSync(workspace);
  await finishOnePrompt(path.join(extension, "dist/omega-acp.mjs"), workspace);
  process.stdout.write(
    "vscode-extension-smoke: the packaged extension's ACP server finished a prompt\n",
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
