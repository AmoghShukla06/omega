// step 4: a piped `omega chat --no-tui` session whose input ends while a background lane runs.
// The lane's first model reply is slow (a real model often is). Before the fix, end of input detached
// the lane at once: it was aborted mid-attempt, `/task bg-1` last showed
// "attempt 1 (start): in progress · 0 tool results", and the `/continue-task` steer vanished without
// a "not delivered" line. The session now lets running lanes settle (bounded) before it exits.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider, type ModelRequest, type ModelResponse } from "@omega/core";
import { chatCommand } from "../chat-command.js";

function text(request: ModelRequest): string {
  return request.messages.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))).join("\n");
}

class SlowLaneProvider implements ModelProvider {
  readonly id = "fixture-slow-lane";
  readonly supports = ["text"] as const;
  readonly laneCalls: string[] = [];
  constructor(private readonly firstReplyMs: number) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    const all = text(request);
    if (!all.includes("background Researcher lane")) return { content: "ok" };
    const toolResults = request.messages.filter((message) => message.role === "tool").length;
    if (toolResults === 0) {
      this.laneCalls.push("lane-tool");
      await new Promise((resolve) => setTimeout(resolve, this.firstReplyMs));
      return { content: "", toolCalls: [{ id: "call_1", name: "file_read", arguments: { path: "package.json" } }] };
    }
    this.laneCalls.push("lane-done");
    return { content: all.includes("Summarize the risks") ? "Risks: none (steer seen)" : "Read package.json." };
  }
}

async function* lines(values: readonly string[]): AsyncIterable<string> {
  for (const value of values) yield value;
}

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function session(input: readonly string[], provider: SlowLaneProvider): Promise<string> {
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-lane-eof-"));
  dirs.push(workspace);
  writeFileSync(path.join(workspace, "package.json"), "{\"name\":\"proj\",\"scripts\":{\"test\":\"npm test\"}}\n");
  const out: string[] = [];
  await chatCommand(["--model", "fixture-slow-lane", "--session", `lane-eof-${dirs.length}`], {
    stdout: { write: (value: string) => { out.push(value); return true; } },
    isTty: false,
    provider,
    workspace,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    stdin: lines(input)
  });
  return out.join("");
}

describe("a lane still running when piped chat input ends (step 4 stall)", () => {
  it("settles the lane and delivers the /continue-task steer instead of dropping both at end of input", async () => {
    const provider = new SlowLaneProvider(600);
    const output = await session(["/background researcher read package.json", "/continue-task bg-1 Summarize the risks"], provider);
    expect(output).toContain("steering background lane bg-1");
    expect(output).toContain("steer delivered to background lane bg-1 at a tool boundary");
    expect(provider.laneCalls).toEqual(["lane-tool", "lane-done"]);
    expect(output).toContain("input ended while bg-1 is running");
  }, 30_000);

  it("settles a control lane with no steer the same way", async () => {
    const provider = new SlowLaneProvider(600);
    const output = await session(["/background researcher read package.json"], provider);
    expect(provider.laneCalls).toEqual(["lane-tool", "lane-done"]);
    expect(output).toContain("input ended while bg-1 is running");
    expect(output).toContain("lanes after input ended: bg-1 done");
  }, 30_000);
});
