import { describe, expect, it } from "vitest";
import { chatReplyForFailedTurn, gatewayControllerArgs, gatewaySenderArgs, gatewaySessionId } from "./gateway-turn-policy.js";

describe("gateway session continuity", () => {
  it("names one stable session per platform and operator", () => {
    expect(gatewaySessionId("telegram", "42")).toBe("gateway-telegram-42");
    expect(gatewaySessionId("telegram", "a/b c")).toBe("gateway-telegram-a_b_c");
  });

  it("resumes the stable session unless the operator chose one or asked for a fresh one", () => {
    const base = ["--platform", "telegram", "--allow", "42"];
    expect(gatewayControllerArgs(base, "gateway-telegram-42")).toEqual([...base, "--session", "gateway-telegram-42"]);
    expect(gatewayControllerArgs([...base, "--session", "mine"], "gateway-telegram-42")).toEqual([...base, "--session", "mine"]);
    expect(gatewayControllerArgs([...base, "--new-session"], "gateway-telegram-42")).toEqual(base);
  });
});

describe("what a failed turn sends to the chat", () => {
  it("passes a normal reply through unchanged", () => {
    expect(chatReplyForFailedTurn("The order shipped.")).toEqual({ chat: "The order shipped." });
  });

  it("keeps a classified failure's headline and leaves the raw details to the terminal", () => {
    const decorated = [
      "Message failed: couldn't reach the AI provider.",
      "Fix: check your internet connection and resend.",
      "details: fetch failed: connect ECONNREFUSED http://10.0.0.5:8080/v1/chat/completions"
    ].join("\n");
    const reply = chatReplyForFailedTurn(decorated);
    expect(reply.chat).toBe("Message failed: couldn't reach the AI provider. The details are in the bot's terminal.");
    expect(reply.chat).not.toContain("10.0.0.5");
    expect(reply.log).toBe(decorated);
  });

  it("replaces an unclassified failure's raw text with a fixed line", () => {
    const raw = "Message failed: blocked a request to http://127.0.0.1:4000/v1/chat/completions\n[TUI-TURN-001]";
    const reply = chatReplyForFailedTurn(raw);
    expect(reply.chat).toBe("Message failed.");
    expect(reply.log).toBe(raw);
  });

  it("treats a stopped turn the same way", () => {
    const stopped = "Message stopped: an independent check rejected the final answer after 1 repair attempt.\nChanges ...\ndetails: x";
    expect(chatReplyForFailedTurn(stopped).chat).toBe(
      "Message stopped: an independent check rejected the final answer after 1 repair attempt. The details are in the bot's terminal."
    );
  });
});

describe("withheld details and exact classified headlines", () => {
  it.each(["", "Details withheld.", "details: ", "details:    "])("never promises terminal details for %j", (tail) => {
    const reply = `Message failed: couldn't reach the AI provider.\nFix: check your internet connection and resend.\n${tail}`;
    expect(chatReplyForFailedTurn(reply)).toEqual({ chat: "Message failed: couldn't reach the AI provider.", log: reply });
  });

  it("does not classify a raw first line merely because a details line exists", () => {
    const reply = "Message failed: password=fixture correct horse battery staple\ndetails: a benign fixture";
    expect(chatReplyForFailedTurn(reply).chat).toBe("Message failed. The details are in the bot's terminal.");
  });

  it("keeps stopped replies fixed without a nonexistent-details promise", () => {
    const reply = "Message stopped: fixture cause\nDetails withheld.";
    expect(chatReplyForFailedTurn(reply)).toEqual({ chat: "Message stopped.", log: reply });
  });
});

