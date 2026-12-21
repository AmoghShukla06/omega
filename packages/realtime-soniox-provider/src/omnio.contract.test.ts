// End to end against a contract stub of Soniox Omnio (./omnio-contract-stub.test-support.ts), built from Soniox's
// documented WebSocket API. The real provider connects over a real WebSocket on 127.0.0.1 through its `url` option,
// and a real Omega run, on Omega's in-process test model, takes the steer. No key, no network.
import { agent, createEnvironmentOmegaSecretProvider, createOmega, defineTool } from "@omega/core";
import type { Message, ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { afterEach, describe, expect, it } from "vitest";

import {
  createOmegaRunTracker,
  createOmegaSonioxOmnioProvider,
  createOmegaSonioxOmnioSteeringTools,
} from "./index.js";
import type { OmegaSonioxOmnioServerMessage } from "./index.js";
import { OMNIO_STUB_PATH, startOmnioContractStub } from "./omnio-contract-stub.test-support.js";
import type { OmnioContractStub } from "./omnio-contract-stub.test-support.js";

const KEY = "stub-key-not-real";
const STEER = "Focus on pricing only.";

const textOf = (content: Message["content"]): string =>
  typeof content === "string" ? content : JSON.stringify(content);
const hasTool = (request: ModelRequest): boolean => request.messages.some((m) => m.role === "tool");

const credentials = (key: string) =>
  createOmegaSonioxOmnioProvider().resolveCredentials(
    createEnvironmentOmegaSecretProvider({ env: { SONIOX_API_KEY: key } }),
  );

/** A researcher whose tool waits on a gate, and whose next model step reads what the conversation says. */
function researcherApp() {
  let open!: () => void;
  let entered!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  const reached = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const research = defineTool({
    name: "search_market",
    description: "Search the market.",
    inputSchema: { type: "object", properties: {} },
    execute: async () => {
      entered();
      await opened;
      return "three vendors found";
    },
  });
  const model = functionModel({
    id: "m",
    respond: (request) => {
      if (!hasTool(request))
        return { content: "", toolCalls: [{ id: "t1", name: "search_market", arguments: {} }] };
      // The next step after the tool: the report follows whatever instruction the conversation now holds.
      const conversation = request.messages.map((m) => textOf(m.content)).join("\n");
      return conversation.includes(STEER)
        ? "Pricing report: three vendors, compared on price only."
        : "Market report: three vendors, history and features.";
    },
  });
  const tracker = createOmegaRunTracker();
  const app = createOmega({
    providers: [model],
    trace: tracker,
    autoTracing: false,
    agents: [
      agent({
        id: "researcher",
        name: "Researcher",
        instructions: "Research the market.",
        model: "m",
        tools: [research],
      }),
    ],
  });
  return { app, model, tracker, open, reached };
}

describe("Soniox Omnio end to end against the documented contract", () => {
  let stub: OmnioContractStub | undefined;
  afterEach(async () => {
    await stub?.close();
    stub = undefined;
  });

  it("connects, exchanges events both ways, steers a running Omega run, and reports the outcome as a system event", async () => {
    stub = await startOmnioContractStub({ apiKey: KEY });
    const { app, model, tracker, open, reached } = researcherApp();
    const provider = createOmegaSonioxOmnioProvider({ url: stub.url });
    const fromOmnio: OmegaSonioxOmnioServerMessage[] = [];

    const connecting = provider.connect({
      credentialResolution: await credentials(KEY),
      playback: "assume-heard",
      create: {
        voice: "Maya",
        instructions: "You help the user direct their running Omega agents.",
        typing_enabled: true,
        system_events_enabled: true,
      },
      tools: createOmegaSonioxOmnioSteeringTools({ runs: tracker.runs }),
      onMessage: (message) => fromOmnio.push(message),
    });
    const omnio = await stub.nextConnection();
    const session = await connecting;

    // (a) The handshake and `create` follow the contract, and the session is ready.
    expect(omnio.path).toBe(OMNIO_STUB_PATH);
    expect(omnio.authorization).toBe(`Bearer ${KEY}`);
    expect(omnio.create).toMatchObject({
      type: "create",
      model: "omnio-v1",
      voice: "Maya",
      typing_enabled: true,
      system_events_enabled: true,
    });
    expect(
      (omnio.create!.tools as Array<{ type: string; name: string }>).map((t) => [t.type, t.name]),
    ).toEqual([
      ["function", "list_omega_runs"],
      ["function", "steer_omega_run"],
    ]);
    expect(session.interactionId).toBe(omnio.interactionId);
    expect(session.ready).toMatchObject({ output_format: "pcm_s16le", output_sample_rate: 24000 });

    // (a) Client to Omnio: typed input comes back as `user_input`.
    session.sendText("Is the researcher still working?");
    await omnio.nextJson((m) => m.type === "user_text");
    await expect.poll(() => fromOmnio.some((m) => m.type === "user_input")).toBe(true);
    expect(fromOmnio.find((m) => m.type === "user_input")).toEqual({
      type: "user_input",
      text: "Is the researcher still working?",
      typed: true,
    });

    // (a) Omnio to client: one spoken output. With "assume-heard" the session reports it played in full:
    // 9600 bytes of 16-bit audio at 24 kHz is 0.2 s.
    const spoken = omnio.speak("Yes, it is searching the market.", 9600);
    const position = await omnio.nextJson(
      (m) => m.type === "position" && m.output_index === spoken,
    );
    expect(position).toEqual({ type: "position", output_index: spoken, played_s: 0.2, done: true });

    // (a) Interruption: the app stops Omnio mid-output; Omnio cancels it with cause `app` and reports what was heard.
    const cut = omnio.speak("Here is a long answer about every vendor.", 4800);
    session.stopAgentOutput();
    await expect.poll(() => fromOmnio.some((m) => m.type === "agent_output_heard")).toBe(true);
    expect(fromOmnio.filter((m) => m.output_index === cut).map((m) => m.type)).toEqual([
      "agent_output_start",
      "agent_output_text",
      "agent_output_audio",
      "agent_output_text_end",
      "agent_output_end",
      "agent_output_cancel",
      "agent_output_heard",
    ]);
    expect(fromOmnio.find((m) => m.type === "agent_output_cancel")).toMatchObject({ cause: "app" });

    // (b) A real Omega run is working inside its tool when Omnio calls `steer_omega_run`.
    const running = app.run("researcher", "Compare the vendors.");
    await reached;
    const [working] = tracker.runs();
    expect(working).toMatchObject({ agentId: "researcher" });
    omnio.callTool("call_steer_1", "steer_omega_run", { message: STEER });

    // The tool answers at once with `queued`, and Omnio records the outcome of the call.
    const result = await omnio.nextJson((m) => m.type === "tool_result");
    expect(JSON.parse(String(result.result))).toMatchObject({
      status: "queued",
      run_id: working!.runId,
      agent_id: "researcher",
    });
    await expect.poll(() => fromOmnio.some((m) => m.type === "tool_result")).toBe(true);
    expect(fromOmnio.find((m) => m.type === "tool_result")).toMatchObject({
      call_id: "call_steer_1",
      status: "ok",
    });

    // (b) The run reads the steer at its next step and its answer follows the new instruction.
    open();
    const finished = await running;
    expect(model.requests).toHaveLength(2);
    expect(model.requests[1]!.messages.map((m) => textOf(m.content)).join("\n")).toContain(
      `[steer from user via Soniox Omnio] ${STEER}`,
    );
    expect(finished.content).toBe("Pricing report: three vendors, compared on price only.");

    // (c) The outcome reaches Omnio as a `system` event, and Omnio records it.
    const event = await omnio.nextJson((m) => m.type === "event");
    expect(event).toEqual({
      type: "event",
      source: "system",
      content: `Omega steer delivered: run ${working!.runId} (Researcher) read the message before model step 2, after tool search_market.`,
    });
    await expect.poll(() => fromOmnio.some((m) => m.type === "event_recorded")).toBe(true);

    // The interaction ends on `stop` with reason `client_stop`.
    await expect(session.stop()).resolves.toEqual({ reason: "client_stop", message: null });
    await omnio.closed;
  });

  it("turns Soniox's 402 organization_balance_exhausted into the same error a real connection showed", async () => {
    stub = await startOmnioContractStub({
      apiKey: KEY,
      admission: "organization_balance_exhausted",
    });
    const provider = createOmegaSonioxOmnioProvider({ url: stub.url });
    const connecting = provider.connect({
      credentialResolution: await credentials(KEY),
      create: { voice: "Maya", instructions: "Answer in one sentence." },
    });
    await expect(connecting).rejects.toThrow(
      "Soniox Omnio refused the interaction: organization_balance_exhausted (402): Organization balance exhausted. Please either add funds manually or enable autopay.",
    );
    const omnio = await stub.nextConnection();
    expect(omnio.sent.map((m) => m.type)).toEqual(["error"]);
    await omnio.closed;
  });

  it("refuses a wrong key in-band with unauthenticated (401), after completing the handshake", async () => {
    stub = await startOmnioContractStub({ apiKey: KEY });
    const provider = createOmegaSonioxOmnioProvider({ url: stub.url });
    await expect(
      provider.connect({
        credentialResolution: await credentials("wrong-key"),
        create: { voice: "Maya", instructions: "Answer in one sentence." },
      }),
    ).rejects.toThrow(
      "Soniox Omnio refused the interaction: unauthenticated (401): Invalid API key.",
    );
  });
});
