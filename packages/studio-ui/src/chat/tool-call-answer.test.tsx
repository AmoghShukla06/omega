// A tool call row in Chat shows an answer as words, not as a JSON block: an ask's answer (or, for an ask that got no
// answer, its plain message) and a result that is one text field read as text, with the raw JSON one click away. The
// row's labels wrap rather than clip, and each carries its full words as a tooltip.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioAskOutcome, StudioChatToolCall } from "@omega/studio-protocol/client";
import { ToolCallRow } from "./ToolCallRow.js";
import { askAnswerPreview, toolAnswer } from "./tool-answer.js";

const outcome = (extra: Partial<StudioAskOutcome>): StudioAskOutcome => ({
  status: "done", code: null, agentId: "travel-desk", agentName: "Travel Desk", sent: 1, limit: 2, runId: "run_travel_1", open: false, ...extra
});
const call = (extra: Partial<StudioChatToolCall>): StudioChatToolCall => ({
  id: "call_ask_1", name: "ask_agent", arguments: { agent: "travel-desk", request: "Which train?" }, ok: true, result: null, error: null, ...extra
});
const ANSWER = "Take the 09:12 to Lyon.\nIt arrives at 11:05.";
const ANSWERED = call({
  ask: outcome({}),
  result: { askId: "ask_1", status: "done", agent: { id: "travel-desk", name: "Travel Desk" }, answer: ANSWER, runId: "run_travel_1", message: "Travel Desk answered." }
});
const row = (value: StudioChatToolCall) => renderToStaticMarkup(<ul><ToolCallRow call={value} /></ul>);
const decode = (html: string) => html.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");

describe("toolAnswer: the words a tool call's result reads as", () => {
  it("an ask's answer, for ask_agent and ask_agent_result", () => {
    expect(toolAnswer(ANSWERED)).toEqual({ heading: "Answer", text: ANSWER });
    expect(toolAnswer({ ...ANSWERED, name: "ask_agent_result" })).toEqual({ heading: "Answer", text: ANSWER });
  });

  it("an ask that got no answer: its message, refused and not sent each in their own words", () => {
    const refused = call({
      ask: outcome({ status: "refused", code: "ask_refused_by_target", agentName: "Payroll" }),
      result: { askId: "ask_2", status: "refused", agent: { id: "payroll", name: "Payroll" }, code: "ask_refused_by_target", message: "Payroll does not take asks from Trip Planner." }
    });
    expect(toolAnswer(refused)).toEqual({ heading: "Result", text: "Payroll does not take asks from Trip Planner." });
    const notSent = call({
      ask: outcome({ status: "not_sent", code: "ask_run_limit", sent: 2, limit: 2 }),
      result: { askId: "ask_3", status: "refused", agent: { id: "travel-desk", name: "Travel Desk" }, code: "ask_run_limit", message: "This request sent 2 of 2 asks." }
    });
    expect(toolAnswer(notSent)).toEqual({ heading: "Result", text: "This request sent 2 of 2 asks." });
    expect(row(refused)).toContain("Refused by policy · Payroll did not receive the question");
    expect(row(notSent)).toContain("Not sent · ask limit 2 of 2");
  });

  it("a result that is one text field, for any tool", () => {
    expect(toolAnswer(call({ name: "search", result: { text: "Three trains a day." } }))).toEqual({ heading: "Result", text: "Three trains a day." });
  });

  it("nothing for a result with no single text: the row keeps its JSON", () => {
    expect(toolAnswer(call({ name: "search", result: { hits: 3, text: "x" } }))).toBeUndefined();
    expect(toolAnswer(call({ name: "search", result: "plain words" }))).toBeUndefined();
    expect(toolAnswer(call({ ask: outcome({ status: "open" }), result: { askId: "ask_4", status: "running", agent: { id: "travel-desk", name: "Travel Desk" } } }))).toBeUndefined();
    expect(toolAnswer(call({ result: { answer: "   " }, ask: outcome({}) }))).toBeUndefined();
  });
});

