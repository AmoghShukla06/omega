/**
 * Plan mode refuses EVERY writer, on the real controller — whatever the tool's approval policy says.
 *
 * Sweep flow f0021 (flow-plan-mode-research): in `/mode plan`, `✓ Remember · fact=prefers_postgres_sim`
 * ran and `/memory` then listed the fact. `remember` declares `readOnly: false` with
 * `approval: { mode: "never" }`, and plan mode lived only in the approval gate, which the runtime never
 * consults for a `never` tool. The same flow's correct refusal of `ls` rendered as "Tool shell couldn't
 * complete. [TUI-TOOL-001] … Check the connection and configuration, then retry."
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import { setManagedSettingsSystemPathForTests } from "../managed-settings.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus, TuiTool } from "./types.js";

const SKEPTIC_AGENT_IDS = new Set(["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier"]);
const SKEPTIC_RESPONSE: ModelResponse = {
  content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}'
};
const FACT = "The user prefers postgres for the sim project";

/** Calls `remember` once, then answers after it sees the tool result. */
class RememberOnceProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;

  private respond(request: ModelRequest): ModelResponse {
    if (SKEPTIC_AGENT_IDS.has(request.agent.id)) return SKEPTIC_RESPONSE;
    if (request.messages.some((message) => message.role === "tool" && message.toolCallId === "remember-1")) {
      return { content: "noted." };
    }
    return { content: "", toolCalls: [{ id: "remember-1", name: "remember", arguments: { fact: FACT } }] };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }
}

class CountingMemoryStore extends InMemoryMemoryStore {
  factWrites = 0;
  override async put(...args: Parameters<InMemoryMemoryStore["put"]>): ReturnType<InMemoryMemoryStore["put"]> {
    if (JSON.stringify(args[0]).includes("prefers postgres")) this.factWrites += 1;
    return super.put(...args);
  }
}

function handlers(tools: TuiTool[], status: Partial<TuiStatus>[]): TuiEventHandlers {
  return {
    onMessage: () => {},
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: (tool) => tools.push(tool),
    onThinking: () => {},
    onStatus: (next) => status.push(next),
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
}

describe("plan mode — a writer with approval: never is refused", () => {
  let ws: string | undefined;
  let controller: ChatTuiController | undefined;
  afterEach(async () => {
    setManagedSettingsSystemPathForTests(undefined);
    vi.unstubAllEnvs();
    if (controller !== undefined) {
      await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
      controller = undefined;
    }
    if (ws !== undefined) {
      await rm(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
      ws = undefined;
    }
  });

  async function runRememberTurn(mode: "plan" | "default"): Promise<{ tools: TuiTool[]; memory: CountingMemoryStore }> {
    ws = await mkdtemp(path.join(tmpdir(), "omega-plan-mode-"));
    execFileSync("git", ["-C", ws, "init", "--quiet"], { stdio: "ignore" });
    vi.stubEnv("OMEGA_HOME", path.join(ws, ".omega-home"));
    const memory = new CountingMemoryStore();
    const tools: TuiTool[] = [];
    const status: Partial<TuiStatus>[] = [];
    const live = createLiveTuiController({
      io: { provider: new RememberOnceProvider(), memory, workspace: ws },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: ws,
    });
    controller = live;
    await live.start(handlers(tools, status));
    live.setWorkflowMode?.("direct");
    live.setPermissionMode?.(mode);
    live.submit("x remember that I prefer postgres");
    await vi.waitFor(() => {
      expect(status.some((frame) => frame.busy === false && frame.settledTurn === true)).toBe(true);
    }, { timeout: 20_000 });
    return { tools, memory };
  }

  it("in plan mode the fact is never written, and the card reads as a plan-mode refusal", async () => {
    const { tools, memory } = await runRememberTurn("plan");
    expect(memory.factWrites).toBe(0);
    const card = [...tools].reverse().find((tool) => tool.name === "remember" && tool.output !== undefined);
    expect(card?.output).toMatch(/plan mode is read-only/);
    expect(card?.output).toContain("TUI-TOOL-007");
    expect(card?.output).not.toMatch(/TUI-TOOL-001|Check the connection/);
  }, 60_000);

  it("in default mode the same call runs (the tool's own policy is unchanged)", async () => {
    const { memory } = await runRememberTurn("default");
    expect(memory.factWrites).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it("keeps the TUI mode effective when managed policy changes", async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-managed-mode-"));
    execFileSync("git", ["-C", ws, "init", "--quiet"], { stdio: "ignore" });
    const policyPath = path.join(ws, "managed-settings.json");
    writeFileSync(policyPath, JSON.stringify({ modes: { disableFullAccessMode: true } }));
    setManagedSettingsSystemPathForTests(policyPath);
    const status: Partial<TuiStatus>[] = [];
    const live = createLiveTuiController({
      io: { provider: new RememberOnceProvider(), memory: new CountingMemoryStore(), workspace: ws },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: ws,
    });
    controller = live;
    await live.start(handlers([], status));

    expect(live.permissionMode?.()).toBe("default");
    expect(live.setPermissionMode?.("full-access")).toMatchObject({
      mode: "default",
      changed: false,
      reason: expect.stringContaining("disabled by managed policy")
    });
    expect(status.at(-1)?.mode).toBe("default");

    writeFileSync(policyPath, JSON.stringify({}));
    expect(live.setPermissionMode?.("full-access")).toMatchObject({ mode: "full-access", changed: true });
    writeFileSync(policyPath, JSON.stringify({ modes: { disableFullAccessMode: true } }));
    expect(live.permissionMode?.()).toBe("default");
  });
});
