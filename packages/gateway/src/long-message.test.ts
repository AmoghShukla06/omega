import { describe, expect, it, vi } from "vitest";

import { decodeTeamsActivity } from "./adapters/teams.js";
import { toEmailHtml, toSlackMrkdwn } from "./format/markdown.js";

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

const activity = (text: string): string =>
  JSON.stringify({
    type: "message",
    id: "m1",
    channelId: "msteams",
    serviceUrl: "https://smba.trafficmanager.net/teams/",
    text,
    from: { id: "29:user", aadObjectId: "user-1" },
    recipient: { id: "28:bot" },
    conversation: { id: "c1", conversationType: "personal", tenantId: "t1" },
  });

describe("a very long message", () => {
  it("is read without its mentions in step with its length", () => {
    growsWithTheText(
      (text) => decodeTeamsActivity(activity(text)),
      (n) => "<at>".repeat(n),
    );
  });

  it("is formatted in step with its length", () => {
    growsWithTheText(toSlackMrkdwn, (n) => `# a${" #".repeat(n)} b`);
    growsWithTheText(toEmailHtml, (n) => `~~~${"~".repeat(n)}\``);
  });
});

describe("what a message reads as", () => {
  it("drops each mention and keeps the rest", () => {
    expect(decodeTeamsActivity(activity("<at>Bot</at> one <AT id='2'>Two</AT> three"))?.text).toBe(
      "one  three",
    );
  });

  it("reads a heading without its closing marks", () => {
    expect(toSlackMrkdwn("##   A title  ##  ")).toBe("*A title*");
    expect(toSlackMrkdwn("# a # b")).toBe("*a # b*");
  });
});
