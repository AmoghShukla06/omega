import { describe, expect, it } from "vitest";
import { fromLangGraphThreadJoinStream } from "./mounts/langgraph/translate.js";

describe("LangGraph thread stream modes", () => {
  it("accepts lifecycle and state_update in stream_mode and stream_modes", () => {
    const lifecycleQuery = new URLSearchParams(fromLangGraphThreadJoinStream(new URLSearchParams("stream_mode=lifecycle")));
    expect(lifecycleQuery.get("untilIdle")).toBe("afterLive");
    expect(lifecycleQuery.get("streamMode")).toContain("events");

    const stateUpdateQuery = new URLSearchParams(fromLangGraphThreadJoinStream(new URLSearchParams("stream_modes=lifecycle,state_update")));
    expect(stateUpdateQuery.get("untilIdle")).toBe("afterLive");
    expect(stateUpdateQuery.get("streamMode")).toContain("events");
    expect(stateUpdateQuery.get("streamMode")).toContain("updates");
  });

  it("mentions lifecycle and state_update in accepted choices on invalid mode", () => {
    let caught: unknown;
    try {
      fromLangGraphThreadJoinStream(new URLSearchParams("stream_mode=bogus"));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(String((caught as { reason?: string }).reason ?? (caught as Error).message)).toMatch(/lifecycle.*state_update/);
  });
});
