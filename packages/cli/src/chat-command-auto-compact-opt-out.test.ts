import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent } from "@omega/core";
import { chatCommand } from "./chat-command.js";

// CTX-2: an opted-out line-mode chat prints exactly what it printed before automatic folds existed.
const ORGANS = new Set(["chat-metacognition-monitor", "chat-forage-relevance", "chat-forge-codegen", "chat-model-skeptic-verifier",
  "harness-metacognition", "harness-forage-relevance", "harness-forge-codegen"]);
const ARCHIVE = "onyx ".repeat(256).trimEnd();
const LINES = [ARCHIVE, "jade", "amber forecast", "amber fold", "amber fold", "inspect amber", "/exit"];

class PressureProvider implements ModelProvider {
  readonly id = "fixture-capture";
  readonly supports = ["text"] as const;
  readonly limits = { inputTokens: { value: 64_000, source: "catalog" as const } };
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return { content: request.agent.id === "chat-model-skeptic-verifier" ? "VERDICT: CORRECT" : "ok" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (request.agent.id === "chat-model-skeptic-verifier") {
      yield { kind: "model.stream.completed", response: { content: "VERDICT: CORRECT" } };
      return;
    }
    const user = request.messages.filter((m) => m.role === "user").at(-1)?.content;
    yield { kind: "model.stream.delta", content: "ok" };
    // 47,000 of 64,000 crosses 70%; 60,000 crosses 90%.
    const inputTokens = ORGANS.has(request.agent.id) ? 1 : user === "amber forecast" ? 47_000 : user === "amber fold" ? 60_000 : 32;
    yield { kind: "model.stream.completed", response: { content: "ok", usage: { inputTokens, outputTokens: 2 } } };
  }
}

async function* scripted(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) yield line;
}

// Line-mode stdout of this scenario at K (before automatic folds), normalized as below.
const K_PLAIN = [
  "",
  "  ▌ omega    fixture-capture",
  "",
  "  Your terminal agent for <WS>.",
  "  What do you want to build?",
  "",
  "    ▸ type a task…    build · fix · explain · refactor",
  "    ▸ /getstarted     pick a model + set up (first-run wizard)",
  "    ▸ /init           scan this project",
  "    ▸ /help           all commands",
  "",
  "  session amber-k · resume later with /resume",
  "  ⏎ send   ⇧⏎ newline   ⌃C stop   ⇥ complete",
  "  first time here? /getstarted picks your model + sets up · /tour for a feature tour.",
  "",
  "",
  "you",
  "  <ARCHIVE>",
  "",
  "omega",
  "  ok",
  "  · 32 tok in · 2 out",
  "  status: turn=1 | status=ready | model=fixture-capture | session=amber-k | project=amber-ws | ctx=2msg/0pin | tok=34 | cost=n/a | bg=0",
  "",
  "you",
  "  jade",
  "",
  "omega",
  "  ok",
  "  · 32 tok in · 2 out",
  "  status: turn=2 | status=ready | model=fixture-capture | session=amber-k | project=amber-ws | ctx=4msg/0pin | tok=68 | cost=n/a | bg=0",
  "",
  "you",
  "  amber forecast",
  "",
  "omega",
  "  ok",
  "  · 47000 tok in · 2 out",
  "  status: turn=3 | status=ready | model=fixture-capture | session=amber-k | project=amber-ws | ctx=6msg/0pin | tok=47070 | cost=n/a | bg=0",
  "",
  "you",
  "  amber fold",
  "",
  "omega",
  "  ok",
  "  ↺ recalled 1 memory item for this project [/memory]",
  "  ↺ recalled: \"amber forecast\" (working · #conversation,#project · today) [/why]",
  "  · 60000 tok in · 2 out",
  "  status: turn=4 | status=ready | model=fixture-capture | session=amber-k | project=amber-ws | ctx=8msg/0pin | tok=107072 | cost=n/a | bg=0",
  "",
  "you",
  "  amber fold",
  "",
  "omega",
  "  ok",
  "  ↺ recalled 2 memory items for this project [/memory]",
  "  ↺ recalled: \"amber fold\" (working · #conversation,#project · today) [/why]",
  "  ↺ recalled: \"amber forecast\" (working · #conversation,#project · today) [/why]",
  "  · 60000 tok in · 2 out",
  "  status: turn=5 | status=ready | model=fixture-capture | session=amber-k | project=amber-ws | ctx=10msg/0pin | tok=167074 | cost=n/a | bg=0",
  "",
  "you",
  "  inspect amber",
  "",
  "omega",
  "  ok",
  "  ↺ recalled 2 memory items for this project [/memory]",
  "  ↺ recalled: \"amber fold\" (working · #conversation,#project · today) [/why]",
  "  ↺ recalled: \"amber forecast\" (working · #conversation,#project · today) [/why]",
  "  · 32 tok in · 2 out",
  "  status: turn=6 | status=ready | model=fixture-capture | session=amber-k | project=amber-ws | ctx=12msg/0pin | tok=167108 | cost=n/a | bg=0",
  "",
  "session amber-k ended (6 turns).",
  "session saved — resume: omega chat --continue (or --session amber-k)",
  ""
].join("\n");

