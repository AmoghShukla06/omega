/**
 * FSENT composition controls through real line-mode and live-TUI settlement/rendering.
 * Only pricing is scripted; both accumulators and ChatSentinel.observe execute their real code.
 * The scripted in-process provider contributes one side-call usage and one lead usage per turn.
 * No model service or network is used. This is deterministic composition proof, not live-provider evidence.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { ChatSentinel, costBudgetUncountedNotice } from "../chat-sentinel.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./tui/types.js";
import type { ChatSessionSpend } from "./turn-cost.js";

const fixture = vi.hoisted(() => ({
  sidePriced: true,
  leadPriced: false,
  spends: [] as ChatSessionSpend[],
}));
vi.mock("./turn-cost.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./turn-cost.js")>();
  return {
    ...actual,
    priceChatTurn: (input: Parameters<typeof actual.priceChatTurn>[0]) => {
      if (input.usage === undefined) return undefined;
      const side = input.usage.inputTokens === 7;
      return (side ? fixture.sidePriced : fixture.leadPriced)
        ? { usd: side ? 0.00177 : 0.0023 }
        : { unpricedReason: "price unknown for this model" };
    },
    createChatSessionSpend: (input: Parameters<typeof actual.createChatSessionSpend>[0]) => {
      const spend = actual.createChatSessionSpend(input);
      fixture.spends.push(spend);
      return spend;
    },
  };
});

const UNKNOWN = "price unknown for this model";
const roots: string[] = [];
const controllers: ChatTuiController[] = [];
afterEach(async () => {
  for (const controller of controllers.splice(0)) {
    if (controller.shutdown) await controller.shutdown();
    else controller.stop();
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fixture.spends.length = 0;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fresh() {
  const root = mkdtempSync(path.join(tmpdir(), "omega-fsent-"));
  roots.push(root);
  const workspace = path.join(root, "project");
  const home = path.join(root, "home");
  mkdirSync(workspace);
  mkdirSync(home);
  execFileSync("git", ["-C", workspace, "init", "--quiet"], { stdio: "ignore" });
  execFileSync("git", ["-C", workspace, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "--allow-empty", "--quiet", "-m", "fixture"], { stdio: "ignore" });
  const env = {
    HOME: home, OMEGA_HOME: home, OMEGA_BRAIN_DIR: path.join(home, "brain"),
    PATH: process.env.PATH ?? "", NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1", OMEGA_MODELS_DEV_REFRESH: "0",
  };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  vi.stubGlobal("fetch", async () => { throw new Error("FSENT fixture refuses network"); });
  return { workspace, env };
}

function providerFixture() {
  let leads = 0;
  const provider: ModelProvider = {
    id: "fixture", supports: ["text"],
    async generate(request) {
      if (JSON.stringify(request.messages).includes("VERDICT:")) {
        return { content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}' };
      }
      leads += 1;
      const spend = fixture.spends.at(-1);
      if (spend === undefined) throw new Error("surface did not initialize its session accumulator");
      spend.add({ inputTokens: 7, outputTokens: 3 });
      return { content: `Hello ${leads}.`, usage: { inputTokens: 11, outputTokens: 2, totalTokens: 13 } };
    },
  };
  return { provider, leads: () => leads };
}

async function runLine(workspace: string, env: NodeJS.ProcessEnv, provider: ModelProvider): Promise<string> {
  const chunks: string[] = [];
  const code = await chatCommand(["--model", "fixture", "--session", "fsent", "--cost-budget-usd", "1"], {
    provider, workspace, env, isTty: false,
    memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore(), sleep: async () => {},
    stdout: { write: (chunk: string) => { chunks.push(chunk); return true; } },
    stdin: (async function* () { yield "/route direct"; yield "Say hello."; yield "Say hello again."; yield "/exit"; })(),
  });
  expect(code).toBe(0);
  return chunks.join("");
}

async function runTui(workspaceRoot: string, env: NodeJS.ProcessEnv, provider: ModelProvider): Promise<string> {
  const messages: TuiMessage[] = [];
  const statuses: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (message) => messages.push(message), onStatus: (status) => statuses.push(status),
    onStreamDelta: () => {}, onStreamEnd: () => {}, onTool: () => {}, onThinking: () => {},
    onApproval: () => {}, onModelOptions: () => {}, onSocietyTree: () => {}, onExit: () => {},
  };
  const controller = createLiveTuiController({
    io: { provider, env, workspace: workspaceRoot, memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore() },
    workspaceRoot,
    args: ["--model", "fixture", "--brain-dir", env.OMEGA_BRAIN_DIR!, "--no-society-auto", "--cost-budget-usd", "1"],
  });
  controllers.push(controller);
  await controller.start(handlers);
  controller.setWorkflowMode?.("direct");
  for (const text of ["Say hello.", "Say hello again."]) {
    const before = statuses.filter((status) => status.settledTurn === true).length;
    controller.submit(text);
    await vi.waitFor(() => expect(statuses.filter((status) => status.settledTurn === true).length).toBeGreaterThan(before), { timeout: 30_000 });
  }
  return messages.filter((message) => message.role === "system").map((message) => message.text).join("\n");
}

const cases = [
  { name: "priced side / unpriced lead", sidePriced: true, leadPriced: false },
  { name: "unpriced side / priced lead", sidePriced: false, leadPriced: true },
  { name: "all priced", sidePriced: true, leadPriced: true },
  { name: "wholly unpriced", sidePriced: false, leadPriced: false },
];
for (const [surface, run] of [["line", runLine], ["live TUI", runTui]] as const) {
  describe(`FSENT ${surface}: settlement reaches the real sentinel and user notice`, () => {
    it.each(cases)("$name: known spend counted once, unpriced notice once per reason", async (variant) => {
      fixture.sidePriced = variant.sidePriced;
      fixture.leadPriced = variant.leadPriced;
      const { workspace, env } = fresh();
      const model = providerFixture();
      // A call-through spy: no status or signal is manufactured at the sentinel boundary.
      const observed = vi.spyOn(ChatSentinel.prototype, "observe");
      const text = await run(workspace, env, model.provider);
      expect(model.leads()).toBe(2);
      expect(observed).toHaveBeenCalledTimes(2);
      expect(fixture.spends).toHaveLength(1);
      const dollars = (variant.sidePriced ? 0.00177 : 0) + (variant.leadPriced ? 0.0023 : 0);
      const unpriced = !variant.sidePriced || !variant.leadPriced;
      for (const [index, call] of observed.mock.calls.entries()) {
        expect(call[0].tokens).toBe(23);
        if (dollars > 0) expect(call[0].costUsd).toBeCloseTo(dollars, 12);
        else expect(call[0].costUsd).toBeUndefined();
        expect(call[0].costUnpricedReason).toBe(unpriced ? UNKNOWN : undefined);
        const result = observed.mock.results[index]!;
        expect(result.type).toBe("return");
        const status = result.value as ReturnType<ChatSentinel["observe"]>;
        expect(status.totalCostUsd).toBeCloseTo(dollars * (index + 1), 12);
        expect(status.totalTokens).toBe(23 * (index + 1));
        expect(status.costBudgetNotice).toBe(unpriced && index === 0 ? costBudgetUncountedNotice(UNKNOWN) : undefined);
      }
      expect(fixture.spends[0]!.cost.usd).toBeCloseTo(dollars * 2, 12);
      expect(fixture.spends[0]!.takePending()).toBeUndefined();
      const notices = text.split(costBudgetUncountedNotice(UNKNOWN)).length - 1;
      expect(notices).toBe(unpriced ? 1 : 0);
    }, 90_000);
  });
}

it("leaves the total cost out of the ATIF trajectory when only the side call could be priced", async () => {
  fixture.sidePriced = true;
  fixture.leadPriced = false;
  const { workspace, env } = fresh();
  const atifPath = path.join(workspace, "..", "trajectory.json");
  await runLine(workspace, { ...env, OMEGA_ATIF_PATH: atifPath }, providerFixture().provider);
  const metrics = JSON.parse(readFileSync(atifPath, "utf8")).final_metrics;
  expect(metrics.total_prompt_tokens).toBe(22);
  expect(metrics).not.toHaveProperty("total_cost_usd");
}, 90_000);
