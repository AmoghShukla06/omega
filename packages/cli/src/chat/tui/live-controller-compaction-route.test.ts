/**
 * A compaction fast tier (`compaction.fastModel` in models.json) sends the summary to a second model. That call is a
 * live model call like any other: it takes the session's held-secret admission gate.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/core";
import { registerHeldSecretValues } from "../../connect/known-secret-values.js";
import { resetModelRegistryCache } from "../../connect/model-registry-overlay.js";
import { ChatHardBudgetExceededError } from "../hard-budget.js";
import { setManagedSettingsSystemPathForTests } from "../managed-settings.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";
import { createLiveTuiController } from "./live-controller.js";

function collector(): {
  handlers: TuiEventHandlers;
  messages: TuiMessage[];
  status: Partial<TuiStatus>[];
} {
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (m) => messages.push(m),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (s) => status.push(s),
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
  return { handlers, messages, status };
}

const started: { controller: ChatTuiController; root: string }[] = [];

/** Usage a turn reports to push the context past the automatic fold's 90%. */
const HIGH_PRESSURE = 100_000_000;

async function createController(
  overlayModels: readonly object[] = [],
  chat: { readonly backend: string; readonly model: string; readonly fast: string } = {
    backend: "route-local",
    model: "route-local-model",
    fast: "route-local-fast",
  },
) {
  const root = await mkdtemp(path.join(tmpdir(), "omega-tui-compaction-route-"));
  const workspaceRoot = path.join(root, "ws");
  const home = path.join(root, "omega-home");
  execFileSync("mkdir", ["-p", workspaceRoot]);
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  await mkdir(home, { recursive: true });
  await writeFile(
    path.join(home, "models.json"),
    `${JSON.stringify({ compaction: { fastModel: chat.fast }, ...(overlayModels.length > 0 ? { models: overlayModels } : {}) })}\n`,
  );
  const providersFile = path.join(root, "providers.json");
  await writeFile(
    providersFile,
    `${JSON.stringify({
      providers: [
        {
          id: "route-local",
          label: "Route Local",
          kind: "openai-compatible",
          baseUrl: "https://route-local.test/v1",
          apiKeyEnv: "ROUTE_LOCAL_KEY",
          defaultModel: "route-local-model",
          models: ["route-local-model", "route-local-fast"],
        },
      ],
    })}\n`,
  );
  vi.stubEnv("OMEGA_HOME", home);
  resetModelRegistryCache();
  const models: string[] = [];
  /** The models asked to write a summary, and what the next calls do. */
  const summaries: string[] = [];
  const billed: { readonly model: string; readonly input: number }[] = [];
  const route = {
    promptTokens: 12,
    summaryTokens: 12,
    fast: async (_signal?: AbortSignal): Promise<Response | string> =>
      "Summary of the earlier harbour notes.",
  };
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const body = String(init?.body ?? "{}");
    const model = String((JSON.parse(body) as { model?: unknown }).model);
    models.push(model);
    const summary = body.includes("Summarize the conversation so far");
    if (summary) summaries.push(model);
    const content =
      model === chat.fast
        ? await route.fast(init?.signal ?? undefined)
        : summary
          ? "Main summary of the harbour notes."
          : "ok";
    if (typeof content !== "string") return content;
    const usage = {
      prompt_tokens: summary ? route.summaryTokens : route.promptTokens,
      completion_tokens: 4,
    };
    billed.push({ model, input: usage.prompt_tokens });
    if ((JSON.parse(body) as { stream?: unknown }).stream !== true) {
      return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }], usage });
    }
    const chunk = { choices: [{ index: 0, delta: { content }, finish_reason: "stop" }], usage };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;
  // A built-in vendor's startup provider reads the global fetch.
  vi.stubGlobal("fetch", fetchImpl);
  const c = collector();
  const controller = createLiveTuiController({
    io: {
      memory: new InMemoryMemoryStore(),
      workspace: workspaceRoot,
      fetch: fetchImpl,
      env: {
        ...process.env,
        OMEGA_HOME: home,
        OMEGA_PROVIDERS_FILE: providersFile,
        ROUTE_LOCAL_KEY: "route-local-test-key",
        OPENROUTER_API_KEY: "test-key",
      } as NodeJS.ProcessEnv,
    },
    args: ["--backend", chat.backend, "--model", chat.model, "--no-society-auto", "--lean"],
    workspaceRoot,
  });
  started.push({ controller, root });
  await controller.start(c.handlers);
  // One turn, padded past the floor so /compact --keep 0 makes its summary call.
  controller.submit(
    `remember the word PELICAN ${"synthetic harbour note for the fold ".repeat(24)}`,
  );
  await vi.waitFor(
    () =>
      expect(
        c.status.some((s) => s.settledTurn === true),
        c.messages.map((m) => m.text).join("\n"),
      ).toBe(true),
    { timeout: 20_000 },
  );
  return { controller, c, models, summaries, billed, route, root };
}

