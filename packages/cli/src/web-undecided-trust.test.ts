import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent, ToolCall } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { createWebChatServer } from "./web-command.js";

const scratchDirs: string[] = [];
const marker = "synthetic-web-shell-marker.txt";
const shellCall: ToolCall = {
  id: "fixture-shell",
  name: "shell" as ToolCall["name"],
  arguments: { command: `touch ${marker}` }
};
const lowRiskShellCall: ToolCall = {
  id: "fixture-shell-low-risk",
  name: "shell" as ToolCall["name"],
  arguments: { command: "echo synthetic-web-shell-ok" }
};
const fetchCall: ToolCall = {
  id: "fixture-fetch",
  name: "web_fetch" as ToolCall["name"],
  // A loopback literal lets the destination guard reject the fetch without DNS or outbound traffic.
  arguments: { url: "http://127.0.0.1:1/synthetic-web-probe" }
};

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class ScriptedProvider implements ModelProvider {
  readonly id = "web-undecided-fixture";
  readonly supports = ["text"] as const;
  readonly toolMessages = new Map<string, string>();

  constructor(private readonly calls: readonly ToolCall[]) {}

  private reply(request: ModelRequest): ModelResponse {
    const lastUser = [...request.messages].reverse().find((message) => message.role === "user");
    const text = typeof lastUser?.content === "string"
      ? lastUser.content
      : lastUser?.content.map((part) => part.type === "text" ? part.text : "").join("") ?? "";
    if (text.includes("VERDICT:")) return { content: "VERDICT: CORRECT" };
    for (const message of request.messages) {
      if (message.role === "tool" && message.toolCallId !== undefined) {
        this.toolMessages.set(message.toolCallId, typeof message.content === "string" ? message.content : JSON.stringify(message.content));
      }
    }
    if (request.messages.some((message) => message.role === "assistant")) return { content: "Fixture complete." };
    return { content: "", toolCalls: [...this.calls] };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.reply(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.reply(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    yield { kind: "model.stream.completed", response };
  }
}

async function webTurn(trust: "trusted" | undefined, calls: readonly ToolCall[]) {
  const scratch = mkdtempSync(path.join(tmpdir(), "omega-web-undecided-"));
  scratchDirs.push(scratch);
  const workspace = mkdtempSync(path.join(scratch, "workspace-"));
  const env = { OMEGA_HOME: mkdtempSync(path.join(scratch, "home-")) };
  vi.stubEnv("OMEGA_HOME", env.OMEGA_HOME);
  if (trust === "trusted") {
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: trust, sessionId: "ceremony", env });
  }

  const provider = new ScriptedProvider(calls);
  const stderr: string[] = [];
  const capture = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr.push(Buffer.from(chunk).toString("utf8"));
    return true;
  });
  const server = await createWebChatServer({ workspace, env, provider, toolSelection: "shell,web_fetch" })
    .finally(() => { capture.mockRestore(); });
  try {
    const response = await fetch(`${server.url}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: server.cookie },
      body: JSON.stringify({ message: "Run the fixture tools.", sessionId: "web-trust-fixture" })
    });
    await response.text();
    expect(response.status).toBe(200);
    return {
      notice: stderr.join(""),
      toolMessages: provider.toolMessages,
      shellRan: existsSync(path.join(workspace, marker))
    };
  } finally {
    await server.close();
  }
}

describe("omega web directory trust", () => {
  it("an undecided directory reports reduced trust and refuses network reads and shell commands", async () => {
    const turn = await webTurn(undefined, [fetchCall, shellCall]);
    expect(turn.toolMessages.get(fetchCall.id)).toContain('"approval":"rejected"');
    expect(turn.toolMessages.get(fetchCall.id)).toContain("REDUCED (directory trust), and web_fetch is not a read-only action");
    expect(turn.toolMessages.get(shellCall.id)).toContain("REDUCED (directory trust), and shell is not a read-only action");
    expect(turn.shellRan).toBe(false);
    expect(turn.notice).toContain("omega web: this directory is running REDUCED (directory trust)");
  }, 60_000);

  it("control: a trusted directory runs a low-risk shell command unattended", async () => {
    const turn = await webTurn("trusted", [lowRiskShellCall]);
    const toolMessage = turn.toolMessages.get(lowRiskShellCall.id) ?? "";
    expect(toolMessage).toContain("synthetic-web-shell-ok");
    expect(toolMessage).not.toContain('"approval":"rejected"');
    expect(turn.notice).not.toContain("omega web: this directory is running REDUCED (directory trust)");
  }, 60_000);
});
