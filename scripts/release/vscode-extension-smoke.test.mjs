// The smoke that both release jobs run on the packaged extension: it passes for a server that answers and
// fails for one that does not, and the server never sees the job's tokens.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const smoke = fileURLToPath(new URL("./vscode-extension-smoke.mjs", import.meta.url));

const answering = `
import { createInterface } from "node:readline";
const leaked = ["VSCE_PAT", "OVSX_PAT"].filter((name) => name in process.env);
if (leaked.length > 0 || process.env.OMEGA_TELEMETRY !== "0") throw new Error("inherited environment: " + leaked);
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { agentInfo: { name: "omega-acp" } } });
  if (method === "session/new") send({ id, result: { sessionId: "s" } });
  if (method === "session/prompt") {
    const update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: params.prompt[0].text } };
    send({ method: "session/update", params: { sessionId: "s", update } });
    send({ id, result: { stopReason: "end_turn" } });
  }
}
`;

function runSmoke(server, { publisher = "future-agi" } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-vscode-smoke-test-"));
  try {
    const extension = path.join(dir, "extension");
    mkdirSync(path.join(extension, "dist"), { recursive: true });
    const manifest = { publisher, name: "omega-vscode", main: "./dist/extension.js" };
    writeFileSync(path.join(extension, "package.json"), JSON.stringify(manifest));
    writeFileSync(path.join(extension, "dist/extension.js"), "");
    writeFileSync(path.join(extension, "dist/omega-acp.mjs"), server);
    const vsix = path.join(dir, "omega.vsix");
    execFileSync("python3", ["-I", "-m", "zipfile", "-c", vsix, extension]);
    return spawnSync(process.execPath, [smoke, "--vsix", vsix], {
      encoding: "utf8",
      env: { ...process.env, VSCE_PAT: "placeholder", OVSX_PAT: "placeholder" },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("vscode extension smoke: a packaged server that answers passes, without the job's tokens", () => {
  const result = runSmoke(answering);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /finished a prompt/);
});

test("vscode extension smoke: a packaged server that exits at once fails", () => {
  const result = runSmoke("process.exit(0);");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /stopped before it answered initialize/);
});

test("vscode extension smoke: a package under another publisher fails", () => {
  assert.notEqual(runSmoke(answering, { publisher: "someone-else" }).status, 0);
});
