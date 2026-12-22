/** `omega web`'s file and search tools refuse the names chat refuses. Each case is one real web turn whose scripted model calls one tool. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JsonObject, ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { createWebChatServer } from "./web-command.js";

let scratch: string;
let root: string;
beforeEach(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "omega-web-names-"));
  root = path.join(scratch, "app");
  vi.stubEnv("HOME", path.join(scratch, "home"));
  vi.stubEnv("OMEGA_HOME", path.join(scratch, "omega-home"));
  for (const name of [".env", ".env.local", ".env.example", ".env.local.example"]) {
    mkdirSync(path.join(root, "pkg"), { recursive: true });
    writeFileSync(path.join(root, name), `MARK ${name}\n`);
    writeFileSync(path.join(root, "pkg", name), `MARK pkg/${name}\n`);
  }
  recordDirectoryTrustDecision({
    workspaceRoot: root,
    decision: "trusted",
    sessionId: "s",
    env: process.env,
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true });
});

/** What the model is handed back for one tool call. */
async function turn(name: string, args: JsonObject): Promise<string> {
  const results: string[] = [];
  const reply = (request: ModelRequest): ModelResponse => {
    const text = JSON.stringify(request.messages);
    if (text.includes("VERDICT:")) return { content: "VERDICT: CORRECT" };
    if (!request.messages.some((message) => message.role === "assistant"))
      return { content: "", toolCalls: [{ id: "c1", name, arguments: args }] };
    for (const message of request.messages)
      if (message.role === "tool") results.push(JSON.stringify(message.content));
    return { content: "done" };
  };
  const provider: ModelProvider = {
    id: "web-names-fixture",
    supports: ["text"],
    generate: async (request) => reply(request),
    async *stream(request) {
      const response = reply(request);
      for (const toolCall of response.toolCalls ?? [])
        yield { kind: "model.stream.tool_call", toolCall };
      yield { kind: "model.stream.completed", response };
    },
  };
  const handle = await createWebChatServer({ provider, workspace: root, env: process.env });
  try {
    const response = await fetch(`${handle.url}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: handle.cookie },
      body: JSON.stringify({ message: "go", sessionId: "names" }),
    });
    await response.text();
  } finally {
    await handle.close();
  }
  return results.join("\n");
}

describe("omega web and the protected names", () => {
  it("refuses them at any depth, and reads the templates", { timeout: 60_000 }, async () => {
    for (const file of ["pkg/.env", "pkg/.env.local", ".env.local"]) {
      const result = await turn("file_read", { path: file });
      expect(result, file).toContain(`protected path: ${file}`);
      expect(result, file).not.toContain("MARK");
    }
    expect(await turn("file_read", { path: "pkg/.env.example" })).toContain(
      "MARK pkg/.env.example",
    );
    const written = await turn("file_write", { path: "pkg/.env.local", content: "new" });
    expect(written).toContain("protected path: pkg/.env.local");
    expect(readFileSync(path.join(root, "pkg/.env.local"), "utf8")).toBe("MARK pkg/.env.local\n");
    const found = await turn("grep", {
      pattern: "MARK",
      includeHidden: true,
      includeIgnored: true,
    });
    for (const file of [".env.example", "pkg/.env.example", "pkg/.env.local.example"])
      expect(found).toContain(`MARK ${file}`);
    expect(found).not.toMatch(/MARK (?:pkg\/)?\.env(?:\.local)?\\/u);
  });
});