// Literal expectations deliberately do not read the registry under test. The seven decorator
// headlines plus every additional TUI producer must keep their cause, without accepting a prefix.
const sharedFailureHeadlines = [
  { name: "revoked", headline: "Message failed: this OAuth session was revoked or replaced." },
  { name: "auth", headline: "Message failed: the AI provider rejected the current credential." },
  { name: "usage", headline: "Message failed: your provider plan's usage limit has been reached." },
  { name: "quota", headline: "Message failed: your provider account is out of credit." },
  { name: "rate", headline: "Message failed: the AI provider is rate-limiting or overloaded right now." },
  { name: "temporary", headline: "Message failed: the AI provider hit a temporary request error." },
  { name: "network", headline: "Message failed: couldn't reach the AI provider." },
  { name: "interrupted", headline: "Message failed: the connection to the AI provider dropped before the answer finished." },
  { name: "server", headline: "Message failed: the AI provider had a server error." },
  { name: "forbidden", headline: "Message failed: the AI provider refused access to this model." },
  { name: "unreadable", headline: "Message failed: the AI provider sent a response Omega could not read." },
  { name: "claude code", headline: "Message failed: Claude Code exited without an answer." },
  { name: "tool loop", headline: "Message stopped: the model kept calling tools and gave no answer." },
  { name: "host refusal", headline: "Message failed: omega did not accept the draft answer, so it was withheld." },
  { name: "script declined", headline: "Message stopped: you declined the script, so it did not run and no computed answer was given." },
  { name: "unknown model", headline: "Message failed: that model isn't available." },
  { name: "sandbox", headline: "Message failed: the sandbox blocked this action." },
  { name: "provider recovery", headline: "Message failed: provider recovery failed after completed tool results." },
  { name: "verification zero", headline: "Message stopped: an independent check rejected the final answer after 0 repair attempts." },
  { name: "verification singular", headline: "Message stopped: an independent check rejected the final answer after 1 repair attempt." },
  { name: "verification plural", headline: "Message stopped: an independent check rejected the final answer after 2 repair attempts." },
  { name: "verification multidigit", headline: "Message stopped: an independent check rejected the final answer after 12 repair attempts." },
] as const;

// Deliberately synthetic, not a credential or real provider response.
const secretSuffix = "; password=fixture correct horse battery staple";
const terminalNote = "The details are in the bot's terminal.";

describe("shared failure headline decision table", () => {
  it.each(sharedFailureHeadlines)("keeps the exact first line without claiming withheld details: $name", ({ headline }) => {
    for (const tail of ["", "\nDetails withheld.", "\nFix: fixture action.\nDetails withheld.", "\ndetails: ", "\ndetails:    "]) {
      const reply = headline + tail;
      expect(chatReplyForFailedTurn(reply)).toEqual({ chat: headline, log: reply });
    }
  });

  it.each(sharedFailureHeadlines)("adds the terminal note only for a real details line: $name", ({ headline }) => {
    const reply = `${headline}\ndetails: fixture diagnostic`;
    expect(chatReplyForFailedTurn(reply)).toEqual({ chat: `${headline} ${terminalNote}`, log: reply });
  });

  it.each(sharedFailureHeadlines)("never sends a secret suffix after an allowed headline prefix to chat: $name", ({ headline }) => {
    const fallback = headline.startsWith("Message stopped") ? "Message stopped." : "Message failed.";
    for (const tail of ["", "\nDetails withheld.", "\ndetails: fixture diagnostic"]) {
      const reply = `${headline}${secretSuffix}${tail}`;
      const result = chatReplyForFailedTurn(reply);
      expect(result).toEqual({ chat: tail.startsWith("\ndetails:") ? `${fallback} ${terminalNote}` : fallback, log: reply });
      for (const word of ["password", "fixture", "correct", "horse", "battery", "staple"]) {
        expect(result.chat).not.toContain(word);
      }
    }
  });

  it.each(sharedFailureHeadlines)("does not normalize a nonexact first line into an allowed headline: $name", ({ headline }) => {
    const fallback = headline.startsWith("Message stopped") ? "Message stopped." : "Message failed.";
    for (const suffix of [" ", "\t", "\r", "another sentence."]) {
      const reply = `${headline}${suffix}\nDetails withheld.`;
      expect(chatReplyForFailedTurn(reply)).toEqual({ chat: fallback, log: reply });
    }
  });

  it("passes the exact unknown-model registry literal through to chat", () => {
    const reply = "Message failed: that model isn't available.\nDetails withheld.";
    expect(chatReplyForFailedTurn(reply)).toEqual({ chat: "Message failed: that model isn't available.", log: reply });
  });

  it.each(["one repair attempt", "-1 repair attempts", "1.5 repair attempts", "1 repair attempts", "2 repair attempt", "1 repair attempt; password=fixture"]) (
    "does not accept verification copy outside the producer's exact grammar: %s", (count) => {
      const reply = `Message stopped: an independent check rejected the final answer after ${count}.\nDetails withheld.`;
      expect(chatReplyForFailedTurn(reply)).toEqual({ chat: "Message stopped.", log: reply });
    },
  );
});

describe("the args a sender's chat runner gets", () => {
  it("drops --turn-timeout and its value, and keeps every other flag", () => {
    expect(gatewaySenderArgs(["--allow", "42", "--turn-timeout", "30", "--backend", "echo", "--new-session"], { keepExplicitSession: true }))
      .toEqual(["--allow", "42", "--backend", "echo", "--new-session"]);
  });
});
