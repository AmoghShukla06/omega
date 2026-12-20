import { describe, expect, it } from "vitest";
import {
  formatUserMessageSanitizationNotice,
  sanitizeUserMessageContent,
  sanitizeUserMessageText,
  sanitizeUserMessages,
} from "./user-message-sanitizer.js";

describe("sanitizeUserMessageText", () => {
  it("preserves ordinary whitespace while removing NUL and control bytes", () => {
    const result = sanitizeUserMessageText("before\u0000\u0007\tline\nnext\r\u001b[31mred\u009b");
    expect(result.text).toBe("before\tline\nnext\r[31mred");
    expect(result.removedControlCharacters).toBe(4);
    expect(result.changed).toBe(true);
  });

  it("replaces unpaired UTF-16 surrogates explicitly", () => {
    const result = sanitizeUserMessageText("ok\ud800bad\udfff");
    expect(result.text).toBe("ok\ufffdbad\ufffd");
    expect(result.replacedInvalidUnicode).toBe(2);
  });

  it("leaves valid Unicode and already-safe text unchanged", () => {
    const text = "résumé 你好 👋\n\tready";
    expect(sanitizeUserMessageText(text)).toEqual({
      text,
      removedControlCharacters: 0,
      replacedInvalidUnicode: 0,
      changed: false,
    });
  });

  it("formats a useful notice", () => {
    expect(
      formatUserMessageSanitizationNotice({
        removedControlCharacters: 1,
        replacedInvalidUnicode: 2,
      }),
    ).toBe(
      "Unsafe input sanitized before sending: 1 control character removed; 2 invalid Unicode code units replaced.",
    );
    expect(
      formatUserMessageSanitizationNotice({
        removedControlCharacters: 0,
        replacedInvalidUnicode: 0,
      }),
    ).toBeUndefined();
  });
});

describe("sanitizeUserMessageContent", () => {
  it("sanitizes text content parts without touching binary parts", () => {
    const result = sanitizeUserMessageContent([
      { type: "text", text: "hello\u0000" },
      { type: "image", data: "AQI=" },
    ]);
    expect(result.content).toEqual([
      { type: "text", text: "hello" },
      { type: "image", data: "AQI=" },
    ]);
    expect(result.removedControlCharacters).toBe(1);
  });
});

describe("sanitizeUserMessages", () => {
  it("only rewrites user messages in a transcript", () => {
    const result = sanitizeUserMessages([
      { role: "system", content: "system\u0000" },
      { role: "user", content: "user\u0000" },
      { role: "assistant", content: [{ type: "text", text: "answer\u0000" }] },
    ]);
    expect(result.messages).toEqual([
      { role: "system", content: "system\u0000" },
      { role: "user", content: "user" },
      { role: "assistant", content: [{ type: "text", text: "answer\u0000" }] },
    ]);
    expect(result.changed).toBe(true);
  });
});