const K_JSON = [
  "{\"turn\":1,\"input\":\"<ARCHIVE>\",\"events\":[{\"kind\":\"model.stream.started\",\"metadata\":{\"providerId\":\"fixture-capture\"}},{\"kind\":\"model.stream.delta\",\"content\":{\"type\":\"text\",\"length\":2}},{\"kind\":\"model.stream.completed\",\"response\":{\"content\":{\"type\":\"text\",\"length\":2},\"hasToolCalls\":false,\"hasHandoff\":false,\"learningSignals\":0,\"hasRaw\":false}}],\"content\":\"ok\",\"sessionId\":\"amber-k\",\"runId\":\"run_<UUID>\",\"traceId\":\"trace_<UUID>\",\"toolCalls\":[],\"toolResults\":[],\"stopReason\":\"completed\",\"workflow\":{\"protocol\":\"omega-chat-workflow-turn-receipt/v0\",\"routeMode\":\"auto\",\"source\":\"auto\",\"classifier\":{\"route\":\"direct\",\"reason\":\"0 organism signals below threshold 2; keep the turn direct\",\"signalCount\":0,\"signals\":[]},\"routeControl\":false,\"execution\":{\"modelTurn\":true,\"taskTree\":{\"expected\":false,\"toolCalled\":false}}}}",
  "{\"turn\":2,\"input\":\"jade\",\"events\":[{\"kind\":\"model.stream.started\",\"metadata\":{\"providerId\":\"fixture-capture\"}},{\"kind\":\"model.stream.delta\",\"content\":{\"type\":\"text\",\"length\":2}},{\"kind\":\"model.stream.completed\",\"response\":{\"content\":{\"type\":\"text\",\"length\":2},\"hasToolCalls\":false,\"hasHandoff\":false,\"learningSignals\":0,\"hasRaw\":false}}],\"content\":\"ok\",\"sessionId\":\"amber-k\",\"runId\":\"run_<UUID>\",\"traceId\":\"trace_<UUID>\",\"toolCalls\":[],\"toolResults\":[],\"stopReason\":\"completed\",\"workflow\":{\"protocol\":\"omega-chat-workflow-turn-receipt/v0\",\"routeMode\":\"auto\",\"source\":\"auto\",\"classifier\":{\"route\":\"direct\",\"reason\":\"0 organism signals below threshold 2; keep the turn direct\",\"signalCount\":0,\"signals\":[]},\"routeControl\":false,\"execution\":{\"modelTurn\":true,\"taskTree\":{\"expected\":false,\"toolCalled\":false}}}}",
  "{\"turn\":3,\"input\":\"amber forecast\",\"events\":[{\"kind\":\"model.stream.started\",\"metadata\":{\"providerId\":\"fixture-capture\"}},{\"kind\":\"model.stream.delta\",\"content\":{\"type\":\"text\",\"length\":2}},{\"kind\":\"model.stream.completed\",\"response\":{\"content\":{\"type\":\"text\",\"length\":2},\"hasToolCalls\":false,\"hasHandoff\":false,\"learningSignals\":0,\"hasRaw\":false}}],\"content\":\"ok\",\"sessionId\":\"amber-k\",\"runId\":\"run_<UUID>\",\"traceId\":\"trace_<UUID>\",\"toolCalls\":[],\"toolResults\":[],\"stopReason\":\"completed\",\"workflow\":{\"protocol\":\"omega-chat-workflow-turn-receipt/v0\",\"routeMode\":\"auto\",\"source\":\"auto\",\"classifier\":{\"route\":\"direct\",\"reason\":\"0 organism signals below threshold 2; keep the turn direct\",\"signalCount\":0,\"signals\":[]},\"routeControl\":false,\"execution\":{\"modelTurn\":true,\"taskTree\":{\"expected\":false,\"toolCalled\":false}}}}",
  "{\"turn\":4,\"input\":\"amber fold\",\"events\":[{\"kind\":\"model.stream.started\",\"metadata\":{\"providerId\":\"fixture-capture\"}},{\"kind\":\"model.stream.delta\",\"content\":{\"type\":\"text\",\"length\":2}},{\"kind\":\"model.stream.completed\",\"response\":{\"content\":{\"type\":\"text\",\"length\":2},\"hasToolCalls\":false,\"hasHandoff\":false,\"learningSignals\":0,\"hasRaw\":false}}],\"content\":\"ok\",\"sessionId\":\"amber-k\",\"runId\":\"run_<UUID>\",\"traceId\":\"trace_<UUID>\",\"toolCalls\":[],\"toolResults\":[],\"stopReason\":\"completed\",\"workflow\":{\"protocol\":\"omega-chat-workflow-turn-receipt/v0\",\"routeMode\":\"auto\",\"source\":\"auto\",\"classifier\":{\"route\":\"direct\",\"reason\":\"0 organism signals below threshold 2; keep the turn direct\",\"signalCount\":0,\"signals\":[]},\"routeControl\":false,\"execution\":{\"modelTurn\":true,\"taskTree\":{\"expected\":false,\"toolCalled\":false}}}}",
  "{\"turn\":5,\"input\":\"amber fold\",\"events\":[{\"kind\":\"model.stream.started\",\"metadata\":{\"providerId\":\"fixture-capture\"}},{\"kind\":\"model.stream.delta\",\"content\":{\"type\":\"text\",\"length\":2}},{\"kind\":\"model.stream.completed\",\"response\":{\"content\":{\"type\":\"text\",\"length\":2},\"hasToolCalls\":false,\"hasHandoff\":false,\"learningSignals\":0,\"hasRaw\":false}}],\"content\":\"ok\",\"sessionId\":\"amber-k\",\"runId\":\"run_<UUID>\",\"traceId\":\"trace_<UUID>\",\"toolCalls\":[],\"toolResults\":[],\"stopReason\":\"completed\",\"workflow\":{\"protocol\":\"omega-chat-workflow-turn-receipt/v0\",\"routeMode\":\"auto\",\"source\":\"auto\",\"classifier\":{\"route\":\"direct\",\"reason\":\"0 organism signals below threshold 2; keep the turn direct\",\"signalCount\":0,\"signals\":[]},\"routeControl\":false,\"execution\":{\"modelTurn\":true,\"taskTree\":{\"expected\":false,\"toolCalled\":false}}}}",
  "{\"turn\":6,\"input\":\"inspect amber\",\"events\":[{\"kind\":\"model.stream.started\",\"metadata\":{\"providerId\":\"fixture-capture\"}},{\"kind\":\"model.stream.delta\",\"content\":{\"type\":\"text\",\"length\":2}},{\"kind\":\"model.stream.completed\",\"response\":{\"content\":{\"type\":\"text\",\"length\":2},\"hasToolCalls\":false,\"hasHandoff\":false,\"learningSignals\":0,\"hasRaw\":false}}],\"content\":\"ok\",\"sessionId\":\"amber-k\",\"runId\":\"run_<UUID>\",\"traceId\":\"trace_<UUID>\",\"toolCalls\":[],\"toolResults\":[],\"stopReason\":\"completed\",\"workflow\":{\"protocol\":\"omega-chat-workflow-turn-receipt/v0\",\"routeMode\":\"auto\",\"source\":\"auto\",\"classifier\":{\"route\":\"direct\",\"reason\":\"0 organism signals below threshold 2; keep the turn direct\",\"signalCount\":0,\"signals\":[]},\"routeControl\":false,\"execution\":{\"modelTurn\":true,\"taskTree\":{\"expected\":false,\"toolCalled\":false}}}}",
  ""
].join("\n");

