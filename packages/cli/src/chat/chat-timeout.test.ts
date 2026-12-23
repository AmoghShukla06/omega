import { describe, expect, it } from "vitest";
import { formatChatTimeout, parseChatTimeout } from "./chat-timeout.js";

describe("chat timeout", () => {
  it("parses positive duration units in both flag forms", () => {
    expect(parseChatTimeout(["--timeout", "30s"])).toEqual({ milliseconds: 30_000 });
    expect(parseChatTimeout(["--timeout=5m"])).toEqual({ milliseconds: 300_000 });
    expect(parseChatTimeout(["--timeout", "250ms"])).toEqual({ milliseconds: 250 });
    expect(formatChatTimeout(86_400_000)).toBe("1d");
    expect(formatChatTimeout(1_250)).toBe("1250ms");
  });

  it("rejects missing, zero and malformed durations", () => {
    for (const args of [
      ["--timeout"],
      ["--timeout", "0s"],
      ["--timeout", "5"],
      ["--timeout", "-1m"],
    ]) {
      expect(parseChatTimeout(args).error, args.join(" ")).toContain("--timeout");
    }
    expect(parseChatTimeout([])).toEqual({});
  });
});