describe("askAnswerPreview: an answered ask's answer as one line", () => {
  it("reads the answer on one line, the full answer kept", () => {
    expect(askAnswerPreview(ANSWERED.result)).toEqual({ line: "Take the 09:12 to Lyon. It arrives at 11:05.", full: ANSWER });
  });

  it("cuts a line over 140 characters to 139 with an ellipsis", () => {
    const long = `${"word ".repeat(40)}end`;
    const preview = askAnswerPreview({ status: "done", answer: long })!;
    expect(preview.line).toHaveLength(140);
    expect(preview.line.endsWith("…")).toBe(true);
    expect(askAnswerPreview({ status: "done", answer: "x".repeat(140) })!.line).toBe("x".repeat(140));
  });

  it("nothing for an ask that got no answer, or a result with no answer text", () => {
    expect(askAnswerPreview({ status: "timed_out", open: true, message: "Travel Desk was still working." })).toBeUndefined();
    expect(askAnswerPreview({ status: "done", answer: "  " })).toBeUndefined();
    expect(askAnswerPreview(null)).toBeUndefined();
    expect(askAnswerPreview(["done"])).toBeUndefined();
  });
});

describe("ToolCallRow: an answer reads as words", () => {
  it("shows the ask's answer as text, with the raw JSON behind a Raw JSON disclosure", () => {
    const html = row(ANSWERED);
    expect(html).toContain('<h3 class="section-title">Answer</h3>');
    expect(html).toContain(`<p class="chat-call-answer" data-testid="chat-call-answer">${ANSWER}</p>`);
    expect(html).toMatch(/<details class="chat-call-raw"><summary>Raw JSON<\/summary><pre class="value">\{/);
    expect(html.indexOf("chat-call-answer")).toBeLessThan(html.indexOf("Raw JSON"));
  });

  it("keeps the JSON block for a result with no single text", () => {
    const html = row(call({ name: "search", result: { hits: 3, text: "x" } }));
    expect(html).not.toContain("Raw JSON");
    expect(html).toContain('<pre class="value">{');
  });

  it("puts each label's full words in a tooltip", () => {
    const html = decode(row({ ...ANSWERED, name: "ask_agent_result", id: "call_0123456789abcdefghijklmnopqrstuvwxyz" }));
    expect(html).toContain('title="ask_agent_result"');
    expect(html).not.toContain("Call id"); // the call id is internal, not shown even as a tooltip
    expect(html).toContain('title="Answered by Travel Desk"');
  });
});

describe("chat.css: a tool call row's labels wrap rather than clip", () => {
  const css = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "chat.css"), "utf8");
  it("its summary wraps, its names break anywhere, and its status words wrap", () => {
    expect(css).toMatch(/\.chat-call summary \{[^}]*flex-wrap: wrap/);
    expect(css).toMatch(/\.chat-call-name, \.chat-call-id \{[^}]*overflow-wrap: anywhere/);
    expect(css).toMatch(/\.chat-call summary \.status-mark \{[^}]*white-space: normal/);
    expect(css).toMatch(/\.chat-call-answer \{[^}]*white-space: pre-wrap/);
  });
});

describe("an answer over the server's size limit", () => {
  const PREFIX = "Take the 09:12 to Lyon. ".repeat(9);
  const CUT = call({ ask: outcome({}), result: { studioTruncated: true, preview: '{"askId":"ask_1","status":"done"', characters: 18_204, answer: PREFIX } });
  it("reads as the answer's first characters, from the call's done outcome", () => {
    expect(toolAnswer(CUT)).toEqual({ heading: "Answer", text: PREFIX });
    expect(askAnswerPreview(CUT.result, CUT.ask)?.full).toBe(PREFIX);
    expect(askAnswerPreview(CUT.result, CUT.ask)?.line.length).toBeLessThanOrEqual(140);
  });
  it("has no answer words without a done outcome", () => {
    const open = { ...CUT, ask: outcome({ status: "timed_out", open: true }) };
    expect(toolAnswer(open)).toBeUndefined();
    expect(askAnswerPreview(open.result, open.ask)).toBeUndefined();
    expect(askAnswerPreview(CUT.result)).toBeUndefined();
  });
});