describe("chatCommand line mode with automatic folds opted out (CTX-2)", () => {
  let parent: string;
  let workspace: string;
  beforeEach(() => {
    parent = mkdtempSync(path.join(tmpdir(), "omega-ctx2-optout-"));
    // A constant basename keeps the project name in the status line stable.
    workspace = path.join(parent, "amber-ws");
    mkdirSync(workspace);
  });
  afterEach(() => { rmSync(parent, { recursive: true, force: true }); });

  async function run(policy: "default" | "flag" | "stored", json: boolean): Promise<string> {
    if (policy === "stored") writeFileSync(path.join(workspace, "tui-preferences.json"), JSON.stringify({ autoCompact: false }));
    const buffer: string[] = [];
    await chatCommand([...(json ? ["--json"] : []), "--no-tui", "--model", "fixture-capture", "--session", "amber-k",
      ...(policy === "flag" ? ["--no-auto-compact"] : [])], {
      stdout: { write(value: string) { buffer.push(value); return true; } },
      provider: new PressureProvider(), isTty: false, workspace,
      memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore(),
      env: { OMEGA_HOME: workspace }, stdin: scripted(LINES)
    });
    return buffer.join("").split(workspace).join("<WS>").split(ARCHIVE).join("<ARCHIVE>")
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<UUID>")
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, "<TS>");
  }

  it.each([["flag", false], ["flag", true], ["stored", false], ["stored", true]] as const)(
    "%s opt-out, json=%s: stdout is byte-identical to K", async (policy, json) => {
      expect(await run(policy, json)).toBe(json ? K_JSON : K_PLAIN);
    });

  it("the same scenario reaches both thresholds when automatic folds are on", async () => {
    const out = await run("default", true);
    expect(out).toContain('{"autoCompaction":{"kind":"forecast"');
    expect(out).toContain('{"autoCompaction":{"kind":"auto-run"');
  });
});
