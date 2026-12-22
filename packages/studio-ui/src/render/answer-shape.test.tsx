// The answer rules (STUDIO-10X §6.4 item 5, calm rule 12): an output reads as what it says, never as a runtime record;
// markdown is text nodes only (no markup from a model is ever parsed).
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AnswerView } from "../story/AnswerView.js";
import { answerShape, answerText } from "./answer-shape.js";
import { inline, Markdown, markdownBlocks } from "./Markdown.js";

describe("answerShape", () => {
  it("reads a string as text, and a string holding a JSON object as its fields", () => {
    expect(answerShape("Order A-1001 is on its way.")).toEqual({ kind: "text", text: "Order A-1001 is on its way.", fields: [] });
    expect(answerShape('{"route":"note","reason":"lost"}')).toEqual({ kind: "fields", fields: [{ key: "route", value: "note" }, { key: "reason", value: "lost" }] });
    expect(answerShape("")).toEqual({ kind: "empty" });
  });

  it("shows an agent step's content only, never its ids, tool results or learning counts", () => {
    const record = { id: "run_1", agentId: "write-reply", sessionId: "thread_1", traceId: "trace_1", content: "Refunded.", toolResults: [{}], learningItems: 1, memoriesWritten: 0 };
    const shape = answerShape(record);
    expect(shape).toEqual({ kind: "text", text: "Refunded.", fields: [] });
    const html = renderToStaticMarkup(<AnswerView agent="Support" output={record} />);
    for (const word of ["agentId", "learningItems", "memoriesWritten", "run_1", "trace_1"]) expect(html).not.toContain(word);
  });

  it("shows a decision step's record in plain labels without its kind, node id or approval id", () => {
    const record = { kind: "approval", nodeId: "refund", approvalId: "refund-gate", approved: true, reason: "Under the limit", input: {} };
    const html = renderToStaticMarkup(<AnswerView agent="Support" output={record} />);
    for (const word of ["nodeId", "approvalId", "refund-gate", ">kind<", ">approved<"]) expect(html).not.toContain(word);
    expect(html).toContain("<dt>Approved</dt>");
    expect(html).toContain("<dt>Reason</dt>");
    expect(html).toContain("Under the limit");
    const waited = renderToStaticMarkup(<AnswerView agent="Support" output={{ kind: "wait", nodeId: "ask", resumeKey: "k", resumed: true, value: { size: "M" } }} />);
    for (const word of ["nodeId", "resumeKey", "resumed", ">kind<"]) expect(waited).not.toContain(word);
    expect(waited).toContain("<dt>Answer</dt>");
  });

  it("parses a content that holds JSON into fields, and keeps an object's other plain fields under its text", () => {
    expect(answerShape({ content: '{"route":"refund"}', agentId: "a" })).toEqual({ kind: "fields", fields: [{ key: "route", value: "refund" }] });
    expect(answerShape({ answer: "Done.", confidence: 0.9 })).toEqual({ kind: "text", text: "Done.", fields: [{ key: "confidence", value: 0.9 }] });
  });

  it("reads chat messages as the last assistant message, and text parts as their text", () => {
    expect(answerShape([{ role: "user", content: "hi" }, { role: "assistant", content: "Hello!" }])).toMatchObject({ kind: "text", text: "Hello!" });
    expect(answerShape([{ type: "text", text: "a" }, { type: "text", text: "b" }])).toMatchObject({ kind: "text", text: "a\n\nb" });
  });

  it("makes a key/value card of any other object, and says answers as plain text for copying", () => {
    const shape = answerShape({ route: "fast", lane: { id: "DHL" } });
    expect(shape.kind).toBe("fields");
    expect(answerText(shape)).toBe('route: fast\nlane: {"id":"DHL"}');
  });
});

describe("Markdown", () => {
  it("splits paragraphs, lists, headings and code fences", () => {
    expect(markdownBlocks("Hello\nthere\n\n- one\n- two\n\n1. a\n## Title\n```\ncode\n```").map((block) => block.kind))
      .toEqual(["paragraph", "list", "list", "heading", "code"]);
  });

  it("renders **bold** and `code`, and never markup from the text", () => {
    expect(inline("a **b** `c`").length).toBe(4);
    const html = renderToStaticMarkup(<Markdown text={'<img src=x onerror="alert(1)"> **ok** [link](javascript:alert(1))'} />);
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(html).toContain("<strong>ok</strong>");
    expect(html).not.toContain("<a ");
  });
});

describe("file parts", () => {
  it("opens no URL but http and https, and keeps other part lists as JSON", () => {
    const shape = answerShape([
      { type: "image", url: "data:image/png;base64,iVBORw0KGgo=" }, { type: "file", filename: "x.html", url: "javascript:alert(1)" },
      { type: "file", filename: "r.pdf", url: "https://example.test/r.pdf" }
    ]);
    const [fromData, byScript, remote] = shape.kind === "text" ? shape.files ?? [] : [];
    expect(fromData).toMatchObject({ type: "image", bytes: undefined, unreadable: false });
    expect(fromData).not.toHaveProperty("url");
    expect(byScript).toMatchObject({ name: "x.html", bytes: undefined, unreadable: false });
    expect(byScript).not.toHaveProperty("url");
    expect(remote).toMatchObject({ name: "r.pdf", url: "https://example.test/r.pdf" });
    expect(answerShape([{ type: "file", data: "AA==" }, { type: "event", name: "e", payload: {} }]).kind).toBe("json");
  });

  it("copies a file-only answer as its file line, its name without hidden characters", () => {
    expect(answerText(answerShape([{ type: "file", filename: "re\u202Eport.txt", data: "AAAA" }]))).toBe("File: report.txt (3 bytes)");
  });
});

describe("tool results", () => {
  it("reads a tool step's result record as what the tool returned", () => {
    expect(answerShape({ id: "tool_call_1", name: "sync_crm", ok: true, content: { synced: true }, metadata: { durationMs: 3 } }))
      .toEqual({ kind: "fields", fields: [{ key: "synced", value: true }] });
  });
});