async function compact(
  controller: ChatTuiController,
  c: ReturnType<typeof collector>,
): Promise<string> {
  const floor = c.messages.length;
  controller.dispatchSlash!("/compact --keep 0");
  await vi.waitFor(
    () => expect(c.messages.slice(floor).some((m) => /compact/u.test(m.text))).toBe(true),
    { timeout: 20_000 },
  );
  await vi.waitFor(() => expect(c.status.at(-1)?.busy).not.toBe(true), { timeout: 20_000 });
  return c.messages
    .slice(floor)
    .map((m) => m.text)
    .join("\n");
}

/** Let the automatic fold run: two more turns, the last one reporting a nearly full context. */
async function foldAutomatically({
  controller,
  c,
  route,
}: Awaited<ReturnType<typeof createController>>): Promise<string> {
  const settled = () => c.status.filter((s) => s.settledTurn === true).length;
  const floor = c.messages.length;
  for (const promptTokens of [12, 12, HIGH_PRESSURE]) {
    const before = settled();
    route.promptTokens = promptTokens;
    controller.submit("and one more harbour note");
    await vi.waitFor(() => expect(settled()).toBeGreaterThan(before), { timeout: 20_000 });
  }
  await vi.waitFor(() => expect(c.status.at(-1)?.busy).not.toBe(true), { timeout: 20_000 });
  return c.messages
    .slice(floor)
    .map((m) => m.text)
    .join("\n");
}

