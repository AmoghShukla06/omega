import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as core from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioClientError } from "@omega/studio-protocol";
import { StudioSessionKeys } from "../keys/session-keys.js";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioRunModelOf } from "./run-model.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const DEFAULT = "support-function-deterministic";
const ALTERNATIVE = "registered:alternative";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function serve(options: { sessionKeys?: StudioSessionKeys } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-run-model-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project, modules } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const app = modules.get("support")!.app as core.OmegaApp;
  const alternative = functionModel({ id: ALTERNATIVE, stream: true, respond: () => ({ content: "Alternative reply" }) });
  app.runtime.providers.register(alternative);
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const token = "studio_run_model_test_000000000000000000000";
  const server = await startStudioServer({ project, devStore: store, token, ...(options.sessionKeys ? { sessionKeys: options.sessionKeys } : {}) });
  cleanups.push(() => store.close(), () => server.close());
  return { api: new StudioClient({ baseUrl: server.url, token }), store, alternative, app };
}

async function accepted<T>(promise: Promise<T>): Promise<T> {
  await expect(promise).resolves.toBeDefined();
  return promise;
}

async function refusal(promise: Promise<unknown>) {
  const error: unknown = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(StudioClientError);
  return error as StudioClientError;
}

it("(9) projects the same run model fields it validates", () => {
  const reads = { requested: 0, effective: 0, source: 0 };
  const model = {
    get requested() { return ++reads.requested === 1 ? ALTERNATIVE : null; },
    get effective() { return ++reads.effective === 1 ? ALTERNATIVE : null; },
    get source() { return ++reads.source === 1 ? "run" : "invalid"; }
  };
  expect(studioRunModelOf(model)).toEqual({ requested: ALTERNATIVE, effective: ALTERNATIVE, source: "run" });
  expect(reads).toEqual({ requested: 1, effective: 1, source: 1 });
});

