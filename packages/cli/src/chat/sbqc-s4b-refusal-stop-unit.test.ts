/**
 * sbqc s4b, the shared rule: which refusals stop a repair loop and what the stop says.
 * The rule is a run middleware, so the TUI and line mode share it.
 */
import type { Message, ModelRequest, ModelResponse, RuntimeMiddlewareContext } from "@omega/core";
import { describe, expect, it } from "vitest";
import {
  createOrchestrationRefusalStopMiddleware,
  ORCHESTRATION_NOT_RUN_AGAIN_TEXT,
} from "./orchestration-script-refusal-stop.js";

const TOOL = "run_orchestration_script";
const call = (id: string) => ({ id, name: TOOL, arguments: { script: "return 1;" } });
const asked = (id: string): Message => ({ role: "assistant", content: "", toolCalls: [call(id)] });
const result = (id: string, body: unknown): Message => ({
  role: "tool",
  toolCallId: id,
  content: typeof body === "string" ? body : JSON.stringify(body),
});
const request = (messages: Message[]) =>
  ({ messages, tools: [], agent: { id: "a" } }) as unknown as ModelRequest;
const response = (id: string): ModelResponse => ({ content: "", toolCalls: [call(id)] });
const ctx = (): RuntimeMiddlewareContext =>
  ({ turn: 1, state: new Map() }) as unknown as RuntimeMiddlewareContext;

async function verdict(messages: Message[], next: ModelResponse) {
  const middleware = createOrchestrationRefusalStopMiddleware();
  const context = ctx();
  await middleware.beforeModel!(request(messages), context);
  return await middleware.afterModel!(next, context);
}

const NETWORK_RUN = { ok: false, status: "failed", reason: "network_disabled", error: "x" };
const NETWORK_REFUSED = {
  approval: "rejected",
  reason:
    "network_disabled: Not run: this script uses the network and the network is off for scripts.",
};

describe("sbqc s4b: the refusal-stop rule", () => {
  it.each([
    ["a run-time failure", result("c1", NETWORK_RUN)],
    ["a pre-launch refusal", result("c1", NETWORK_REFUSED)],
  ])("RED %s: the next script call ends the turn with the one line", async (_name, tool) => {
    const out = await verdict([{ role: "user", content: "go" }, asked("c1"), tool], response("c2"));
    expect(out).toEqual({ jumpTo: "end", output: ORCHESTRATION_NOT_RUN_AGAIN_TEXT });
    expect(ORCHESTRATION_NOT_RUN_AGAIN_TEXT).not.toContain("\n");
  });

  it("GUARD: a user's decline is not a refusal code", async () => {
    const declined = { approval: "rejected", reason: "The user declined this call." };
    expect(
      await verdict(
        [{ role: "user", content: "go" }, asked("c1"), result("c1", declined)],
        response("c2"),
      ),
    ).toBeUndefined();
  });

  it("GUARD: the first call after the user's message is left alone", async () => {
    expect(await verdict([{ role: "user", content: "go" }], response("c1"))).toBeUndefined();
  });

  it("GUARD: a refusal from an earlier user message does not carry over", async () => {
    const messages: Message[] = [
      { role: "user", content: "go" },
      asked("c1"),
      result("c1", NETWORK_RUN),
      { role: "assistant", content: "ok" },
      { role: "user", content: "again, without network" },
    ];
    expect(await verdict(messages, response("c2"))).toBeUndefined();
  });

  it("GUARD: an ordinary script error or another refusal code keeps the repair behaviour", async () => {
    for (const body of [
      { ok: false, status: "failed", reason: "script_error", error: "boom" },
      { ok: false, status: "refused", reason: "script_too_large" },
    ]) {
      expect(
        await verdict(
          [{ role: "user", content: "go" }, asked("c1"), result("c1", body)],
          response("c2"),
        ),
      ).toBeUndefined();
    }
  });

  it("the same refusal code twice stops the third attempt", async () => {
    const refused = { ok: false, status: "refused", reason: "script_too_large", error: "big" };
    const messages: Message[] = [
      { role: "user", content: "go" },
      asked("c1"),
      result("c1", refused),
      asked("c2"),
      result("c2", refused),
    ];
    const out = await verdict(messages, response("c3"));
    expect(out).toMatchObject({ jumpTo: "end" });
    expect(String((out as { output: string }).output)).toMatch(/^Not run again: /u);
    expect(String((out as { output: string }).output)).toContain("script_too_large");
  });

  it("GUARD: a response with no script call is left alone", async () => {
    const messages: Message[] = [
      { role: "user", content: "go" },
      asked("c1"),
      result("c1", NETWORK_RUN),
    ];
    expect(
      await verdict(messages, { content: "Here is a version without network." }),
    ).toBeUndefined();
  });
});
