import type { JsonObject, RunOutput, ToolResult } from "@omega/core";
import stringWidth from "string-width";
import { describe, expect, it } from "vitest";

import {
  TOOL_SECRET_NOTICE_MAX_COLUMNS,
  formatRememberSecretsNotice,
  formatToolSecretNotice,
  pickToolResultRedaction,
  rememberSecretsMasked,
  toolSecretNotice,
  toolSecretNoticeLines,
  toolSecretNoticeTarget
} from "./tool-secret-notice.js";
import { renderSuccessfulTurnOutput } from "./turn-output.js";

/**
 * the line the chat prints when the secret screen (`redactToolResultSecrets`) masked a tool's result before
 * the model read it, and the line after a turn whose `remember` fact held a masked span. The fake token is built from
 * parts at test time; no piece of it is in a test name or a line.
 */

const BODY = ["Q7mZ", "r2Vx", "K9pL", "w4Tn", "H8sB", "e3Yc", "J6uD", "f5Rg", "N1kW"].join("");
const token = (body: string) => "gh" + "p_" + body;
const PIECES = Array.from({ length: BODY.length - 5 }, (_, index) => BODY.slice(index, index + 6));
const leakedPieces = (text: string) => PIECES.filter((piece) => text.includes(piece));

type Event = { readonly kind: string; readonly data: JsonObject };
const finished = (callId: string): Event => ({ kind: "tool.finished", data: { name: "file_read", callId, ok: true } });
const replayed = (callId: string): Event => ({ kind: "tool.replayed", data: { name: "file_read", callId } });
const redacted = (callId: string, data: JsonObject): Event => ({ kind: "tool.result.redacted", data: { name: "file_read", callId, ...data } });

describe("formatToolSecretNotice", () => {
  it("names how many secrets, where, and the detector without its secret. prefix", () => {
    expect(formatToolSecretNotice({ redactions: 1, spans: 1, detectors: ["secret.github-token"], fields: 0 }, "handbook.md"))
      .toBe("1 secret masked in handbook.md before the model saw it (github-token)");
    expect(formatToolSecretNotice({ redactions: 1, spans: 2, detectors: ["secret.github-token"], fields: 0 }, "handbook.md"))
      .toBe("2 secrets masked in handbook.md before the model saw it (github-token)");
  });

  it("names a field masked by its name alone", () => {
    expect(formatToolSecretNotice({ redactions: 1, spans: 0, detectors: [], fields: 1 }, "Read"))
      .toBe("1 secret-named field masked in Read before the model saw it");
    expect(formatToolSecretNotice({ redactions: 2, spans: 0, detectors: [], fields: 2 }, "Read"))
      .toBe("2 secret-named fields masked in Read before the model saw it");
  });

  it("is undefined when nothing was masked", () => {
    expect(formatToolSecretNotice({ redactions: 0, spans: 0, detectors: [], fields: 0 }, "Read")).toBeUndefined();
  });

  it("(viii) masks a secret-shaped basename, and cuts a 200-character one so the line stays within 110 columns", () => {
    const secretTarget = toolSecretNoticeTarget("file_read", { path: `notes/${token(BODY)}.md` });
    const line = formatToolSecretNotice({ redactions: 1, spans: 1, detectors: ["secret.github-token"], fields: 0 }, secretTarget)!;
    expect(leakedPieces(line)).toEqual([]);
    expect(line).toMatch(/^1 secret masked in .*\.md before the model saw it \(github-token\)$/);

    const long = toolSecretNoticeTarget("file_read", { path: `docs/${"a".repeat(196)}.md` });
    const cut = formatToolSecretNotice({ redactions: 1, spans: 1, detectors: ["secret.github-token"], fields: 0 }, long)!;
    expect([...cut].length).toBeLessThanOrEqual(TOOL_SECRET_NOTICE_MAX_COLUMNS);
    expect(TOOL_SECRET_NOTICE_MAX_COLUMNS).toBe(110);
    expect(cut).toContain("…");
    expect(cut).toMatch(/^1 secret masked in a+… before the model saw it \(github-token\)$/);
  });

  it("screens the whole path before it takes the basename, so a labelled value with a slash in it prints no piece", () => {
    const value = ["Hunt3r2", "Sekr1tPart99"];
    const target = toolSecretNoticeTarget("file_read", { path: `password=${value.join("/")}` });
    expect(target).not.toContain(value[1]);
    expect(target).not.toContain(value[0]);
  });

  it("measures wide characters as two columns, so a wide target keeps the line within 110 columns", () => {
    const wide = toolSecretNoticeTarget("file_read", { path: `/tmp/${"\u2705".repeat(200)}.md` });
    const line = formatToolSecretNotice({ redactions: 1, spans: 1, detectors: ["secret.github-token"], fields: 0 }, wide)!;
    expect(stringWidth(line)).toBeLessThanOrEqual(110);
  });

  it("takes the path argument's basename, else the tool's display name", () => {
    expect(toolSecretNoticeTarget("file_read", { path: "docs/handbook.md" })).toBe("handbook.md");
    expect(toolSecretNoticeTarget("file_read", { path: "C:\\docs\\handbook.md" })).toBe("handbook.md");
    expect(toolSecretNoticeTarget("file_read", {})).toBe("Read");
    expect(toolSecretNoticeTarget("web_fetch", undefined)).toBe(toolSecretNoticeTarget("web_fetch", { url: "https://example.com" }));
    expect(toolSecretNoticeTarget("file_read", { path: "a\nb\u001b[31m.md" })).not.toMatch(/[\n\u001b]/);
  });
});

