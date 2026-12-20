// The recorded turns of the stuck-loop example: the model re-runs the failing tests three times,
// reads the guard's message, then reads the log, pins the dependency and re-runs the tests. With
// `heedsGuard: false` it keeps re-running the tests after the warning, and the hook stops the run.
import type { ModelRequestView, ReplyOptions } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";
export const FIXED = "Pinned rates-client to 2.9.1: 3.0.0 removed fetchRates. All 10 tests pass.";
export const GAVE_UP = "CI is still red: fetchRates is missing. I stopped re-running the tests.";

export function responder({ heedsGuard = true } = {}) {
  return (view: ModelRequestView): ReplyOptions => {
    const turn = view.toolResults.length;
    const warned = view.messages.some((message) => message.text.startsWith("[loop guard]"));
    const call = (name: string, args: Record<string, unknown> = {}): ReplyOptions =>
      ({ toolCalls: [{ id: `c${turn + 1}`, name, arguments: args }] });
    const final = (text: string) => text.includes("[FINAL RESPONSE REQUIRED]");
    if (final(view.system) || view.messages.some((message) => final(message.text))) return { text: GAVE_UP };
    if (turn < 3) return call("run_tests");
    if (!heedsGuard) return call("run_tests");
    if (!warned) throw new Error("the model was never warned");
    if (turn === 3) return call("read_log");
    if (turn === 4) return call("pin_dependency", { name: "rates-client", version: "2.9.1" });
    if (turn === 5) return call("run_tests");
    return { text: FIXED };
  };
}
