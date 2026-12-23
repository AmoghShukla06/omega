import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { scrubCrashText } from "../telemetry/crash-scrub.js";
import { chatPlanFilePath } from "./plan-file.js";
import { redactVisibleCredentialAndPathText } from "./sensitive-text-redaction.js";
import { extractIdentifierTokens } from "./tui/browser-grounding.js";

vi.setConfig({ testTimeout: 60_000 });

/** Fails when a text four times as long takes far more than four times as long. */
function growsWithTheText(
  read: (text: string) => unknown,
  make: (count: number) => string,
  count = 6_000,
): void {
  const best = (text: string): number => {
    let fastest = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 3; run += 1) {
      const start = performance.now();
      read(text);
      fastest = Math.min(fastest, performance.now() - start);
    }
    return fastest;
  };
  let seen = "";
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const short = best(make(count));
    const long = best(make(count * 4));
    if (long <= Math.max(8 * short, 25)) return;
    seen += ` ${short.toFixed(1)} -> ${long.toFixed(1)} ms;`;
  }
  expect.fail(`the time grew faster than the text:${seen}`);
}

describe("a very long text shown in the chat", () => {
  it.each([
    ["names joined by hyphens", (n: number) => "a-".repeat(n)],
    ["words about tokens", (n: number) => "token".repeat(n)],
    ["options about tokens", (n: number) => `--${"token".repeat(n)}`],
  ])("is masked in step with its length: %s", (_name, make) => {
    growsWithTheText(redactVisibleCredentialAndPathText, make);
  });

  it("gives its addresses in step with its length", () => {
    growsWithTheText(extractIdentifierTokens, (n) => "ab".repeat(n));
    expect(extractIdentifierTokens("write to A.b@Mail.example or c@d.example, not e@f")).toEqual([
      "a.b@mail.example",
      "c@d.example",
    ]);
  });

  it("is masked for a crash report in step with its length", () => {
    growsWithTheText(
      (text) => scrubCrashText(text, { homeDir: "/home/someone" }),
      (n) => "ab".repeat(n),
    );
  });
});

describe("what stays and what is masked", () => {
  it("masks the value of a credential and keeps its whole name", () => {
    expect(
      redactVisibleCredentialAndPathText("--my-api_key-2 = value1234567, other-name = kept"),
    ).toContain("my-api_key-2=[redacted]");
    expect(redactVisibleCredentialAndPathText("run --auth-token value1234567 --name kept")).toBe(
      "run --auth-token [redacted] --name kept",
    );
  });

  it("masks an e-mail address and keeps the text around it", () => {
    const text = "a.b sent to first.last+x@mail.example, second@host and c@d.example_e@f.example";
    expect(scrubCrashText(text, { homeDir: "/home/someone" })).toBe(
      "a.b sent to <email>, second@host and <email><email>",
    );
  });
});
describe("the file name of a saved plan", () => {
  const name = (id: string): string => path.basename(chatPlanFilePath(id, "/work"));
  it("is made in step with the length of the chat's id", () => {
    growsWithTheText(name, (n) => `a${"-".repeat(n)}b`, 20_000);
  });
  it("keeps its form", () => {
    expect(["chat/1", "--a--b--", ".-a.-", "---", "", "a -- ", "x".repeat(200)].map(name)).toEqual([
      "chat-1.md",
      "a--b.md",
      "a..md",
      "session.md",
      "session.md",
      "a.md",
      `${"x".repeat(96)}.md`,
    ]);
  });
});
