import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Message } from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";

describe("keyless fallback holds first task without Echo and offers it once after connecting a real model", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("holds input without Echo, offers to send after connecting a real provider, runs it once, and never puts Echo text into model history", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-keyless-home-"));
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-keyless-ws-"));
    dirs.push(home, workspace);
    const omegaHome = path.join(home, ".omega");
    mkdirSync(omegaHome, { recursive: true });
    writeFileSync(
      path.join(omegaHome, "providers.json"),
      JSON.stringify({
        providers: [
          {
            id: "fake-paid",
            label: "Fake Paid Model",
            kind: "openai-compatible",
            baseUrl: "http://127.0.0.1:19999/v1",
            apiKeyEnv: "FAKE_PAID_KEY",
            defaultModel: "paid-model-1",
          },
        ],
      }),
    );

    const seenHistories: Message[][] = [];
    const fakeFetch: typeof fetch = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        stream?: boolean;
        messages?: Array<{ role: string; content: string }>;
      };
      const msgs = (parsed.messages ?? []).map((m) => ({
        role: m.role as Message["role"],
        content: String(m.content ?? ""),
      }));
      seenHistories.push(msgs);
      const reply =
        seenHistories.length === 1
          ? "Handled the held task cleanly."
          : "Follow-up answered cleanly.";
      if (parsed.stream === true) {
        const sse =
          `data: ${JSON.stringify({ id: `chatcmpl-${seenHistories.length}`, object: "chat.completion.chunk", model: "paid-model-1", choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }] })}\n\n` +
          `data: ${JSON.stringify({ id: `chatcmpl-${seenHistories.length}`, object: "chat.completion.chunk", model: "paid-model-1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 } })}\n\n` +
          "data: [DONE]\n\n";
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response(
        JSON.stringify({
          id: `chatcmpl-${seenHistories.length}`,
          object: "chat.completion",
          model: "paid-model-1",
          choices: [
            { index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const env: NodeJS.ProcessEnv = {
      HOME: home,
      OMEGA_HOME: omegaHome,
      PATH: process.env.PATH ?? "",
      OMEGA_OFFLINE: "1",
    };

    const messages: Array<{ role: string; text: string }> = [];
    let busy = false;
    const controller = createLiveTuiController({
      args: ["--no-memory"],
      workspaceRoot: workspace,
      io: { env, fetch: fakeFetch },
    });
    await controller.start({
      onMessage: (m) => {
        messages.push({ role: m.role, text: m.text });
      },
      onStatus: (s) => {
        if (typeof s.busy === "boolean") busy = s.busy;
      },
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onModelOptions: () => {},
      onThinking: () => {},
      onTool: () => {},
      onApproval: () => {},
      onExit: () => {},
    });

    try {
      // 1. Submit a task while no model is connected: held, ZERO Echo reply.
      controller.submit("test message without a model");
      await new Promise((r) => setTimeout(r, 100));
      expect(messages.some((m) => m.text.includes("Echo: test message without a model"))).toBe(
        false,
      );
      expect(messages.some((m) => m.role === "assistant")).toBe(false);
      expect(messages.some((m) => /held your task/i.test(m.text))).toBe(true);
      expect(seenHistories).toHaveLength(0);

      // 2. Connect a real model (simulating post-/login provider rebind).
      env["FAKE_PAID_KEY"] = "fake-paid-secret-key";
      const switched = await controller.switchModel?.("fake-paid", "paid-model-1");
      expect(switched?.ok).toBe(true);
      expect(
        messages.some((m) =>
          /Model connected.*held task.*test message without a model/i.test(m.text),
        ),
      ).toBe(true);
      expect(controller.hasInterruptedTurn?.()).toBe(true);

      // 3. Send the held task via /continue (must run ONCE).
      controller.dispatchSlash?.("/continue");
      for (let i = 0; i < 100; i += 1) {
        if (!busy && seenHistories.length > 0) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      await new Promise((r) => setTimeout(r, 120));
      const afterHeldCount = seenHistories.length;
      expect(afterHeldCount).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(seenHistories[0])).toContain("test message without a model");
      for (const h of seenHistories) {
        expect(JSON.stringify(h)).not.toContain("Echo:");
      }
      expect(controller.hasInterruptedTurn?.()).toBe(false);
      expect(controller.resumeInterrupted?.()).toBe(false);
      await new Promise((r) => setTimeout(r, 50));
      expect(seenHistories).toHaveLength(afterHeldCount);

      // 4. Follow-up turn must also see ZERO Echo text in its history.
      controller.submit("What did I ask earlier?");
      for (let i = 0; i < 100 && seenHistories.length === afterHeldCount; i += 1) {
        await new Promise((r) => setTimeout(r, 30));
      }
      await new Promise((r) => setTimeout(r, 120));
      expect(seenHistories.length).toBeGreaterThan(afterHeldCount);
      const followUpHistory = JSON.stringify(seenHistories[afterHeldCount]);
      expect(followUpHistory).toContain("test message without a model");
      for (const h of seenHistories) {
        expect(JSON.stringify(h)).not.toContain("Echo:");
      }
      expect(messages.some((m) => m.text.includes("Echo:"))).toBe(false);
    } finally {
      controller.stop();
    }
  }, 20000);
});