describe("pickToolResultRedaction", () => {
  it("(vi) GUARD: an edited-arguments event before the call's tool.finished is not the result's", () => {
    const events = [redacted("c1", { redactions: 1, spans: 1, detectors: ["secret.github-token"], fields: 0 }), finished("c1")];
    expect(pickToolResultRedaction(events, "c1")).toBeUndefined();
  });

  it("reads the event recorded after the call's tool.finished, and after a replay's tool.replayed", () => {
    const after = { redactions: 1, spans: 1, detectors: ["secret.github-token"], fields: 0 };
    expect(pickToolResultRedaction([finished("c1"), redacted("c1", after)], "c1")).toMatchObject(after);
    expect(pickToolResultRedaction([replayed("c1"), redacted("c1", after)], "c1")).toMatchObject(after);
    expect(pickToolResultRedaction([finished("c1"), redacted("c2", after)], "c1")).toBeUndefined();
  });

  it("does not sum: the last event after the boundary wins, and an earlier turn's call with the same id is not read", () => {
    const first = { redactions: 1, spans: 1, detectors: ["secret.github-token"], fields: 0 };
    const last = { redactions: 1, spans: 2, detectors: ["secret.github-token"], fields: 0 };
    expect(pickToolResultRedaction([finished("c1"), redacted("c1", first), redacted("c1", last)], "c1")).toMatchObject(last);
    expect(pickToolResultRedaction([finished("c1"), redacted("c1", first), finished("c1")], "c1")).toBeUndefined();
  });
});

describe("toolSecretNotice", () => {
  const result = (metadata?: JsonObject): ToolResult => ({ id: "c1", name: "file_read", ok: true, content: { content: "x" }, ...(metadata !== undefined ? { metadata } : {}) });
  const events = [finished("c1"), redacted("c1", { redactions: 1, spans: 1, detectors: ["secret.github-token"], fields: 0 })];

  it("prints the line for the call's own result screen", () => {
    expect(toolSecretNotice(result(), { path: "handbook.md" }, events)).toBe("1 secret masked in handbook.md before the model saw it (github-token)");
  });

  it("prints nothing for a reviewer's answer, which is not tool output", () => {
    expect(toolSecretNotice(result({ reviewerResponded: true }), { path: "handbook.md" }, events)).toBeUndefined();
  });
});

describe("the remember line (d)", () => {
  it("counts the masked spans the model copied into the fact, with their detectors", () => {
    expect(rememberSecretsMasked("token [REDACTED:secret.github-token] and [REDACTED:secret.github-token]")).toEqual({ count: 2, detectors: ["secret.github-token"] });
    expect(rememberSecretsMasked("deploys run on Fridays")).toBeUndefined();
    expect(rememberSecretsMasked("an email [REDACTED:pii.email]")).toBeUndefined();
  });

  it("prints one line after a turn whose remember results report masked spans, and none otherwise", () => {
    const remember = (content: JsonObject): ToolResult => ({ id: "r1", name: "remember", ok: true, content });
    expect(formatRememberSecretsNotice([remember({ ok: true, id: "m1", secretsMasked: { count: 1, detectors: ["secret.github-token"] } })]))
      .toBe("memory: stored with 1 secret masked (github-token)");
    expect(formatRememberSecretsNotice([remember({ ok: true, id: "m1", secretsMasked: { count: 2, detectors: ["secret.github-token"] } })]))
      .toBe("memory: stored with 2 secrets masked (github-token)");
    expect(formatRememberSecretsNotice([remember({ ok: true, id: "m1" })])).toBeUndefined();
    expect(formatRememberSecretsNotice([{ id: "x", name: "file_read", ok: true, content: { secretsMasked: { count: 1, detectors: ["secret.github-token"] } } }])).toBeUndefined();
  });
});

describe("line mode (e)", () => {
  it("prints the same line after the reply when the turn's trace holds the result screen's event", () => {
    const buffer: string[] = [];
    const run = {
      id: "run-1",
      agentId: "omega-chat",
      sessionId: "session-1",
      content: "Section 3 covers deploys.",
      messages: [{ role: "assistant", content: "", toolCalls: [{ id: "c1", name: "file_read", arguments: { path: "docs/handbook.md" } }] }],
      toolResults: [{ id: "c1", name: "file_read", ok: true, content: { content: "x" } }],
      learningItems: [],
      memoriesWritten: [],
      traceId: "trace-1"
    } as unknown as RunOutput;
    renderSuccessfulTurnOutput({
      io: { stdout: { write: (value: string) => { buffer.push(value); return true; } }, color: false },
      json: false, isTty: false, turnRich: false, turnLiveStream: false, streamed: "",
      turn: 1, line: "Read handbook.md", events: [], run, content: "Section 3 covers deploys.",
      toolCalls: [{ id: "c1", name: "file_read", argumentKeys: ["path"] }], attempt: 1, sessionCost: { priced: false, usd: 0 },
      traceEvents: [finished("c1"), redacted("c1", { redactions: 1, spans: 1, detectors: ["secret.github-token"], fields: 0 })]
    });
    expect(buffer.join("")).toContain("  1 secret masked in handbook.md before the model saw it (github-token)\n");
  });

  it("keeps the indented line within 110 columns for a long file name", () => {
    const lines = toolSecretNoticeLines(
      { toolResults: [{ id: "c1", name: "file_read", ok: true, content: {} }], messages: [{ role: "assistant", content: "", toolCalls: [{ id: "c1", name: "file_read", arguments: { path: `${"b".repeat(200)}.md` } }] }] } as unknown as RunOutput,
      [finished("c1"), redacted("c1", { redactions: 1, spans: 1, detectors: ["secret.github-token"], fields: 0 })],
      2
    );
    expect(lines).toHaveLength(1);
    expect(stringWidth(`  ${lines[0]!}`)).toBeLessThanOrEqual(110);
  });
});
