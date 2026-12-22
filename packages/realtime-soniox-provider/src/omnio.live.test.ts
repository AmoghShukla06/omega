import { agent, createEnvironmentOmegaSecretProvider, createOmega, defineTool } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { describe, expect, it } from "vitest";

import {
  createOmegaRunTracker,
  createOmegaSonioxOmnioProvider,
  createOmegaSonioxOmnioSteeringTools,
} from "./index.js";
import type { OmegaSonioxOmnioServerMessage, OmegaSonioxOmnioSession } from "./index.js";

/**
 * LIVE: a real Soniox Omnio interaction over the Interactions WebSocket API, driven by typed input.
 *
 *   SONIOX_API_KEY=... pnpm --filter @omega/realtime-soniox-provider exec vitest run src/omnio.live.test.ts
 *
 * Without SONIOX_API_KEY every test is skipped by name. Each test creates one interaction and stops it.
 */
const KEY = process.env.SONIOX_API_KEY;
console.info(`[omnio.live] ${KEY ? "SONIOX_API_KEY set" : "SONIOX_API_KEY NOT set; skipping"}`);

const waitFor = (
  session: OmegaSonioxOmnioSession,
  test: (m: OmegaSonioxOmnioServerMessage) => boolean,
  ms = 30_000,
) =>
  new Promise<OmegaSonioxOmnioServerMessage>((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error(`no matching message in ${ms} ms`));
    }, ms);
    const off = session.onMessage((m) => {
      if (test(m)) {
        clearTimeout(timer);
        off();
        resolve(m);
      }
    });
  });

/** Counts each server message type and prints the tally, so a live run shows which events arrived. */
const recordEvents = (session: OmegaSonioxOmnioSession, label: string) => {
  const started = Date.now();
  const counts = new Map<string, number>();
  session.onMessage((m) => counts.set(m.type, (counts.get(m.type) ?? 0) + 1));
  return (ended: unknown) =>
    console.info(
      `[omnio.live] ${label}: ${Date.now() - started} ms; events ${JSON.stringify(Object.fromEntries(counts))}; ended ${JSON.stringify(ended)}`,
    );
};

describe.skipIf(!KEY)("Soniox Omnio live", () => {
  const provider = createOmegaSonioxOmnioProvider();

  it("answers typed input and ends on stop", async () => {
    const credentialResolution = await provider.resolveCredentials(
      createEnvironmentOmegaSecretProvider(),
    );
    const session = await provider.connect({
      credentialResolution,
      playback: "assume-heard",
      create: {
        voice: "Emma",
        instructions: "You are a test assistant. Answer in one short sentence.",
        typing_enabled: true,
      },
    });
    const report = recordEvents(session, "typed exchange");
    try {
      expect(session.interactionId).not.toBe("");
      const answer = waitFor(session, (m) => m.type === "agent_output_text_end");
      session.sendText("Say hello.");
      expect(String((await answer).text)).not.toBe("");
    } finally {
      const ended = await session.stop();
      report(ended);
      expect(ended).toMatchObject({ reason: "client_stop" });
    }
  }, 60_000);

  it("steers a running Omega run when asked by typed input", async () => {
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
      respond: (request) =>
        request.messages.some((m) => m.role === "tool")
          ? "Report done."
          : { content: "", toolCalls: [{ id: "t1", name: "search_market", arguments: {} }] },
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
    const running = app.run("researcher", "Compare the vendors.");
    await reached;

    const credentialResolution = await provider.resolveCredentials(
      createEnvironmentOmegaSecretProvider(),
    );
    const session = await provider.connect({
      credentialResolution,
      playback: "assume-heard",
      create: {
        voice: "Emma",
        typing_enabled: true,
        system_events_enabled: true,
        instructions:
          "You help the user direct their running Omega agents. When the user gives an agent a new instruction, call steer_omega_run with it.",
      },
      tools: createOmegaSonioxOmnioSteeringTools({ runs: tracker.runs }),
    });
    const report = recordEvents(session, "steer");
    try {
      // Wait for the steer itself: Omnio may call list_omega_runs first.
      const steerCalls = new Set<string>();
      const steered = waitFor(
        session,
        (m) => {
          if (m.type === "tool_start" && m.name === "steer_omega_run")
            steerCalls.add(String(m.call_id));
          return m.type === "tool_result" && steerCalls.has(String(m.call_id)) && m.status === "ok";
        },
        45_000,
      );
      session.sendText("Tell the researcher to focus on pricing only.");
      await steered;
      open();
      await running;
      expect(
        model.requests[1]!.messages.map((m) =>
          typeof m.content === "string" ? m.content : JSON.stringify(m.content),
        ).join("\n"),
      ).toContain("[steer from user via Soniox Omnio]");
    } finally {
      open();
      report(await session.stop());
    }
  }, 90_000);
});
