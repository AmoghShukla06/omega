// The four samples (packages/studio/samples/support-desk, STUDIO-10X §6.2.1) as Studio loads them, with no model
// key: every entry loads ready and runnable, none is a test-fixture entry, and every agent is written for the house
// model. Without Google credentials a model call fails with one sentence that says what to set (never a stand-in
// answer). The Order router has no model, so it runs here for real: the lanes, the slow-lane wait answered both ways
// (approved goes on to the sync and the result; not approved holds the order), the sync that fails once per order,
// and a map with no warnings and no edge that skips a row. The live answers (P5) are proved by the e2e on vertex:gemini-3.5-flash.
import { mkdtemp, readFile, rm, writeFile as writeTextFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createOmega, InMemoryTraceSink, type ModelProvider, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import { listInterrupts, resolveInterrupt, type StudioRunView } from "@omega/studio-protocol/client";
import { startStudioServer } from "../server.js";
import { StudioSessionKeys } from "../keys/session-keys.js";
import { StudioDevStore } from "../store/dev-store.js";
import { loadStudioProject } from "./entry-loader.js";
import { discoverStudioProject } from "./manifest.js";
import { credentialInUse, HOUSE_MODEL, houseModel, missingCredentials, resolveHouseModelTarget } from "../../samples/support-desk/entries/house-model.ts";
import { findOrder, findOrderInConversation, issueRefund, outboxDir, writeFile, OUTBOX_ENV } from "../../samples/support-desk/entries/support-tools.ts";
import { workflow as supportWorkflow } from "../../samples/support-desk/entries/support.ts";
import { DEFAULT_FAST_LANE_LIMIT, laneFor, SYNC_FAILURE } from "../../samples/support-desk/entries/order-router.ts";

const SAMPLES = fileURLToPath(new URL("../../samples/support-desk", import.meta.url));
const FIXTURE_IDS = ["router", "nested", "team", "guarded", "broken", "slow-steps", "review-gate", "approval-pair", "wait-answer", "checkout", "support-tools"];
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const loadSamples = () => loadStudioProject(discoverStudioProject(SAMPLES), { importModule: (url) => import(url) });
const tools = { sandbox: undefined } as never;

describe("the samples project (support-desk)", () => {
  it("loads Support, Research team, Order router and Draft and review, each ready and runnable, and no fixture entry", async () => {
    const { project } = await loadSamples();
    expect(project.name).toBe("support-desk");
    expect(project.entries.map((entry) => [entry.id, entry.kind, entry.label, entry.loadError?.message ?? null, entry.body?.fixture !== undefined]))
      .toEqual([
        ["support", "workflow", "Support", null, true],
        ["research-team", "team", "Research team", null, true],
        ["order-router", "workflow", "Order router", null, true],
        ["draft-review", "workflow", "Draft and review", null, true]
      ]);
    expect(project.entries.some((entry) => FIXTURE_IDS.includes(entry.id))).toBe(false);
    // Every agent the samples run is written for the house model; the Order router has none.
    const models = project.entries.flatMap((entry) => (entry.body?.agents ?? []).map((agent) => agent.model));
    expect(models.length).toBeGreaterThanOrEqual(5);
    expect(new Set(models)).toEqual(new Set([HOUSE_MODEL]));
    expect(project.entries.find((entry) => entry.id === "order-router")?.body?.agents).toEqual([]);
  });

  it("declares a text input with examples for Support and Research team, and a form for the Order router", async () => {
    const manifest = JSON.parse(await readFile(path.join(SAMPLES, "omega.studio.json"), "utf8")) as { entries: Array<{ id: string; inputSchema: any }> };
    const schema = (id: string) => manifest.entries.find((entry) => entry.id === id)!.inputSchema;
    expect(schema("support").required).toEqual(["message"]);
    expect(schema("support").properties.message.examples[0]).toBe("My order A-1001 never arrived");
    expect(schema("research-team").properties.question.examples).toContain("Should Acme offer free returns?");
    expect(schema("order-router").required).toEqual(["order_id", "amount", "country"]);
  });
});

describe("the house model with no key", () => {
  it("builds nothing at load, and a call says in one sentence what to set; it never answers in its place", async () => {
    let built = 0;
    const model = houseModel({ env: () => ({}), build: () => { built += 1; throw new Error("unreachable"); } });
    expect(model.id).toBe("vertex:gemini-3.5-flash");
    await expect(model.generate({ messages: [{ role: "user", content: "hi" }] } as never)).rejects.toThrow(missingCredentials(HOUSE_MODEL));
    expect(missingCredentials(HOUSE_MODEL)).toContain("ANTHROPIC_API_KEY");
    expect(missingCredentials(HOUSE_MODEL)).toContain("OPENAI_API_KEY");
    expect(missingCredentials(HOUSE_MODEL)).toContain("GOOGLE_API_KEY");
    expect(missingCredentials(HOUSE_MODEL)).toContain("OPENROUTER_API_KEY");
    expect(missingCredentials(HOUSE_MODEL)).toContain("FUTUREAGI_API_KEY");
    expect(missingCredentials(HOUSE_MODEL)).toContain("OMEGA_VERTEX_CREDS or OMEGA_VERTEX_SA or GOOGLE_APPLICATION_CREDENTIALS");
    expect(built).toBe(0);
  });

  it("builds the real provider on the first call once a credential is set, and keeps it", async () => {
    let env: Record<string, string> = {};
    let built = 0;
    const real: ModelProvider = { id: HOUSE_MODEL, supports: ["text"], generate: async () => ({ content: "ok" }) as never };
    const model = houseModel({ env: () => env, build: (spec, seen) => { built += 1; expect([spec, seen.GOOGLE_APPLICATION_CREDENTIALS]).toEqual([HOUSE_MODEL, "/k.json"]); return real; } });
    await expect(model.generate({ messages: [] } as never)).rejects.toThrow("needs model credentials");
    env = { GOOGLE_APPLICATION_CREDENTIALS: "/k.json" };
    await expect(model.generate({ messages: [] } as never)).resolves.toMatchObject({ content: "ok" });
    await model.generate({ messages: [] } as never);
    expect(built).toBe(1);
  });

  it("answers with standard vendor API keys (Anthropic, OpenAI, Google/Gemini, OpenRouter, Future AGI) and OMEGA_SAMPLE_MODEL without Vertex credentials", async () => {
    const cases: ReadonlyArray<readonly [Record<string, string>, string]> = [
      [{ ANTHROPIC_API_KEY: "test-anthropic-key" }, "anthropic:claude-sonnet-4-5"],
      [{ OPENAI_API_KEY: "test-openai-key" }, "openai:gpt-4o-mini"],
      [{ GOOGLE_API_KEY: "test-google-key" }, "google:gemini-3.5-flash-lite"],
      [{ GEMINI_API_KEY: "test-gemini-key" }, "google:gemini-3.5-flash-lite"],
      [{ OPENROUTER_API_KEY: "test-openrouter-key" }, "openrouter:openai/gpt-4o-mini"],
      [{ FUTUREAGI_API_KEY: "test-futureagi-key" }, "openai:gpt-4o-mini"],
      [{ OMEGA_SAMPLE_MODEL: "openrouter:anthropic/claude-sonnet-4.5", OPENROUTER_API_KEY: "test-openrouter-key" }, "openrouter:anthropic/claude-sonnet-4.5"]
    ];
    for (const [env, expectedSpec] of cases) {
      let seenSpec: string | undefined;
      let seenEnv: Readonly<Record<string, string | undefined>> | undefined;
      const model = houseModel({
        env: () => env,
        build: (spec, passedEnv) => {
          seenSpec = spec;
          seenEnv = passedEnv;
          return { id: spec, supports: ["text"], generate: async () => ({ content: `answered:${spec}` }) as never };
        }
      });
      await expect(model.generate({ messages: [{ role: "user", content: "hi" }] } as never)).resolves.toMatchObject({ content: `answered:${expectedSpec}` });
      expect(seenSpec).toBe(expectedSpec);
      if (env.FUTUREAGI_API_KEY !== undefined) {
        expect(seenEnv?.AGENTCC_API_KEY).toBe("test-futureagi-key");
      }
      // credentialInUse never exposes the raw secret value.
      const fingerprint = credentialInUse(env);
      expect(fingerprint).toBeDefined();
      for (const secret of Object.values(env)) {
        if (secret.startsWith("test-")) expect(fingerprint).not.toContain(secret);
      }
    }
    expect(resolveHouseModelTarget({})).toBeUndefined();
  });

  it("model-need reports support-desk entries ready when a standard vendor key is configured in env", async () => {
    const { project } = await loadSamples();
    const dir = await mkdtemp(path.join(tmpdir(), "omega-samples-need-"));
    const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
    const server = await startStudioServer({ project, devStore, sessionKeys: new StudioSessionKeys({ env: { OPENROUTER_API_KEY: "test-openrouter-key" } }) });
    cleanups.push(async () => { await server.close(); devStore.close(); await rm(dir, { recursive: true, force: true }); });
    const client = new StudioClient({ baseUrl: server.url, token: server.token });
    const need = await client.send<{ ready: boolean; model: string | null }>("GET", "/studio/v1/entries/support/model-need");
    expect(need.ready).toBe(true);
  });

  it("AC4: non-Vertex vendor smoke drives POST /studio/v1/runs {entry:'support'} to a succeeded non-empty answer over OpenAI API without Vertex credentials", async () => {
    const seenAuth: string[] = [];
    const seenUrls: string[] = [];
    const seenModels: string[] = [];
    const vendorKey = ["sk", "ref1544", "vendor", "smoke", "12345678"].join("-");
    const reply = "Your order A-1003 (Wool scarf) is currently in transit and expected soon.";

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith("https://api.openai.com/")) {
        return origFetch(input, init);
      }
      seenUrls.push(url);
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      seenAuth.push(headers.get("authorization") ?? "");
      const bodyText = typeof init?.body === "string" ? init.body : "";
      const parsed = bodyText ? (JSON.parse(bodyText) as { model?: string; stream?: boolean }) : {};
      const model = String(parsed.model ?? "gpt-4o-mini");
      seenModels.push(model);
      if (parsed.stream === true) {
        const sse = url.includes("/responses")
          ? `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: reply })}\n\n` +
            `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1544", object: "response", status: "completed", model, output: [{ id: "m1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: reply }] }], usage: { input_tokens: 20, output_tokens: 12, total_tokens: 32 } } })}\n\n`
          : `data: ${JSON.stringify({ id: "cmpl_1544", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ id: "cmpl_1544", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 12, total_tokens: 32 } })}\n\ndata: [DONE]\n\n`;
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (url.includes("/responses")) {
        return Response.json({ id: "resp_1544", object: "response", status: "completed", model, output: [{ id: "m1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: reply }] }], usage: { input_tokens: 20, output_tokens: 12, total_tokens: 32 } });
      }
      return Response.json({ id: "cmpl_1544", object: "chat.completion", model, choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 12, total_tokens: 32 } });
    }) as typeof fetch;

    const savedEnv: Record<string, string | undefined> = {
      GOOGLE_APPLICATION_CREDENTIALS: process.env.GOOGLE_APPLICATION_CREDENTIALS,
      OMEGA_VERTEX_CREDS: process.env.OMEGA_VERTEX_CREDS,
      OMEGA_VERTEX_SA: process.env.OMEGA_VERTEX_SA,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
      GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      FUTUREAGI_API_KEY: process.env.FUTUREAGI_API_KEY,
      AGENTCC_API_KEY: process.env.AGENTCC_API_KEY,
      OMEGA_API_KEY: process.env.OMEGA_API_KEY,
      AGENTCC_BASE_URL: process.env.AGENTCC_BASE_URL,
      OMEGA_GATEWAY_URL: process.env.OMEGA_GATEWAY_URL,
      FUTUREAGI_GATEWAY_URL: process.env.FUTUREAGI_GATEWAY_URL,
      OMEGA_SAMPLE_MODEL: process.env.OMEGA_SAMPLE_MODEL,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY
    };
    for (const k of Object.keys(savedEnv)) delete process.env[k];
    process.env.OPENAI_API_KEY = vendorKey;

    const dir = await mkdtemp(path.join(tmpdir(), "omega-ref1544-smoke-"));
    const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
    const { project } = await loadSamples();
    const server = await startStudioServer({ project, devStore });
    cleanups.push(async () => {
      globalThis.fetch = origFetch;
      await server.close();
      devStore.close();
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await rm(dir, { recursive: true, force: true });
    });

    const client = new StudioClient({ baseUrl: server.url, token: server.token });
    const run = await client.run({ entry: "support", input: { message: "Where is my order A-1003?" } });
    expect(run.status, `run failed: ${JSON.stringify(run.error)} (seenUrls=${JSON.stringify(seenUrls)})`).toBe("succeeded");
    const outputText = typeof run.output === "string" ? run.output : JSON.stringify(run.output);
    expect(outputText).toContain("A-1003");
    expect(seenAuth).toContain(`Bearer ${vendorKey}`);
    expect(seenModels.length).toBeGreaterThan(0);
  }, 20_000);

  // S1 fix round: a key Google refused (GOOGLE_APPLICATION_CREDENTIALS from the shell) built the provider; Add a model
  // then set OMEGA_VERTEX_CREDS for the session, and Retry this step failed again with the same refusal, because the
  // provider built from the refused key was kept. The next call now uses the key the environment names.
  it("a key added after a refused one is used by the next call; the refused one's provider is not kept", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-house-model-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const refused = path.join(dir, "refused.json");
    const added = path.join(dir, "added.json");
    await writeTextFile(refused, "{\"client_email\":\"a\"}");
    await writeTextFile(added, "{\"client_email\":\"b\"}");
    const env: Record<string, string> = { GOOGLE_APPLICATION_CREDENTIALS: refused };
    const builds: string[] = [];
    const model = houseModel({
      env: () => env,
      build: (_spec, seen) => {
        const file = seen.OMEGA_VERTEX_CREDS ?? seen.GOOGLE_APPLICATION_CREDENTIALS ?? "";
        builds.push(path.basename(file));
        return { id: HOUSE_MODEL, supports: ["text"], generate: async () => {
          if (file === refused) throw new Error("vertex token exchange failed: 400 invalid_grant");
          return { content: `answered with ${path.basename(file)}` } as never;
        } };
      }
    });
    await expect(model.generate({ messages: [] } as never)).rejects.toThrow("invalid_grant");
    await expect(model.generate({ messages: [] } as never)).rejects.toThrow("invalid_grant");
    expect(builds).toEqual(["refused.json"]);
    // Add a model: the session variable core reads first.
    env.OMEGA_VERTEX_CREDS = added;
    await expect(model.generate({ messages: [] } as never)).resolves.toMatchObject({ content: "answered with added.json" });
    await model.generate({ messages: [] } as never);
    expect(builds).toEqual(["refused.json", "added.json"]);
    // Forgotten (the session variable removed): the shell's key is used again, as core would read it.
    delete env.OMEGA_VERTEX_CREDS;
    await expect(model.generate({ messages: [] } as never)).rejects.toThrow("invalid_grant");
    expect(builds).toEqual(["refused.json", "added.json", "refused.json"]);
  });

  it("a key file replaced in place, or another project or location, is a new credential; a build that throws keeps nothing", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-house-model-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, "key.json");
    await writeTextFile(file, "{\"client_email\":\"a\"}");
    const env: Record<string, string> = { GOOGLE_APPLICATION_CREDENTIALS: file };
    const first = credentialInUse(env);
    expect(first).toBeDefined();
    expect(first).not.toContain("client_email");
    expect(credentialInUse(env)).toBe(first);
    await writeTextFile(file, "{\"client_email\":\"replaced\"}");
    expect(credentialInUse(env)).not.toBe(first);
    expect(credentialInUse({ ...env, GOOGLE_CLOUD_PROJECT: "other" })).not.toBe(credentialInUse(env));
    expect(credentialInUse({ ...env, GOOGLE_CLOUD_LOCATION: "us-central1" })).not.toBe(credentialInUse(env));
    expect(credentialInUse({})).toBeUndefined();
    // A build that throws (a file that is not a key) keeps nothing: the next call builds again and says why again.
    let builds = 0;
    const model = houseModel({ env: () => env, build: () => { builds += 1; throw new Error("not a service-account key"); } });
    await expect(model.generate({ messages: [] } as never)).rejects.toThrow("not a service-account key");
    await expect(model.generate({ messages: [] } as never)).rejects.toThrow("not a service-account key");
    expect(builds).toBe(2);
  });
});

