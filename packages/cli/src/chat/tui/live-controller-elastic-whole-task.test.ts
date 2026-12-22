/**
 * The TUI's elastic route (`/society-mode elastic`: live-controller's `runElasticSocietyChatTurn` call, with
 * `minimumIndependentMembers: 1`) when the elastic decomposer returns no units, so the core engine runs its own
 * whole-task unit. Lead ruling 262: the answer the user sees ends with SOCIETY_ELASTIC_WHOLE_TASK_NOTE, so the user
 * knows the request was not split, and the shared brain is taught nothing. At 27a917be5 the brain
 * was already skipped, but the answer carried no note. Controls: a decomposed elastic turn adds no note and still
 * learns; the fixed team's substituted plan keeps its own note and teaches nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider, type ModelRequest, type ModelStreamEvent } from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiEventHandlers, TuiMessage } from "./types.js";
import { SOCIETY_ELASTIC_WHOLE_TASK_NOTE } from "../../society/elastic-turn.js";
import { SOCIETY_PLAN_SUBSTITUTED_NOTE } from "../../society/society-turn.js";

const SKEPTIC = {
  content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
} as const;
const ANSWER = "Cache the API responses at the CDN edge with a 60 second TTL and purge them on every deploy.";
const REQUEST = "compare three independent options for caching the API responses of the storefront";

function isSkeptic(request: ModelRequest): boolean {
  return request.agent.id === "harness-skeptic"
    || request.agent.id === "omega-executed-spec-verifier"
    || request.agent.id === "chat-model-skeptic-verifier";
}

/** Scripted by agent id: the elastic decomposer gives `decomposer` (or throws it); planners give no plan. */
class WholeTaskProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly agents: string[] = [];
  members = 0;
  constructor(private readonly decomposer: string | Error, private readonly memberReply?: (request: ModelRequest) => string) {}
  private reply(request: ModelRequest): { content: string } {
    const id = request.agent.id;
    this.agents.push(id);
    if (isSkeptic(request)) return SKEPTIC;
    if (id === "elastic-decomposer") {
      if (this.decomposer instanceof Error) throw this.decomposer;
      return { content: this.decomposer };
    }
    if (id === "tb-decomposition-planner" || id === "society-goal-planner") return { content: "I would rather not plan." };
    if (id === "elastic-joiner") return { content: `merged: ${ANSWER}` };
    if (this.memberReply !== undefined && JSON.stringify(request.messages).includes("Assigned independent sub-task:")) {
      this.members += 1;
      return { content: this.memberReply(request) };
    }
    return { content: ANSWER };
  }
  async generate(request: ModelRequest): Promise<{ content: string }> {
    return this.reply(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.reply(request);
    yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

function collector() {
  const messages: TuiMessage[] = [];
  const handlers = {
    onMessage: (message: TuiMessage) => messages.push(message),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: () => {},
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  } as unknown as TuiEventHandlers;
  return { handlers, messages };
}

function answerText(messages: readonly TuiMessage[]): string {
  return messages.filter((message) => message.role === "assistant").map((message) => message.text).join("\n");
}

describe("TUI elastic route: an answer from the whole-task unit ends with the note", () => {
  let brainDir: string;
  let workspace: string;
  beforeEach(async () => {
    brainDir = await mkdtemp(path.join(tmpdir(), "omega-tui-elastic-whole-task-brain-"));
    workspace = await mkdtemp(path.join(tmpdir(), "omega-tui-elastic-whole-task-ws-"));
  });
  afterEach(async () => {
    await rm(brainDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function runTurn(provider: WholeTaskProvider, route: "elastic" | "fixed"): Promise<{ text: string; brainFiles: string[] }> {
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace },
      args: ["--model", "fixture", "--brain-dir", brainDir],
      workspaceRoot: workspace,
    });
    try {
      await controller.start(c.handlers);
      if (route === "elastic") controller.setSocietyElastic?.(true);
      else controller.setSocietyMode?.(true);
      controller.submit(REQUEST);
      await vi.waitFor(() => {
        if (!answerText(c.messages).includes(ANSWER)) throw new Error("waiting for the answer");
      }, { timeout: 20_000, interval: 50 });
      // The brain write, when there is one, follows the answer's final event.
      await new Promise((resolve) => setTimeout(resolve, 400));
      return { text: answerText(c.messages), brainFiles: (await readdir(brainDir).catch(() => [] as string[])).sort() };
    } finally {
      if (controller.shutdown !== undefined) await controller.shutdown();
      else controller.stop();
    }
  }

  for (const [name, decomposer] of [
    ["prose, no JSON array", "I cannot split this request."],
    ["a throw", new Error("decomposer unavailable")],
  ] as const) {
    it(`the decomposer gave ${name}: the answer ends with the note and the brain is taught nothing`, async () => {
      const provider = new WholeTaskProvider(decomposer);
      const { text, brainFiles } = await runTurn(provider, "elastic");
      expect(provider.agents).toContain("elastic-decomposer");
      expect(provider.agents).not.toContain("elastic-joiner");
      expect(text.endsWith(`${ANSWER}\n\n${SOCIETY_ELASTIC_WHOLE_TASK_NOTE}`)).toBe(true);
      expect(text).not.toContain(SOCIETY_PLAN_SUBSTITUTED_NOTE);
      expect(brainFiles).toEqual([]);
    }, 60_000);
  }

  it("control: a decomposed elastic turn adds no note and still learns", async () => {
    const provider = new WholeTaskProvider(JSON.stringify(["half one", "half two"]));
    const { text, brainFiles } = await runTurn(provider, "elastic");
    expect(provider.agents).toContain("elastic-joiner");
    expect(text.endsWith(`merged: ${ANSWER}`)).toBe(true); // no note after the answer
    expect(brainFiles).toContain("insights-brain.json");
  }, 60_000);

  it("a member that returned nothing usable: the lead answers from the team's work, and the brain is taught nothing", async () => {
    const provider = new WholeTaskProvider(JSON.stringify(["half one", "half two"]), (request) =>
      JSON.stringify(request.messages).includes("sub-task:\\nhalf two") ? "[]" : ANSWER);
    const { text, brainFiles } = await runTurn(provider, "elastic");
    expect(provider.members).toBe(2);
    // The partial team answer is not shipped: a further call, the lead's, writes the answer.
    expect(provider.agents.slice(provider.agents.indexOf("elastic-joiner") + 1).some((id) => !id.startsWith("elastic-"))).toBe(true);
    expect(text).toContain(ANSWER);
    expect(text).not.toContain("merged: ");
    expect(brainFiles).not.toContain("insights-brain.json");
  }, 60_000);

  it("control: the fixed team's substituted plan keeps its own note and teaches nothing", async () => {
    const provider = new WholeTaskProvider("unused");
    const { text, brainFiles } = await runTurn(provider, "fixed");
    expect(provider.agents).not.toContain("elastic-decomposer");
    expect(text.endsWith(`\n\n${SOCIETY_PLAN_SUBSTITUTED_NOTE}`)).toBe(true);
    expect(brainFiles).toEqual([]);
  }, 60_000);
});