describe("Studio run model selection", { timeout: 30_000 }, () => {
  it("a registered alternative runs on that provider, beats a preset and records source run without mutating the agent", async () => {
    const { api, store, alternative, app } = await serve();
    const preset = await api.createPreset("support", { name: "Original model", config: { model: DEFAULT } });
    const request = { entry: "support", input: "hello", model: ALTERNATIVE, preset: { id: preset.id } };
    const run = await accepted(api.run(request));
    expect(run).toMatchObject({ status: "succeeded", output: "Alternative reply", model: { requested: ALTERNATIVE, effective: ALTERNATIVE, source: "run" } });
    expect(alternative.calls).toBe(1);
    expect(app.getAgent("support").model).toBe(DEFAULT);
    expect(store.index.get(run.id)?.input.metadata?.studioModel).toMatchObject({ requested: ALTERNATIVE, effective: ALTERNATIVE, source: "run" });
    expect(await api.getRun(run.id)).toMatchObject({ model: { requested: ALTERNATIVE, effective: ALTERNATIVE, source: "run" } });
  });

  it("unknown model returns model_unknown before creating or queueing a run", async () => {
    const { api } = await serve();
    const thread = await api.createThread({ entryId: "support" });
    const request = { input: "hello", model: "missing:model", afterSeconds: 3600 };
    const error = await refusal(api.runOnThread(thread.id, request));
    expect([error.status, error.code, error.details]).toEqual([400, "model_unknown", expect.objectContaining({ field: "model", model: "missing:model" })]);
    expect((await api.getThread(thread.id)).runCount).toBe(0);
  });

  it("unknown model cannot interrupt an already queued run", async () => {
    const { api } = await serve();
    const thread = await api.createThread({ entryId: "support" });
    const waiting = await api.runOnThread(thread.id, { input: "first", afterSeconds: 3600 }, { background: true });
    const request = { input: "second", model: "missing:model", multitaskStrategy: "interrupt" as const };
    const error = await refusal(api.runOnThread(thread.id, request));
    expect([error.status, error.code]).toEqual([400, "model_unknown"]);
    expect((await api.getRun(waiting.id)).status).toBe("queued");
    expect((await api.getThread(thread.id)).runCount).toBe(1);
  });

  it("a preset model still applies without a request model and records source preset", async () => {
    const { api, alternative } = await serve();
    await api.createPreset("support", { name: "Alternative default", config: { model: ALTERNATIVE }, default: true });
    const run = await api.run({ entry: "support", input: "hello" });
    expect(run).toMatchObject({ status: "succeeded", output: "Alternative reply", model: { effective: ALTERNATIVE, source: "preset" } });
    expect(alternative.calls).toBe(1);
  });

  it("no model uses the agent model and records source agent", async () => {
    const { api } = await serve();
    expect(await api.run({ entry: "support", input: "hello" })).toMatchObject({
      status: "succeeded", model: { effective: DEFAULT, source: "agent" }
    });
  });

  it("chat send edit and retry forward the model to execution", async () => {
    const { api, store, alternative } = await serve();
    const thread = await api.createThread({ entryId: "support" });
    const request = { message: "hello", model: ALTERNATIVE };
    const sent = await accepted(api.sendChatMessage(thread.id, request));
    expect(sent).toMatchObject({ output: "Alternative reply", model: { effective: ALTERNATIVE, source: "run" } });
    const input = store.index.get(sent.id)!.input.input as { chat: { turn: string } };
    const edited = await api.editChatMessage(thread.id, input.chat.turn, request);
    const retried = await api.retryChatReply(thread.id, edited.id, {}, { ...{ model: ALTERNATIVE } });
    for (const run of [edited, retried]) expect(run).toMatchObject({ output: "Alternative reply", model: { effective: ALTERNATIVE, source: "run" } });
    expect(alternative.calls).toBe(3);
  });

  it("an unavailable configured model returns 422 before creating a run", async () => {
    const { api } = await serve();
    const configured = core.configuredModels;
    vi.spyOn(core, "configuredModels").mockImplementation((registry) => configured(registry).map((model) =>
      model.id === ALTERNATIVE ? { ...model, available: false, reason: "provider_unavailable" as const } : model));
    const thread = await api.createThread({ entryId: "support" });
    const request = { input: "hello", model: ALTERNATIVE };
    const error = await refusal(api.runOnThread(thread.id, request));
    expect([error.status, error.code, error.details]).toEqual([422, "model_unavailable", expect.objectContaining({ field: "model", model: ALTERNATIVE, reason: "provider_unavailable" })]);
    expect((await api.getThread(thread.id)).runCount).toBe(0);
  });

  it("multi-agent entries refuse a top-level model with actionable invalid_run", async () => {
    const { api } = await serve();
    const request = { entry: "team", input: "hello", model: "team-function-deterministic" };
    const error = await refusal(api.run(request));
    expect([error.status, error.code]).toEqual([400, "invalid_run"]);
    expect(error.message).toContain("model needs a single changeable agent; use a preset with nodes");
    expect((await api.listRuns()).runs).toHaveLength(0);
  });

  it("queued runs expose their frozen selection immediately", async () => {
    const { api, store } = await serve();
    const request = { entry: "support", input: "hello", model: ALTERNATIVE, afterSeconds: 3600 };
    const run = await accepted(api.run(request, { background: true }));
    expect(run).toMatchObject({ status: "queued", model: { requested: ALTERNATIVE, effective: ALTERNATIVE, source: "run" } });
    expect(store.index.get(run.id)?.input.metadata?.studioModel).toMatchObject({ effective: ALTERNATIVE, source: "run" });
  });

  it("run again preserves an explicit model without replaying reserved metadata", async () => {
    const { api, alternative } = await serve();
    const request = { entry: "support", input: "hello", model: ALTERNATIVE };
    const first = await accepted(api.run(request));
    const again = await api.rerun(first.id);
    expect(again).toMatchObject({ status: "succeeded", output: "Alternative reply", model: { requested: ALTERNATIVE, effective: ALTERNATIVE, source: "run" } });
    expect(alternative.calls).toBe(2);
  });

  it("client metadata cannot forge the server's model selection", async () => {
    const { api } = await serve();
    const error = await refusal(api.run({ entry: "support", input: "hello", metadata: { studioModel: { effective: ALTERNATIVE, source: "run", agentId: "support" } } }));
    expect([error.status, error.code]).toEqual([400, "invalid_run"]);
  });

  it("switching an echo entry's thread to an unregistered vendor:model uses assertStudioModel's echo branch and lazily registers the provider in executor.ts", async () => {
    const VENDOR_MODEL = "openrouter:openai/gpt-4o-mini";
    const TEST_ENV_KEY = "test-placeholder-openrouter-key-1553";
    // First prove that without a vendor key, assertStudioModel refuses the unregistered vendor:model.
    {
      const { api, app } = await serve({ sessionKeys: new StudioSessionKeys({ env: {}, oneKeyRoute: false }) });
      app.runtime.providers.register(
        functionModel({ id: "echo", stream: true, respond: (req) => ({ content: `Echo: ${String(req.messages.at(-1)?.content ?? "")}` }) })
      );
      const agent = app.getAgent("support");
      const prevModel = agent.model;
      (agent as { model: string }).model = "echo";
      try {
        expect(app.runtime.providers.has(VENDOR_MODEL)).toBe(false);
        const thread = await api.createThread({ entryId: "support" });
        const refused = await refusal(api.updateThread(thread.id, { model: VENDOR_MODEL }));
        expect([refused.status, refused.code]).toEqual([400, "model_unknown"]);
      } finally {
        (agent as { model: string }).model = prevModel;
      }
    }

    // Now supply a real StudioSessionKeys backed by env OPENROUTER_API_KEY, WITHOUT pre-registering VENDOR_MODEL.
    vi.stubEnv("OPENROUTER_API_KEY", TEST_ENV_KEY);
    cleanups.push(() => vi.unstubAllEnvs());
    const originalFetch = globalThis.fetch.bind(globalThis);
    let vendorFetchCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("openrouter.ai")) {
        vendorFetchCalls += 1;
        const bodyText = typeof init?.body === "string" ? init.body : "";
        const wantsStream = bodyText.includes('"stream":true');
        if (wantsStream) {
          const sse = [
            `data: ${JSON.stringify({ id: "chatcmpl-1553", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "REAL_VENDOR_TURN_OK" }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ id: "chatcmpl-1553", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
            "data: [DONE]\n\n"
          ].join("");
          return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        return new Response(JSON.stringify({
          id: "chatcmpl-1553",
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: "REAL_VENDOR_TURN_OK" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 }
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return originalFetch(input, init);
    });

    const { api, store, app } = await serve({
      sessionKeys: new StudioSessionKeys({ env: { OPENROUTER_API_KEY: TEST_ENV_KEY }, oneKeyRoute: false })
    });
    app.runtime.providers.register(
      functionModel({ id: "echo", stream: true, respond: (req) => ({ content: `Echo: ${String(req.messages.at(-1)?.content ?? "")}` }) })
    );
    const agent = app.getAgent("support");
    const prevModel = agent.model;
    (agent as { model: string }).model = "echo";
    try {
      // Vendor provider MUST NOT be pre-registered before the switch or run.
      expect(app.runtime.providers.has(VENDOR_MODEL)).toBe(false);

      const thread = await api.createThread({ entryId: "support" });
      const echoTurn = await accepted(api.runOnThread(thread.id, { input: "ping" }));
      expect(String(echoTurn.output)).toContain("Echo:");
      expect(app.runtime.providers.has(VENDOR_MODEL)).toBe(false);

      // Switch thread model via PATCH /studio/v1/threads/:id; assertStudioModel takes the echo + sessionKeys branch.
      await api.updateThread(thread.id, { model: VENDOR_MODEL });
      const fetched = await api.getThread(thread.id);
      expect((fetched as { model?: string }).model).toBe(VENDOR_MODEL);
      expect(app.runtime.providers.has(VENDOR_MODEL)).toBe(false);

      // Executing the next turn freezes metadata.studioModel.effective and lazily registers VENDOR_MODEL in executor.ts.
      const realTurn = await accepted(api.runOnThread(thread.id, { input: "say hello for real" }));
      expect(realTurn.status).toBe("succeeded");
      expect(realTurn.output).toBe("REAL_VENDOR_TURN_OK");
      expect(realTurn.model).toMatchObject({ effective: VENDOR_MODEL, source: "thread" });
      expect(store.index.get(realTurn.id)?.input.metadata?.studioModel).toMatchObject({
        effective: VENDOR_MODEL,
        source: "thread"
      });
      expect(app.runtime.providers.has(VENDOR_MODEL)).toBe(true);
      expect(vendorFetchCalls).toBe(1);
    } finally {
      (agent as { model: string }).model = prevModel;
    }
  });
});