describe("Support's tools (sample data)", () => {
  it("finds the order a message names, in either spelling, and says what is missing otherwise", () => {
    expect(findOrder("My order A-1001 never arrived")).toMatchObject({ found: true, order: { orderId: "A-1001", status: "lost in transit" } });
    expect(findOrder("order a1002 is broken")).toMatchObject({ found: true, order: { orderId: "A-1002" } });
    expect(findOrder("where is my parcel?")).toEqual({ found: false, reason: "The message names no order id (they look like A-1001)." });
    expect(findOrder("order B-9999")).toEqual({ found: false, reason: "There is no order B-9999." });
  });

  it("finds the order a later message means from the conversation's earlier messages, newest first", () => {
    const earlier = [
      { role: "user", content: "Where is my order A-1003?" }, { role: "assistant", content: "Order A-1003 is in transit." },
      { role: "user", content: "My order A-1001 never arrived" }, { role: "assistant", content: "Sorry: order A-1001 was lost in transit." }
    ];
    expect(findOrderInConversation("Can you refund it instead?", earlier)).toMatchObject({ found: true, order: { orderId: "A-1001" } });
    // The message's own order wins; an id the message names but the shop lacks is said, never swapped for an earlier one.
    expect(findOrderInConversation("And A-1002?", earlier)).toMatchObject({ found: true, order: { orderId: "A-1002" } });
    expect(findOrderInConversation("What about B-9999?", earlier)).toEqual({ found: false, reason: "There is no order B-9999." });
    expect(findOrderInConversation("Can you refund it instead?", null)).toEqual({ found: false, reason: "The message names no order id (they look like A-1001)." });
    expect(findOrderInConversation("Can you refund it instead?", [])).toMatchObject({ found: false });
  });

  it("chats: a turn sent with the conversation's earlier messages looks up the order they named, and both agents read them", async () => {
    const seen: Array<{ readonly agent: string; readonly user: string }> = [];
    const userText = (request: ModelRequest) => request.messages.filter((message) => message.role === "user").map((message) => String(message.content)).join("\n");
    const house = functionModel({
      id: "vertex:gemini-3.5-flash",
      respond: (request) => {
        seen.push({ agent: request.agent.id, user: userText(request) });
        return request.agent.id === "draft-reply" ? '{"route":"answer","reason":"Order A-1001 was lost in transit."}' : "Order A-1001 was lost; a teammate will follow up.";
      }
    });
    const app = createOmega({ providers: [house], trace: new InMemoryTraceSink() });
    const history = [{ role: "user", content: "My order A-1001 never arrived" }, { role: "assistant", content: "I'm sorry: order A-1001 was lost in transit." }];
    const second = await app.runWorkflow(supportWorkflow, { message: "Can you refund it instead?", messages: history });
    expect(second.status).toBe("succeeded");
    const lookup = second.steps.find((step) => step.nodeId === "lookup");
    expect(JSON.stringify(lookup?.output)).toContain('"orderId":"A-1001"');
    expect(seen.map((call) => call.agent)).toEqual(["draft-reply", "write-reply"]);
    for (const call of seen) {
      expect(call.user).toContain("Can you refund it instead?");
      expect(call.user).toContain("My order A-1001 never arrived");
    }
    // A first message has no earlier messages: the lookup reads the message alone, and says what it lacks.
    seen.length = 0;
    const first = await app.runWorkflow(supportWorkflow, { message: "Can you refund it instead?" });
    expect(first.status).toBe("succeeded");
    expect(JSON.stringify(first.steps.find((step) => step.nodeId === "lookup")?.output)).toContain("names no order id");
    expect(seen[0]!.user).not.toContain("never arrived");
    expect(seen[0]!.user).toContain("empty on a first message):\n\n\nOrder lookup:");
  });

  it("issue_refund's fields are titled apart from the decision card's own \"Reason (required to reject)\"", () => {
    const properties = (issueRefund.inputSchema as { properties: Record<string, { title?: string }> }).properties;
    expect(Object.fromEntries(Object.entries(properties).map(([name, property]) => [name, property.title])))
      .toEqual({ orderId: "Order", amount: "Amount (USD)", reason: "Refund reason" });
  });

  it("issue_refund refuses what the policy does not allow; write_file writes only .txt notes into the outbox", async () => {
    const outbox = await mkdtemp(path.join(tmpdir(), "omega-samples-outbox-"));
    const before = process.env[OUTBOX_ENV];
    process.env[OUTBOX_ENV] = outbox;
    cleanups.push(async () => { if (before === undefined) delete process.env[OUTBOX_ENV]; else process.env[OUTBOX_ENV] = before; await rm(outbox, { recursive: true, force: true }); });
    expect(outboxDir()).toBe(outbox);
    await expect(issueRefund.execute({ orderId: "A-1003", amount: 25, reason: "late" }, tools)).rejects.toThrow("in transit; the policy allows no refund");
    await expect(issueRefund.execute({ orderId: "A-1001", amount: 120, reason: "lost" }, tools)).rejects.toThrow("more than that");
    await expect(issueRefund.execute({ orderId: "A-1001", amount: 89, reason: "lost" }, tools)).resolves.toEqual({ refunded: 89, currency: "USD", orderId: "A-1001" });
    expect(await readFile(path.join(outbox, "refunds.log"), "utf8")).toBe('{"orderId":"A-1001","amount":89,"reason":"lost"}\n');
    await expect(writeFile.execute({ path: "notes.sh", content: "x" }, tools)).rejects.toThrow("writes .txt files only");
    await expect(writeFile.execute({ path: "../../etc/refund-note.txt", content: "Order A-1001 was lost." }, tools))
      .resolves.toEqual({ wrote: "refund-note.txt", bytes: 22 });
    expect(await readFile(path.join(outbox, "refund-note.txt"), "utf8")).toBe("Order A-1001 was lost.\n");
  });
});

