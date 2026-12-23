import { describe, expect, it } from "vitest";
import type { ChatConfigDiagnostic } from "../config.js";
import type { ChatStartupRuntimeResolution } from "../startup-runtime.js";
import { redactVisibleCredentialAndPathText } from "../sensitive-text-redaction.js";
import { configWarningNotice, createConfigWarningPrinter } from "./config-warning-notice.js";
import type { TuiEventHandlers } from "./types.js";

const warning = (message: string): ChatConfigDiagnostic => ({
  code: "safety-floor",
  source: "project",
  message,
});

describe("the config warnings of the full-screen chat", () => {
  it("a start that is tried again repeats them only when they changed", () => {
    const said: string[] = [];
    const print = createConfigWarningPrinter();
    const start = (ok: boolean, ...messages: string[]): void => {
      const found = { configDiagnostics: messages.map(warning) };
      print(
        {
          onMessage: (message: { text: string }) => said.push(message.text),
        } as unknown as TuiEventHandlers,
        (ok
          ? { ok, runtime: found }
          : { ok, context: found }) as unknown as ChatStartupRuntimeResolution,
      );
    };
    start(false, "a");
    start(false, "a");
    expect(said).toEqual(["⚠ config warning: a"]);
    start(false, "b");
    start(true);
    start(true, "b");
    expect(said).toEqual(["⚠ config warning: a", "⚠ config warning: b", "⚠ config warning: b"]);
  });

  it("names the file to edit so that the screen's redaction leaves it readable", () => {
    const notice = configWarningNotice([
      warning("Ignored for safety. Add them to ~/.omega/config.json to trust them."),
    ])!;
    expect(notice).toBe(
      "⚠ config warning: Ignored for safety. Add them to your user chat config to trust them.",
    );
    expect(redactVisibleCredentialAndPathText(notice)).toBe(notice);
  });
});