afterEach(async () => {
  setManagedSettingsSystemPathForTests(undefined);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetModelRegistryCache();
  while (started.length > 0) {
    const entry = started.pop()!;
    if (entry.controller.shutdown !== undefined) await entry.controller.shutdown();
    else entry.controller.stop();
    await rm(entry.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

describe("/compact on a configured fast tier", () => {
  it.each(["/compact", "the automatic fold"])(
    "%s counts the fast model's call in /cost at the fast model's price",
    async (how) => {
      // $0.15 in and $0.60 out a million for the chat's model, $3 and $15 for the fast one.
      const session = await createController([], {
        backend: "openrouter",
        model: "openai/gpt-4o-mini",
        fast: "anthropic/claude-sonnet-4.5",
      });
      session.route.summaryTokens = 10_000;
      const out =
        how === "/compact"
          ? await compact(session.controller, session.c)
          : await foldAutomatically(session);
      expect(session.summaries, out).toEqual(["anthropic/claude-sonnet-4.5"]);
      const floor = session.c.messages.length;
      session.controller.dispatchSlash!("/cost --json");
      let cost: { inputTokens: number; outputTokens: number; usd: number } | undefined;
      await vi.waitFor(() => {
        const text = session.c.messages
          .slice(floor)
          .map((m) => m.text)
          .find((t) => t.includes("omega-chat-cost"))!;
        cost = (
          JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as {
            cost: typeof cost;
          }
        ).cost;
      });
      const billed = session.billed;
      expect(new Set(billed.map((call) => call.model)).size).toBe(2);
      expect(cost).toMatchObject({
        inputTokens: billed.reduce((sum, call) => sum + call.input, 0),
        outputTokens: billed.length * 4,
      });
      const usd = billed.reduce(
        (sum, call) =>
          sum +
          (call.model === "openai/gpt-4o-mini"
            ? call.input * 0.15 + 4 * 0.6
            : call.input * 3 + 4 * 15) /
            1_000_000,
        0,
      );
      expect(usd).toBeGreaterThan(0.03);
      expect(cost!.usd).toBeCloseTo(usd, 3);
    },
    120_000,
  );

  it("sends the summary to the fast model", async () => {
    const { controller, c, models } = await createController();
    const turnCalls = models.length;
    const out = await compact(controller, c);
    expect(models.slice(turnCalls), out).toContain("route-local-fast");
  }, 120_000);

  it("folds on the active model when the fast model's window cannot hold the summary request", async () => {
    const { controller, c, models } = await createController([
      { id: "route-local-fast", provider: "route-local", contextWindow: 400 },
    ]);
    const turnCalls = models.length;
    const out = await compact(controller, c);
    expect(out).not.toMatch(/exceed the estimated model window/u);
    expect(models.slice(turnCalls), out).toEqual(["route-local-model"]);
  }, 120_000);

  describe.each(["/compact", "the automatic fold"])("%s", (how) => {
    const fold = async (session: Awaited<ReturnType<typeof createController>>) =>
      how === "/compact"
        ? await compact(session.controller, session.c)
        : await foldAutomatically(session);

    it("asks the fast model when the managed policy allows it", async () => {
      const session = await createController();
      const policy = path.join(session.root, "managed-settings.json");
      await writeFile(policy, JSON.stringify({ models: { allowlist: ["route-local/*"] } }));
      setManagedSettingsSystemPathForTests(policy);
      const out = await fold(session);
      expect(session.summaries, out).toEqual(["route-local-fast"]);
      expect(out).not.toContain("was not used");
    }, 120_000);

    it.each([
      ["a denied model", JSON.stringify({ models: { denylist: ["route-local-fast"] } })],
      ["a denied vendor/model", JSON.stringify({ models: { denylist: ["route-local/*-fast"] } })],
      [
        "a model off the allowlist",
        JSON.stringify({ models: { allowlist: ["route-local-model"] } }),
      ],
      ["any model when the settings are unreadable", "{ not json"],
    ])(
      "never sends the conversation to %s, and says so",
      async (_name, settings) => {
        const session = await createController();
        const policy = path.join(session.root, "managed-settings.json");
        await writeFile(policy, settings);
        setManagedSettingsSystemPathForTests(policy);
        const out = await fold(session);
        expect(session.models, out).not.toContain("route-local-fast");
        expect(session.summaries, out).toEqual(["route-local-model"]);
        expect(out).toMatch(
          /Fast model route-local-fast was not used: .*(?:managed policy|managed settings failed closed)/u,
        );
        expect(out).toContain("folded");
      },
      120_000,
    );

    it.each([
      [
        "fails",
        async () => Response.json({ error: { message: "no such model" } }, { status: 404 }),
      ],
      ["returns nothing", async () => ""],
    ])(
      "asks the active model once when the fast model %s",
      async (_name, fast) => {
        const session = await createController();
        session.route.fast = fast;
        const out = await fold(session);
        expect(session.summaries, out).toEqual(["route-local-fast", "route-local-model"]);
        expect(out).toContain("Fast model route-local-fast was not used");
        expect(out).toContain("folded");
      },
      120_000,
    );

    it("asks no second model when the spend cap refuses the fast model's call", async () => {
      const session = await createController();
      session.route.fast = async () => {
        throw new ChatHardBudgetExceededError(1, 1);
      };
      await fold(session);
      expect(session.summaries).toEqual(["route-local-fast"]);
    }, 120_000);

    it("asks no second model after the user stops the fold", async () => {
      const session = await createController();
      session.route.fast = (signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
        });
      const running = fold(session);
      await vi.waitFor(() => expect(session.summaries).toEqual(["route-local-fast"]), {
        timeout: 60_000,
      });
      session.controller.interrupt();
      await running.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(session.summaries).toEqual(["route-local-fast"]);
    }, 120_000);
  });

  it("first-run setup binds no model the managed policy denies", async () => {
    const { controller, root } = await createController();
    const policy = path.join(root, "managed-settings.json");
    await writeFile(policy, JSON.stringify({ models: { denylist: ["route-local-model"] } }));
    setManagedSettingsSystemPathForTests(policy);
    expect(await controller.completeOnboarding!("route-local")).toEqual({
      ok: false,
      reason: 'Model "route-local-model" is blocked by managed policy (models.denylist).',
    });
    setManagedSettingsSystemPathForTests(undefined);
    expect(await controller.completeOnboarding!("route-local")).toMatchObject({ ok: true });
  }, 120_000);

  // Last: the held-secret refusal is a process-lifetime latch.
  it("never reaches the fast model once held-secret admission is refused", async () => {
    const { controller, c, models } = await createController();
    const turnCalls = models.length;
    try {
      registerHeldSecretValues([42 as unknown as string]);
    } catch {
      /* the real latch */
    }
    await compact(controller, c);
    expect(models.slice(turnCalls)).toEqual([]);
  }, 120_000);
});