describe("run settings on the samples (Change, STUDIO-10X §6.11)", () => {
  it("Support and Research team list every agent with its own settings, each one changeable", async () => {
    const { project } = await loadSamples();
    const dir = await mkdtemp(path.join(tmpdir(), "omega-samples-store-"));
    const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
    const server = await startStudioServer({ project, devStore });
    cleanups.push(async () => { await server.close(); devStore.close(); await rm(dir, { recursive: true, force: true }); });
    const client = new StudioClient({ baseUrl: server.url, token: server.token });
    const agents = async (entry: string) => (await client.presets(entry)).options.agents.map((item) => [item.nodeId, item.agentId, item.model, item.inline]);
    expect(await agents("support")).toEqual([["draft", "draft-reply", HOUSE_MODEL, false], ["reply", "write-reply", HOUSE_MODEL, false]]);
    expect(await agents("research-team")).toEqual([
      ["numbers", "numbers-researcher", HOUSE_MODEL, false], ["policies", "policy-researcher", HOUSE_MODEL, false], ["writer", "writer", HOUSE_MODEL, false]
    ]);
    // One setting per agent saves with no declaration in the manifest.
    const preset = await client.createPreset("research-team", { name: "Short", config: { nodes: { writer: { instructions: "Answer in one line." } } } });
    expect(preset.versions[0]!.config.nodes).toEqual({ writer: { instructions: "Answer in one line." } });
  });
});

describe("the Order router, run for real (no model)", () => {
  async function routerServer(): Promise<StudioClient> {
    const { project } = await loadSamples();
    const dir = await mkdtemp(path.join(tmpdir(), "omega-samples-store-"));
    const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
    const server = await startStudioServer({ project, devStore });
    cleanups.push(async () => { await server.close(); devStore.close(); await rm(dir, { recursive: true, force: true }); });
    return new StudioClient({ baseUrl: server.url, token: server.token });
  }
  const route = (run: StudioRunView) => run.steps.map((step) => [step.nodeId, step.status]);
  // The review is recorded twice: waiting for the person, then answered.
  const ASKED = [["review", "waiting"], ["review", "succeeded"]];

  /** Starts a slow-lane order, checks it waits at "Ask a person", answers `approve`; returns the run as it then is. */
  async function answered(client: StudioClient, orderId: string, approve: boolean): Promise<StudioRunView> {
    const waiting = await client.run({ entry: "order-router", input: { order_id: orderId, amount: 300, country: "IN" } });
    expect(waiting.status).toBe("waiting");
    expect(waiting.steps.map((step) => step.nodeId)).toEqual(["input", "check", "lane", "review"]);
    const { interrupts } = await listInterrupts(client, { runId: waiting.id });
    expect(interrupts.map((item) => [item.kind, item.nodeId, item.key])).toEqual([["wait", "review", "slow-lane-review"]]);
    const resolved = await resolveInterrupt(client, interrupts[0]!.id, { decision: "answer", answer: { approve } });
    expect(resolved.run.id).toBe(waiting.id);
    return client.getRun(waiting.id);
  }

  it("takes the fast lane under the limit, fails the first sync of an order and passes the next; asks a person on the slow lane", async () => {
    expect([laneFor(42), laneFor(100), laneFor(150, 200), DEFAULT_FAST_LANE_LIMIT]).toEqual(["fast", "slow", "fast", 100]);
    const client = await routerServer();
    const first = await client.run({ entry: "order-router", input: { order_id: "A-2210", amount: 42, country: "DE" } });
    expect(first.status).toBe("failed");
    expect(route(first)).toEqual([["input", "succeeded"], ["check", "succeeded"], ["lane", "succeeded"], ["fast", "succeeded"], ["sync", "failed"]]);
    expect(JSON.stringify(first.steps.find((step) => step.nodeId === "sync"))).toContain(SYNC_FAILURE);
    const again = await client.run({ entry: "order-router", input: { order_id: "A-2210", amount: 42, country: "DE" } });
    expect(again.status).toBe("succeeded");
    expect(JSON.stringify(again.output)).toContain('"synced":"A-2210"');
    const slow = await client.run({ entry: "order-router", input: { order_id: "A-2211", amount: 129, country: "DE" } });
    expect(slow.status).toBe("waiting");
    expect(slow.steps.map((step) => step.nodeId)).toEqual(["input", "check", "lane", "review"]);
  });

  it("approved, the slow lane goes on to the sync (which fails the first time for that order) and then to the result", async () => {
    const client = await routerServer();
    const first = await answered(client, "S-1", true);
    expect(first.status).toBe("failed");
    expect(route(first)).toEqual([["input", "succeeded"], ["check", "succeeded"], ["lane", "succeeded"], ...ASKED, ["sync", "failed"]]);
    expect(JSON.stringify(first.steps.find((step) => step.nodeId === "sync"))).toContain(SYNC_FAILURE);
    const second = await answered(client, "S-1", true);
    expect(second.status).toBe("succeeded");
    expect(route(second)).toEqual([
      ["input", "succeeded"], ["check", "succeeded"], ["lane", "succeeded"], ...ASKED, ["sync", "succeeded"], ["final", "succeeded"]
    ]);
    expect(JSON.stringify(second.output)).toContain('"synced":"S-1"');
    expect(JSON.stringify(second.output)).toContain('"lane":"slow"');
  });

  it("not approved, the order is held with the person's note: no sync, and the result says held", async () => {
    const client = await routerServer();
    const waiting = await client.run({ entry: "order-router", input: { order_id: "S-2", amount: 300, country: "IN" } });
    const { interrupts } = await listInterrupts(client, { runId: waiting.id });
    await resolveInterrupt(client, interrupts[0]!.id, { decision: "answer", answer: { approve: false, note: "Call the customer first" } });
    const held = await client.getRun(waiting.id);
    expect(held.status).toBe("succeeded");
    expect(route(held)).toEqual([["input", "succeeded"], ["check", "succeeded"], ["lane", "succeeded"], ...ASKED, ["held", "succeeded"], ["final", "succeeded"]]);
    expect(JSON.stringify(held.output)).toContain('{"order_id":"S-2","held":true,"note":"Call the customer first"}');
    // With no note, the hold says so (null), never a blank string.
    expect(JSON.stringify((await answered(client, "S-3", false)).output)).toContain('{"order_id":"S-3","held":true,"note":null}');
  });

  it("its map has no warnings: the one decision (Which lane?) branches, each branch reads a path its step really outputs, and every edge spans one row", async () => {
    const client = await routerServer();
    const graph = await client.entryGraph("order-router");
    expect(graph.issues).toEqual([]);
    expect(graph.nodes.filter((node) => node.kind === "decision").map((node) => node.id)).toEqual(["lane"]);
    expect(graph.edges.filter((edge) => edge.kind === "branch").map((edge) => [edge.source, edge.target, edge.condition?.path])).toEqual([
      ["lane", "fast", "output.content.lane"], ["lane", "review", "output.content.lane"],
      ["review", "sync", "output.value.approve"], ["review", "held", "output.value.approve"]
    ]);
    // Rows by longest path from input: no edge skips a row, so no edge or label is drawn under a step.
    const row = new Map<string, number>([["input", 0]]);
    for (let pass = 0; pass < graph.nodes.length; pass += 1) {
      for (const edge of graph.edges) if (row.has(edge.source)) row.set(edge.target, Math.max(row.get(edge.target) ?? 0, row.get(edge.source)! + 1));
    }
    expect(graph.edges.filter((edge) => row.get(edge.target)! - row.get(edge.source)! !== 1).map((edge) => edge.id)).toEqual([]);
  });
});

describe("support entry plain-string and listed-example API runs", () => {
  it("runs listed support examples and plain string 'hello' through POST /studio/v1/runs and thread runs without input errors", async () => {
    const vendorKey = ["sk", "sample", "string", "input", "12345678"].join("-");
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith("https://api.openai.com/")) return origFetch(input, init);
      const bodyText = typeof init?.body === "string" ? init.body : "";
      const parsed = bodyText ? (JSON.parse(bodyText) as { model?: string; messages?: Array<{ content?: string }>; input?: unknown }) : {};
      const model = String(parsed.model ?? "gpt-4o-mini");
      const promptBlob = JSON.stringify(parsed);
      const reply = promptBlob.includes("Decided:")
        ? "Checked your order details and confirmed the status."
        : JSON.stringify({ route: "answer", reason: "Provided the order update." });
      if (parsed && typeof parsed === "object" && "stream" in parsed && (parsed as { stream?: boolean }).stream === true) {
        const sse = url.includes("/responses")
          ? `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: reply })}\n\n` +
            `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_str_1", object: "response", status: "completed", model, output: [{ id: "m1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: reply }] }], usage: { input_tokens: 15, output_tokens: 10, total_tokens: 25 } } })}\n\n`
          : `data: ${JSON.stringify({ id: "cmpl_str_1", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ id: "cmpl_str_1", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 15, completion_tokens: 10, total_tokens: 25 } })}\n\ndata: [DONE]\n\n`;
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (url.includes("/responses")) {
        return Response.json({ id: "resp_str_1", object: "response", status: "completed", model, output: [{ id: "m1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: reply }] }], usage: { input_tokens: 15, output_tokens: 10, total_tokens: 25 } });
      }
      return Response.json({ id: "cmpl_str_1", object: "chat.completion", model, choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }], usage: { prompt_tokens: 15, completion_tokens: 10, total_tokens: 25 } });
    }) as typeof fetch;

    const savedEnv: Record<string, string | undefined> = {
      GOOGLE_APPLICATION_CREDENTIALS: process.env.GOOGLE_APPLICATION_CREDENTIALS,
      OMEGA_VERTEX_CREDS: process.env.OMEGA_VERTEX_CREDS,
      OMEGA_VERTEX_SA: process.env.OMEGA_VERTEX_SA,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
      GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      FUTUREAGI_API_KEY: process.env.FUTUREAGI_API_KEY,
      AGENTCC_API_KEY: process.env.AGENTCC_API_KEY,
      OMEGA_API_KEY: process.env.OMEGA_API_KEY,
      AGENTCC_BASE_URL: process.env.AGENTCC_BASE_URL,
      OMEGA_GATEWAY_URL: process.env.OMEGA_GATEWAY_URL,
      FUTUREAGI_GATEWAY_URL: process.env.FUTUREAGI_GATEWAY_URL,
      OMEGA_SAMPLE_MODEL: process.env.OMEGA_SAMPLE_MODEL,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY
    };
    for (const k of Object.keys(savedEnv)) delete process.env[k];
    process.env.OPENAI_API_KEY = vendorKey;

    const dir = await mkdtemp(path.join(tmpdir(), "omega-support-string-input-"));
    const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
    const { project } = await loadSamples();
    const server = await startStudioServer({ project, devStore });
    cleanups.push(async () => {
      globalThis.fetch = origFetch;
      await server.close();
      devStore.close();
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await rm(dir, { recursive: true, force: true });
    });

    const client = new StudioClient({ baseUrl: server.url, token: server.token });
    const { entries } = await client.entries();
    const supportEntry = entries.find((entry) => entry.id === "support");
    expect(supportEntry?.examples?.length).toBeGreaterThan(0);

    for (const sampleText of [...(supportEntry?.examples ?? []), "hello"]) {
      const run = await client.run({ entry: "support", input: sampleText });
      expect(run.status, `stateless run failed for ${JSON.stringify(sampleText)}: ${JSON.stringify(run.error)}`).toBe("succeeded");
    }

    const thread = await client.createThread({ entryId: "support" });
    const threadRun = await client.send<StudioRunView>("POST", `/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, { input: supportEntry!.examples![0]! });
    expect(threadRun.status, `thread run failed: ${JSON.stringify(threadRun.error)}`).toBe("succeeded");
  }, 30_000);
});
