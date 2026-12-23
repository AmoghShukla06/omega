// The reply for a failed or cancelled run: first person, from structured fields only; withheld files are counted and named by file name.
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHANNEL_APPROVED_FAILED, CHANNEL_REFUSED_NEXT, CHANNEL_REFUSED_REASON, CHANNEL_RUN_TEXT, CHANNEL_SETUP_NEXT, CHANNEL_SETUP_REASON, channelRunClosing, channelRunEnding, channelRunFailure, channelRunNotice, channelRunText, incompleteLine, markedIncomplete } from "./channel-send.js";
import { openFence } from "./channel-files.js";
import type { ChannelRunFailure } from "./channel-send.js";
import { fileNotSentNotice } from "@omega/gateway";
import { maskKnownCredentialValues } from "@omega/core";
import { WITHHELD_NAMES_MAX, channelFilename, plainFilename, splitReplyOutput, withheldSummary } from "./channel-files.js";

afterEach(() => { vi.unstubAllEnvs(); });
const BANNED = /\b(never|until|yet|always|still|now)\b|no longer/i;
const b64 = (text: string) => Buffer.from(text).toString("base64");
const fileOut = (filename: string, type = "image") => ({ type, data: b64("data"), mimeType: "image/png", filename });
const failed = (failure: Parameters<typeof channelRunNotice>[1]) => channelRunNotice("failed", failure);
// What a chat client reads as a link: label characters joined by dots. The defang character sits between a dot and the label before it.
const LINK_TOKEN = /[\p{L}\p{N}_-]+(?:[.\u3002\uff0e\uff61][\p{L}\p{N}_-]+)+/u;
const defanged = (text: string) => text.replace(/\u200b/g, "");

describe("channelRunFailure", () => {
  it("reads the stop reason, then the last failed step's kind", () => {
    expect(channelRunFailure({ stopReason: { kind: "step_limit", stepLimit: 25 } })).toEqual({ kind: "step_limit", stepLimit: 25 });
    expect(channelRunFailure({ stopReason: { kind: "step_limit" } })).toEqual({ kind: "step_limit" });
    expect(channelRunFailure({ stopReason: { kind: "step_limit", stepLimit: 1.5 } })).toEqual({ kind: "step_limit" });
    const step = (kind: string, status = "failed") => ({ kind, status });
    expect(channelRunFailure({ steps: [step("agent", "succeeded"), step("tool")] })).toEqual({ kind: "tool" });
    expect(channelRunFailure({ steps: [step("agent")] })).toEqual({ kind: "step", opaque: true });
    expect(channelRunFailure({ steps: [step("workflow")] })).toEqual({ kind: "subtask", opaque: true });
    expect(channelRunFailure({ steps: [step("map")] })).toEqual({ kind: "subtask", opaque: true });
    expect(channelRunFailure({ steps: [step("decision")] })).toEqual({ kind: "step" });
    expect(channelRunFailure({ steps: [] })).toEqual({ kind: "step" });
    expect(channelRunFailure({})).toEqual({ kind: "step" });
  });
  it("reads own data fields only: a getter or an inherited value is never run", () => {
    let ran = false;
    const hostile = { get stopReason() { ran = true; return { kind: "step_limit" }; }, get steps() { ran = true; return []; } };
    expect(channelRunFailure(hostile)).toEqual({ kind: "step" });
    const proto = Object.create({ stopReason: { kind: "step_limit", stepLimit: 3 } });
    expect(channelRunFailure(proto)).toEqual({ kind: "step" });
    expect(ran).toBe(false);
  });
});

describe("channelRunNotice", () => {
  it("each category, in the first person, with the next step", () => {
    expect(failed({ failure: { kind: "tool" } })).toBe("I could not finish this request because one of my tools failed. Send your message again to retry.");
    expect(failed({ failure: { kind: "subtask" } })).toBe("I could not finish this request because one of my sub-tasks failed. Send your message again to retry.");
    expect(failed({ failure: { kind: "step" } })).toBe("I could not finish this request because something failed partway through. Send your message again to retry.");
    expect(failed(undefined)).toBe("I could not finish this request because something failed partway through. Send your message again to retry.");
    expect(failed({ failure: { kind: "step_limit", stepLimit: 25 } })).toBe(
      "I could not finish this request: the task needed more than the 25 steps I can take for one request. Ask for a smaller part of the task, or send your message again to retry.");
    expect(failed({ failure: { kind: "step_limit" } })).toBe(
      "I could not finish this request: the task needed more steps than I can take for one request. Ask for a smaller part of the task, or send your message again to retry.");
  });
  it("is undefined for any other status", () => {
    for (const status of ["succeeded", "waiting", "running", undefined, 3]) expect(channelRunNotice(status)).toBeUndefined();
  });
  it("cancelled, with and without held-back output", () => {
    expect(channelRunNotice("cancelled")).toBe("This request was stopped before it finished. Send your message again to run it.");
    expect(channelRunNotice("cancelled", { output: [{ type: "text", text: "half" }] })).toBe(
      "This request was stopped before it finished, so what I had written was not sent. Send your message again to run it.");
  });
  it("held back: text only, one file, three files, both; a native { error } output holds nothing back", () => {
    const tool = { failure: { kind: "tool" as const } };
    expect(failed({ ...tool, output: [{ type: "text", text: "half an answer" }] })).toBe(
      "I could not finish this request because one of my tools failed, so what I had written was not sent. Send your message again to retry.");
    expect(failed({ ...tool, output: [fileOut("half-done-chart.png")] })).toSatisfy((text: string) => defanged(text).includes("failed, so half-done-chart.png was not sent. Send"));
    expect(defanged(failed({ ...tool, output: [fileOut("a.png"), fileOut("b.png"), fileOut("c.png")] })!)).toBe("No files were sent. I could not finish this request because one of my tools failed.\n\nNot sent: a.png, b.png and c.png.\n\nSend your message again to retry.");
    expect(defanged(failed({ ...tool, output: [{ type: "text", text: "half" }, fileOut("chart.png")] })!)).toBe(
      "I could not finish this request because one of my tools failed, so chart.png was not sent. Send your message again to retry.");
    expect(failed({ ...tool, output: { error: "Provider said: secret detail" } })).toBe("I could not finish this request because one of my tools failed. Send your message again to retry.");
  });
  it("a text output, an error string or a studio error is never shown", () => {
    const text = failed({ failure: { kind: "step" }, output: "SECRET unfinished text" })!;
    expect(text).not.toContain("SECRET");
    expect(failed({ failure: { kind: "step" }, output: [{ type: "text", text: "SECRET half" }] })).not.toContain("SECRET");
  });
  it("no person-visible string has never, until, yet, always, no longer or now", () => {
    const strings = [CHANNEL_APPROVED_FAILED, channelRunNotice("cancelled")!, channelRunNotice("cancelled", { output: [fileOut("a.png"), { type: "text", text: "x" }] })!,
      ...(["tool", "subtask", "step", "step_limit"] as const).flatMap(kind => [failed({ failure: { kind } })!, failed({ failure: { kind, ...(kind === "step_limit" ? { stepLimit: 3 } : {}) }, output: [{ type: "text", text: "x" }, fileOut("a.png"), fileOut("b.png")] })!])];
    for (const value of strings) expect(value).not.toMatch(BANNED);
  });
});

describe("withheld file names (names only, in the reply to the run's own conversation)", () => {
  it("names are the file name only, on one line, plain text: no path, markup, link, mention, control or bidi characters", () => {
    const output = [fileOut("../../etc/<b>*bold*</b>.png"), fileOut("[x](https://evil.example/a)@here #general.png"), fileOut("line\nbreak‮exe.png"), fileOut("a\u0000b⁦c.png")];
    const names = withheldSummary(output).names;
    expect(names).toHaveLength(4);
    for (const name of names) {
      expect(name).not.toMatch(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩\n]/);
      expect(name).not.toMatch(/[\[\]()<>*_~`|\\#@:/]/);
      expect(name).not.toContain("etc");
    }
    const notice = failed({ failure: { kind: "tool" }, output })!;
    expect(notice.split("\n\n")).toHaveLength(3); // the lead, the Not sent: roll call and the next step, each on one line
    for (const paragraph of notice.split("\n\n")) expect(paragraph).not.toContain("\n");
    expect(notice).not.toMatch(/https?:|@here|\]\(/);
  });
  it("a name is cut at 60 characters", () => {
    const [name] = withheldSummary([fileOut(`${"x".repeat(300)}.png`)]).names;
    expect(name!.length).toBeLessThanOrEqual(60);
  });
  it("more than 5 files list 5 names and then and N more; every file is counted", () => {
    const output = Array.from({ length: 23 }, (_unused, index) => fileOut(`chart-${index + 1}.png`));
    expect(withheldSummary(output).names).toHaveLength(WITHHELD_NAMES_MAX);
    const notice = failed({ failure: { kind: "tool" }, output })!;
    expect(defanged(notice)).toContain("\n\nNot sent: chart-1.png,");
    expect(defanged(notice)).toContain("chart-5.png and 18 more.\n\nSend");
    expect(defanged(notice)).not.toContain("chart-6.png");
  });
  it("a name that is a known credential value is masked", () => {
    const secret = "fixtureCredentialValueABCDEFGHIJKLMNOP0123456789";
    vi.stubEnv("FIXTURE_SERVICE_API_KEY", secret);
    const notice = failed({ failure: { kind: "tool" }, output: [fileOut(`${secret}.png`)] })!;
    expect(notice).not.toContain("ABCDEFGHIJKLMNOP0123456789");
  });
  it("a part with no data is not counted, and an unnamed file is counted but not named", () => {
    expect(withheldSummary([{ type: "image", url: "https://example.test/a.png" }, { type: "file", data: b64("x") }])).toEqual({ text: false, files: 1, names: [] });
  });
});

describe("withheld file names are never a link (fi-sec R3, condition 2)", () => {
  const LINKY = ["evil.com", "report.pdf.example.org", "a.b.example", "www.evil.test", "1.2.3.4", "evil\u3002com", "evil\uff0ecom", "x@evil.com", "http://evil.com/a.png", "chart.png"];
  it("a name that looks like a domain or URL has no auto-link token in the notice", () => {
    for (const name of LINKY) {
      for (const status of ["failed", "cancelled"] as const) {
        const notice = channelRunNotice(status, { failure: { kind: "tool" }, output: [fileOut(name)] })!;
        const listed = notice.slice(notice.indexOf(", so ") + ", so ".length, notice.lastIndexOf(" was not sent."));
        expect(listed, name).not.toBe("");
        expect(listed, name).not.toMatch(LINK_TOKEN);
      }
    }
  });
  it("the defanged name keeps its visible characters, and the rest of the notice reads as before", () => {
    const notice = failed({ failure: { kind: "tool" }, output: [fileOut("report.pdf.example.org")] })!;
    expect(defanged(notice)).toContain(", so report.pdf.example.org was not sent.");
    expect(notice.startsWith("I could not finish this request because one of my tools failed, so ")).toBe(true);
    expect(notice.endsWith(" was not sent. Send your message again to retry.")).toBe(true);
    expect(notice).not.toMatch(BANNED);
  });
  it("names in a list, past the cap of 5, and at the length cap carry no link token either", () => {
    const output = Array.from({ length: 23 }, (_unused, index) => fileOut(`s${index}.evil.com`));
    const listed = failed({ failure: { kind: "tool" }, output })!;
    expect(listed.replace(/\d+ files/, "")).not.toMatch(LINK_TOKEN);
    const [long] = withheldSummary([fileOut(`${"a.".repeat(200)}com`)]).names;
    expect(Array.from(long!).length).toBeLessThanOrEqual(60);
    expect(long!).not.toMatch(LINK_TOKEN);
    expect(long!.endsWith("\u200b")).toBe(false);
  });
  it("the credential masker still runs first, so a dotted credential is masked before the name is defanged", () => {
    const secret = "fixture.Credential.ValueABCDEFGHIJKLMNOP0123456789";
    vi.stubEnv("FIXTURE_SERVICE_API_KEY", secret);
    const notice = failed({ failure: { kind: "tool" }, output: [fileOut(`${secret}.png`)] })!;
    expect(defanged(notice)).not.toContain("ABCDEFGHIJKLMNOP0123456789");
  });
});

// Any auto-link token: labels joined by a dot or a dot lookalike, a `://` (also with slash lookalikes), a scheme word with its colon, or `www.`.
const DOT_LIKE = "[.\\u2024\\ufe52\\uff0e\\u3002\\uff61]", SLASH_LIKE = "[/\\u2215\\u2044\\u29f8\\uff0f]";
const ANY_LINK_TOKEN = new RegExp(`[\\p{L}\\p{N}_-]+(?:${DOT_LIKE}[\\p{L}\\p{N}_-]+)+|:${SLASH_LIKE}{2}|\\b(?:https?|hxxps?|ftp):|\\bwww${DOT_LIKE}`, "iu");

describe("withheld file names fold lookalike characters before the zero-width spaces (one defang with the Not attached notice)", () => {
  const LOOKALIKE = ["evil.com/x", "evil\u2024com", "evil\ufe52com", "evil\uff0ecom", "hxxp://evil.test/x", "evil.com\u2215x", "evil\u2024com\uff0fx", "www\ufe52evil\u2024test"];
  it("the same names in a failed or cancelled run's notice have no auto-link token", () => {
    for (const name of LOOKALIKE) {
      for (const status of ["failed", "cancelled"] as const) {
        const notice = channelRunNotice(status, { failure: { kind: "tool" }, output: [fileOut(name)] })!;
        expect(notice, name).toContain(" was not sent. ");
        expect(notice, name).not.toMatch(ANY_LINK_TOKEN);
      }
    }
  });
  it("U+2024, U+FE52 and U+FF0E fold to a dot and the fullwidth slash to a slash, each with a zero-width space before it", () => {
    expect(withheldSummary([fileOut("evil\u2024com"), fileOut("evil\ufe52com"), fileOut("evil\uff0ecom")]).names)
      .toEqual(["evil\u200b.com", "evil\u200b.com", "evil\u200b.com"]);
    // The fullwidth slash folds to a slash before the last path segment is taken, as for evil.com/x.
    expect(withheldSummary([fileOut("evil\u2024com\uff0fx"), fileOut("evil.com/x")]).names).toEqual(["x", "x"]);
    expect(withheldSummary([fileOut("evil.com\u2215x\u2044y\u29f8z"), fileOut("evil\uff61com")]).names)
      .toEqual(["evil\u200b.com\u200b\u2215x\u200b\u2044y\u200b\u29f8z", "evil\u200b\u3002com"]);
  });
  it("fullwidth markup characters fold first, so they are cleaned like their ASCII forms", () => {
    const [name] = withheldSummary([fileOut("\uff3bx\uff3d\uff08y\uff09\uff20here\uff1a\uff03general\uff0epng")]).names;
    expect(name).toBe("x-y--here--general\u200b.png");
  });
  it("a plain report.pdf keeps its visible characters: only a zero-width space before the dot", () => {
    expect(withheldSummary([fileOut("report.pdf")]).names).toEqual(["report\u200b.pdf"]);
    expect(failed({ failure: { kind: "tool" }, output: [fileOut("report.pdf")] })).toBe(
      "I could not finish this request because one of my tools failed, so report\u200b.pdf was not sent. Send your message again to retry.");
  });
  it("the credential masker runs on the name as given, on the folded name, and again after the markup is cleaned", () => {
    const seen: string[] = [];
    const mask = (text: string) => { seen.push(text); return text.replace(/fixtureKey\.Value42/g, "[masked]"); };
    expect(plainFilename("fixtureKey.Value42.png", mask)).toBe("-masked-\u200b.png");
    expect(seen[0]).toBe("fixtureKey.Value42.png");
    seen.length = 0;
    expect(plainFilename("\uff46ixtureKey\uff0eValue42.png", mask)).toBe("-masked-\u200b.png");
    expect(seen.slice(0, 2)).toEqual(["\uff46ixtureKey\uff0eValue42.png", "fixtureKey.Value42.png"]);
  });
  it("the length cap counts the added characters, and the name does not end in a zero-width space", () => {
    const [long] = withheldSummary([fileOut(`${"a\u2024".repeat(200)}com`)]).names;
    expect(Array.from(long!).length).toBeLessThanOrEqual(60);
    expect(long!).not.toMatch(ANY_LINK_TOKEN);
    expect(long!.endsWith("\u200b")).toBe(false);
  });
});

describe("the Not attached notice of a reply file folds before the markup is cleaned", () => {
  it("fullwidth markup in a reply file name is dropped like its ASCII form, so the fold cannot make a link or markup", () => {
    const parts = splitReplyOutput([{ type: "file", data: "!!!!", filename: "\uff3bReset\uff3d\uff08mailto\uff1aa\uff20b\uff09\uff0a\uff0abold\uff0a\uff0a\uff1cx\uff1e.pdf" }])!;
    expect(parts.notSent.map(item => item.filename)).toEqual(["Reset(mailto:a@b)boldx.pdf"]);
    const notice = fileNotSentNotice(parts.notSent);
    expect(notice).toBe("Not attached: Reset(mailto\u200b:a@b)boldx\u200b.pdf (file). The file data was damaged. Ask me to make it again.");
    expect(notice).not.toMatch(/[\[\]*<>`~|]/);
  });
  it("a U+FEFF next to a dot is dropped and the zero-width space goes before the dot, on both paths", () => {
    const parts = splitReplyOutput([{ type: "file", data: "!!!!", filename: "login\ufeff.evil\ufeff.com" }])!;
    expect(fileNotSentNotice(parts.notSent)).toContain("Not attached: login\u200b.evil\u200b.com (file).");
    expect(withheldSummary([fileOut("login\ufeff.evil.\ufeffcom")]).names).toEqual(["login\u200b.evil\u200b.com"]);
  });
});

const FIXTURE_KEY = "fixtureCredentialValueABCDEFGHIJKLMNOP0123456789";
const splitKey = (mark: string) => `${FIXTURE_KEY.slice(0, 20)}${mark}${FIXTURE_KEY.slice(20)}.png`;
const visible = (text: string) => text.replace(/[\p{Cf}]/gu, "");
const PNG_DATA = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");

describe("file names go through one sanitizer", () => {
  const MARKS = [["U+200B", "\u200b"], ["U+FEFF", "\ufeff"], ["U+202E", "\u202e"]] as const;
  for (const [label, mark] of MARKS) {
    it(`a known key split by ${label} in a withheld file name is masked in a cancelled notice`, () => {
      vi.stubEnv("FIXTURE_SERVICE_API_KEY", FIXTURE_KEY);
      const notice = channelRunNotice("cancelled", { output: [fileOut(splitKey(mark))] })!;
      expect(visible(notice)).not.toContain(FIXTURE_KEY);
      expect(notice).toContain("redacted");
      expect(notice).not.toContain("\u202e");
    });
    it(`a known key split by ${label} in a withheld file name is masked in a step limit notice`, () => {
      vi.stubEnv("FIXTURE_SERVICE_API_KEY", FIXTURE_KEY);
      const notice = failed({ failure: { kind: "step_limit", stepLimit: 40 }, output: [fileOut(splitKey(mark))] })!;
      expect(visible(notice)).not.toContain(FIXTURE_KEY);
      expect(notice).toContain("redacted");
      expect(notice).not.toContain("\u202e");
    });
    it(`a known key split by ${label} in a damaged reply file name is masked in the Not attached notice`, () => {
      vi.stubEnv("FIXTURE_SERVICE_API_KEY", FIXTURE_KEY);
      const parts = splitReplyOutput([{ type: "file", data: "!!!!", filename: splitKey(mark) }])!;
      expect(visible(parts.notSent[0]!.filename)).not.toContain(FIXTURE_KEY);
      expect(parts.notSent[0]!.filename).toContain("redacted");
      const notice = fileNotSentNotice(parts.notSent);
      expect(visible(notice)).not.toContain(FIXTURE_KEY);
      expect(notice).toContain("redacted");
      expect(notice).not.toContain("\u202e");
    });
    it(`a known key split by ${label} in an attachment name is masked and the name has no format characters`, () => {
      vi.stubEnv("FIXTURE_SERVICE_API_KEY", FIXTURE_KEY);
      const parts = splitReplyOutput([{ type: "image", data: PNG_DATA, mimeType: "image/png", filename: splitKey(mark) }])!;
      const name = parts.files[0]!.filename;
      expect(name).not.toMatch(/\p{Cf}/u);
      expect(name).not.toContain(FIXTURE_KEY);
      expect(name).toContain("redacted");
    });
  }
  it("a right-to-left override in an attachment name is dropped, so the name reads as written", () => {
    const parts = splitReplyOutput([{ type: "image", data: PNG_DATA, mimeType: "image/png", filename: "invoice\u202efdp.exe" }])!;
    expect(parts.files[0]!.filename).toBe("invoicefdp.exe");
  });
  it("a right-to-left override in a damaged reply file name is dropped from the Not attached notice", () => {
    const parts = splitReplyOutput([{ type: "file", data: "!!!!", filename: "invoice\u202efdp.exe" }])!;
    const notice = fileNotSentNotice(parts.notSent);
    expect(notice).toContain("Not attached: invoicefdp\u200b.exe (");
    expect(notice).not.toContain("\u202e");
  });
});

describe("a guard, policy or credential refusal shows the withheld file count only", () => {
  const three = [fileOut("a1.png"), fileOut("a2.png"), fileOut("a3.png")];
  it("a failed agent step lists no names", () => {
    const failure = channelRunFailure({ steps: [{ kind: "agent", status: "failed" }] });
    expect(failed({ failure, output: three })).toBe(
      "None of the 3 files were sent. I could not finish this request because something failed partway through.\n\nSend your message again to retry.");
  });
  it("a cancelled run whose output carries a blocked guardrail lists no names", () => {
    const output = { content: three, guardrails: [{ guardrailId: "g", stage: "output", severity: "high", action: "blocked", reason: "r" }] };
    expect(channelRunNotice("cancelled", { output })).toBe(
      "None of the 3 files were sent. This request was stopped before it finished.\n\nSend your message again to run it.");
  });
  it("a step limit run with a rejected approval step is a refusal and lists no names", () => {
    const failure = channelRunFailure({ stopReason: { kind: "step_limit", stepLimit: 40 }, steps: [{ kind: "tool", status: "failed", metadata: { failure: "approval_rejected" } }] });
    expect(failure.refused).toBe(true);
    expect(failed({ failure, output: three })).toBe(
      "None of the 3 files were sent. I could not finish this request: the task needed more than the 40 steps I can take for one request.\n\nAsk for a smaller part of the task, or send your message again to retry.");
  });
  it("a step limit run with a refused tool result in a step output lists no names", () => {
    const failure = channelRunFailure({ stopReason: { kind: "step_limit", stepLimit: 40 },
      steps: [{ kind: "tool", status: "failed", output: { toolResults: [{ id: "t", name: "x", ok: false, content: [], metadata: { refusal: true } }] } }] });
    expect(failure.refused).toBe(true);
    expect(failed({ failure, output: three })).toBe(
      "None of the 3 files were sent. I could not finish this request: the task needed more than the 40 steps I can take for one request.\n\nAsk for a smaller part of the task, or send your message again to retry.");
  });
});

describe("withheld names are capped at five, each at sixty characters", () => {
  it("seven withheld files list five names and then and 2 more", () => {
    expect(WITHHELD_NAMES_MAX).toBe(5);
    const output = Array.from({ length: 7 }, (_unused, index) => fileOut(`a${index + 1}.png`));
    expect(defanged(channelRunNotice("cancelled", { output })!)).toBe(
      "No files were sent. This request was stopped before it finished.\n\nNot sent: a1.png, a2.png, a3.png, a4.png, a5.png and 2 more.\n\nSend your message again to run it.");
  });
  it("a 90-character name is listed as 59 characters and an ellipsis", () => {
    const notice = channelRunNotice("cancelled", { output: [fileOut("n".repeat(90))] })!;
    expect(defanged(notice)).toContain(`, so ${"n".repeat(59)}\u2026 was not sent.`);
  });
});

describe("a policy or credential refusal recorded on a step shows the withheld file count only", () => {
  const three = [fileOut("a1.png"), fileOut("a2.png"), fileOut("a3.png")];
  const TOOL_COUNT_ONLY = "None of the 3 files were sent. I could not finish this request because one of my tools failed.\n\nSend your message again to retry.";
  const resultWith = (metadata: Record<string, unknown>) => ({ id: "t", name: "x", ok: false, content: [], metadata });
  const MARKERS: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ["a tool guardrail denial", { guardrailDenied: "fixture-guard" }],
    ["a denied tool", { runtimeToolDenied: true }],
    ["a pre-action authorization denial", { preActionDenied: true }],
    ["a sandbox syscall denial", { syscallDenied: true }],
    ["a rejected tool approval", { approval: { required: true, approved: false } }],
    ["a provider decline", { runtimeNotRun: "provider_declined" }],
    ["a named refusal", { refusal: "subagent_depth_limit" }]
  ];
  for (const [label, metadata] of MARKERS) {
    it(`${label} in an agent step's tool results makes a later tool failure count only`, () => {
      const failure = channelRunFailure({ steps: [{ kind: "agent", status: "succeeded", output: { toolResults: [resultWith(metadata)] } }, { kind: "tool", status: "failed" }] });
      expect(failure.refused).toBe(true);
      expect(failed({ failure, output: three })).toBe(TOOL_COUNT_ONLY);
    });
  }
  it("a denial in a tool step's own result counts only", () => {
    const failure = channelRunFailure({ steps: [{ kind: "tool", status: "succeeded", toolResult: resultWith({ runtimeToolDenied: true }) }, { kind: "tool", status: "failed" }] });
    expect(failure.refused).toBe(true);
    expect(failed({ failure, output: three })).toBe(TOOL_COUNT_ONLY);
  });
  it("a denial in a tool step's output metadata counts only", () => {
    const failure = channelRunFailure({ steps: [{ kind: "tool", status: "succeeded", output: { metadata: { preActionDenied: true } } }, { kind: "tool", status: "failed" }] });
    expect(failure.refused).toBe(true);
    expect(failed({ failure, output: three })).toBe(TOOL_COUNT_ONLY);
  });
  const HANDLED: ReadonlyArray<readonly [string, string]> = [["a refused gateway key", "ONE_KEY_INVALID"], ["a denied key scope", "ONE_KEY_SCOPE_DENIED"],
    ["a blocked guardrail", "guardrail_blocked"], ["a model refusal", "OMEGA_MODEL_REFUSAL"]];
  for (const [label, code] of HANDLED) {
    it(`a credential or guard failure handled by an error edge (${label}) makes a later failure count only`, () => {
      const failure = channelRunFailure({ steps: [
        { kind: "agent", status: "succeeded", errorHandled: { error: { kind: "agent", attempts: 1, name: "Error", code }, by: "errorEdges" } },
        { kind: "tool", status: "failed" }] });
      expect(failure.refused).toBe(true);
      expect(failed({ failure, output: three })).toBe(TOOL_COUNT_ONLY);
    });
  }
  it("a failed run whose output carries a blocked guardrail lists no names", () => {
    const output = { content: three, guardrails: [{ guardrailId: "g", stage: "output", severity: "high", action: "blocked", reason: "r" }] };
    // Output-only evidence hides names but does not identify the terminal reason.
    expect(failed({ failure: { kind: "tool" }, output })).toBe(TOOL_COUNT_ONLY);
  });
  it("a tool guardrail that discarded a draft lists no names", () => {
    const output = { content: three, guardrails: [{ guardrailId: "g", stage: "tool_call", severity: "high", action: "redacted", reason: "r", draftDisposition: "discarded" }] };
    expect(channelRunNotice("cancelled", { output })).toBe(
      "None of the 3 files were sent. This request was stopped before it finished.\n\nSend your message again to run it.");
  });
});

describe("a failure with no refusal names the withheld files", () => {
  const three = [fileOut("a1.png"), fileOut("a2.png"), fileOut("a3.png")];
  it("a tool error or timeout names them", () => {
    const failure = channelRunFailure({ steps: [{ kind: "tool", status: "failed", attempts: 3 }] });
    expect(failure.refused).toBeUndefined();
    expect(defanged(failed({ failure, output: three })!)).toBe(
      "No files were sent. I could not finish this request because one of my tools failed.\n\nNot sent: a1.png, a2.png and a3.png.\n\nSend your message again to retry.");
  });
  it("a run limit names them", () => {
    const failure = channelRunFailure({ steps: [{ kind: "workflow", status: "failed", metadata: { failure: "run_limit_exceeded" } }] });
    expect(failure.refused).toBeUndefined();
    expect(defanged(failed({ failure, output: three })!)).toBe(
      "No files were sent. I could not finish this request because one of my sub-tasks failed.\n\nNot sent: a1.png, a2.png and a3.png.\n\nSend your message again to retry.");
  });
  it("a step limit names them", () => {
    const failure = channelRunFailure({ stopReason: { kind: "step_limit", stepLimit: 40 }, steps: [{ kind: "agent", status: "succeeded", output: { toolResults: [] } }] });
    expect(failure).toEqual({ kind: "step_limit", stepLimit: 40 });
    expect(defanged(failed({ failure, output: three })!)).toContain("\n\nNot sent: a1.png, a2.png and a3.png.\n\nAsk for");
  });
  it("a cancelled run with a failed agent step names them", () => {
    expect(defanged(channelRunNotice("cancelled", { failure: channelRunFailure({ steps: [{ kind: "agent", status: "failed" }] }), output: three })!)).toBe(
      "No files were sent. This request was stopped before it finished.\n\nNot sent: a1.png, a2.png and a3.png.\n\nSend your message again to run it.");
  });
});

describe("the sixty character cut", () => {
  it("counts the zero-width spaces the link-safe step adds and keeps none before the ellipsis", () => {
    const [name] = withheldSummary([fileOut("a.".repeat(45))]).names;
    expect(Array.from(name!).length).toBeLessThanOrEqual(60);
    expect(Array.from(name!).length).toBeGreaterThanOrEqual(58);
    expect(name!.endsWith("\u2026")).toBe(true);
    expect(name!).not.toMatch(/\u200b\u2026$/u);
    expect(name!).not.toMatch(LINK_TOKEN);
  });
  it("cuts at a whole character", () => {
    const [name] = withheldSummary([fileOut("\u{1f600}".repeat(90))]).names;
    expect(Array.from(name!).length).toBe(60);
    expect(name!.isWellFormed()).toBe(true);
    expect(name).toBe(`${"\u{1f600}".repeat(59)}\u2026`);
  });
  it("leaves a name of sixty characters whole", () => {
    expect(withheldSummary([fileOut("n".repeat(60))]).names).toEqual(["n".repeat(60)]);
  });
});

describe("a labelled link's label goes through the sanitizer", () => {
  for (const links of ["markdown", "plain"] as const) {
    it(`${links}: a right-to-left override is dropped from the label`, () => {
      const { text } = splitReplyOutput([{ type: "file", url: "https://example.test/r.pdf", filename: "invoice\u202efdp.exe" }], { links })!;
      expect(text).not.toMatch(/\p{Cf}/u);
      expect(text).toContain("invoicefdp.exe");
    });
    it(`${links}: a known key split by a zero-width space is masked in the label`, () => {
      vi.stubEnv("FIXTURE_SERVICE_API_KEY", FIXTURE_KEY);
      const { text } = splitReplyOutput([{ type: "file", url: "https://example.test/r.pdf", filename: splitKey("\u200b") }], { links })!;
      expect(visible(text)).not.toContain(FIXTURE_KEY);
      expect(text).toContain("redacted");
    });
  }
});

describe("the masker sees the name as given and again after the markup is cleaned", () => {
  it("a known value that NFKC changes is masked in the attachment name and in a withheld name", () => {
    const folding = "fixtureCredential\u00b2\u00b5Value\ufb01ABCDEF0123456789";
    vi.stubEnv("FIXTURE_SERVICE_API_KEY", folding);
    const parts = splitReplyOutput([{ type: "image", data: PNG_DATA, mimeType: "image/png", filename: `${folding}.png` }])!;
    expect(parts.files[0]!.filename).toBe("redacted.png");
    const [name] = withheldSummary([fileOut(`${folding}.png`)], maskKnownCredentialValues).names;
    expect(defanged(name!)).toBe("redacted.png");
  });
  it("a known key split by a markup character is masked once the character is dropped", () => {
    vi.stubEnv("FIXTURE_SERVICE_API_KEY", FIXTURE_KEY);
    for (const mark of ["*", "<", "`", "[", "|"]) {
      const split = `${FIXTURE_KEY.slice(0, 20)}${mark}${FIXTURE_KEY.slice(20)}.png`;
      const sent = splitReplyOutput([{ type: "image", data: PNG_DATA, mimeType: "image/png", filename: split }, { type: "file", data: "!!!!", filename: split },
        { type: "file", url: "https://example.test/r.pdf", filename: split }])!;
      expect(sent.files[0]!.filename).toBe("redacted.png");
      expect(sent.notSent[0]!.filename).toBe("redacted.png");
      expect(sent.text).not.toContain(FIXTURE_KEY);
      expect(sent.text).toContain("redacted");
      const [name] = withheldSummary([fileOut(split)], maskKnownCredentialValues).names;
      expect(visible(name!)).not.toContain(FIXTURE_KEY);
    }
  });
  it("plainFilename calls the masker on the folded name and again on the cleaned name", () => {
    const seen: string[] = [];
    const mask = (text: string) => { seen.push(text); return text.replace(/fixtureKeyValue42/g, "[masked]"); };
    expect(plainFilename("fixtureKey*Value42.png", mask)).toBe("fixtureKey-Value42\u200b.png");
    expect(seen).toContain("fixtureKey*Value42.png");
    expect(seen).toContain("fixtureKey-Value42.png");
    expect(seen.length).toBeGreaterThanOrEqual(2);
  });
});

describe("a refusal that leaves no mark on the failed step shows the count only", () => {
  const three = [fileOut("a1.png"), fileOut("a2.png"), fileOut("a3.png")];
  it("a cancelled run with a refusal recorded on a step lists no names", () => {
    const failure = channelRunFailure({ steps: [{ kind: "agent", status: "succeeded", output: { toolResults: [{ id: "t", name: "x", ok: false, content: [], metadata: { runtimeToolDenied: true } }] } }] });
    expect(channelRunNotice("cancelled", { failure, output: three })).toBe(
      "None of the 3 files were sent. This request was stopped before it finished.\n\nSend your message again to run it.");
  });
  for (const kind of ["workflow", "map"]) {
    it(`a failed ${kind} step, whose child refusal is not carried to the parent, lists no names`, () => {
      const failure = channelRunFailure({ steps: [{ kind, status: "failed", childRuns: [{ status: "failed" }] }] });
      expect(failed({ failure, output: three })).toBe(
        "None of the 3 files were sent. I could not finish this request because one of my sub-tasks failed.\n\nSend your message again to retry.");
    });
  }
  it("a failed agent step before a later failed tool step in the same superstep lists no names", () => {
    const failure = channelRunFailure({ steps: [{ kind: "agent", status: "failed", superstep: 0 }, { kind: "tool", status: "failed", superstep: 0 }] });
    expect(failed({ failure, output: three })).toBe(
      "None of the 3 files were sent. I could not finish this request because something failed partway through.\n\nSend your message again to retry.");
  });
});

describe("the cut keeps whole visible characters", () => {
  it("a flag or a keycap is not split by the sixty character cut", () => {
    for (const unit of ["\u{1f1fa}\u{1f1f8}", "1\ufe0f\u20e3"]) {
      const [name] = withheldSummary([fileOut(unit.repeat(40))]).names;
      expect(Array.from(name!).length).toBeLessThanOrEqual(60);
      expect(name!.endsWith("\u2026")).toBe(true);
      const kept = name!.slice(0, -1);
      expect(kept.length % unit.length).toBe(0);
      expect(kept).toBe(unit.repeat(kept.length / unit.length));
    }
  });
});

describe("the invisible-character drop does not depend on RegExp.prototype", () => {
  it("a replaced Symbol.replace or exec after load does not keep a right-to-left override", () => {
    const proto = RegExp.prototype as unknown as Record<PropertyKey, unknown>, replace = proto[Symbol.replace], exec = proto.exec;
    try {
      proto[Symbol.replace] = function (this: RegExp, text: string) { return text; };
      proto.exec = () => null;
      const name = channelFilename("invoice\u202efdp.exe", "file", "", { mask: text => text });
      expect(name).toBe("invoicefdp.exe");
    } finally { proto[Symbol.replace] = replace; proto.exec = exec; }
  });
});

describe("graded fix F1: a refused run says a safety or policy check stopped it, with a next step that can work, when core records the refusal", () => {
  const three = [fileOut("a1.png"), fileOut("a2.png"), fileOut("a3.png")];
  const REFUSED_THREE = "None of the 3 files were sent. I could not finish this request because a safety or policy check stopped it.\n\nIf you think the check is wrong, ask your admin to review it.";
  const BLOCK = 'Guardrail "visitor-records" blocked the answer: Blocked by the "visitor-records" guardrail.';
  it("F1: a failed run with a recorded policy refusal gives the refusal reason and counts the files", () => {
    const output = { content: three, guardrails: [{ guardrailId: "g", stage: "output", severity: "high", action: "blocked", reason: "r" }] };
    expect(failed({ failure: channelRunFailure({ steps: [{ kind: "agent", status: "failed", metadata: { refusal: { kind: "policy" } } }] }), output })).toBe(REFUSED_THREE);
    expect(failed({ failure: { kind: "tool", refused: true, stoppedBy: "policy" }, output })).toBe(REFUSED_THREE);
  });
  it("F1: a refusal recorded on the failed step itself gives the refusal reason, not the failed tool's", () => {
    const failure = channelRunFailure({ steps: [{ kind: "tool", status: "failed", metadata: { refusal: { kind: "policy" } }, toolResult: { id: "t", name: "x", ok: false, content: [], metadata: { guardrailDenied: "g" } } }] });
    expect(failure.stoppedBy).toBe("policy");
    expect(failed({ failure, output: three })).toBe(REFUSED_THREE);
  });
  it("F1 (fi-sec P2): a NATIVE failed record (output: { error }) whose agent step error reads as a guardrail block counts only, with the neutral reason", () => {
    // The record keeps only the error's message (packages/core/src/workflow.ts:2210, :2281): a tool's raised error reads the same.
    const run = { steps: [{ nodeId: "lakeside-helper", kind: "agent", status: "failed", error: BLOCK }], output: { error: BLOCK } };
    const failure = channelRunFailure(run);
    expect(failure).toEqual({ kind: "step", refused: true, opaque: true });
    expect(channelRunNotice("failed", { failure, output: run.output })).toBe("I could not finish this request because something failed partway through. Send your message again to retry.");
  });
  it("F1: the failed step's error alone, or output.error alone, marks a native refusal", () => {
    expect(channelRunFailure({ steps: [{ kind: "agent", status: "failed", error: BLOCK }] }).refused).toBe(true);
    expect(channelRunFailure({ output: { error: BLOCK } }).refused).toBe(true);
    expect(channelRunFailure({ steps: [{ kind: "agent", status: "failed" }], output: { error: BLOCK } }).refused).toBe(true);
  });
  it("F1 (fi-sec P2): refusal-like text carried up from a child workflow or map run counts only, with no cause", () => {
    const child = `Workflow step review failed in child workflow wf-child: Map step each failed at item 2 (child workflow wf-item): ${BLOCK}`;
    expect(channelRunFailure({ steps: [{ kind: "workflow", status: "failed", error: child }], output: { error: child } })).toEqual({ kind: "subtask", refused: true, opaque: true });
  });
  // Key and setup refusals, and gateway answers that are not a policy, are covered by the lens-fix tests below.
  const MESSAGES: ReadonlyArray<readonly [string, string]> = [
    ["a gateway permission denial", "The gateway refused this request. (403 permission_denied for 'fixture')"],
    ["a model refusal", "Model m-1 from provider fixture refused the response (content_filter)."],
    ["a denied tool the provider cannot leave out", "Agent helper denies web_search, which provider fixture cannot leave out (provider_always_searches)."]
  ];
  for (const [label, message] of MESSAGES) {
    it(`F1 (fi-sec P2): ${label} in a native failed record counts only, with the neutral reason`, () => {
      const failure = channelRunFailure({ steps: [{ kind: "agent", status: "failed", error: message }], output: { error: message } });
      expect(failure.refused).toBe(true);
      expect(channelRunNotice("failed", { failure, output: { error: message } })).toBe("I could not finish this request because something failed partway through. Send your message again to retry.");
    });
  }
  it("F1: a tool step's own error text is not read, even when it reads like a guardrail block", () => {
    const failure = channelRunFailure({ steps: [{ kind: "tool", status: "failed", error: BLOCK }], output: { error: BLOCK } });
    expect(failure).toEqual({ kind: "tool" });
    expect(failed({ failure, output: three })).toBe(
      "No files were sent. I could not finish this request because one of my tools failed.\n\nNot sent: a1\u200b.png, a2\u200b.png and a3\u200b.png.\n\nSend your message again to retry.");
  });
  it("F1: a provider-like error without a refusal gets the neutral reason and retry advice", () => {
    const failure = channelRunFailure({ steps: [{ kind: "agent", status: "failed", error: "Provider fixture timed out after 30000 ms." }], output: { error: "Provider fixture timed out after 30000 ms." } });
    expect(failure.refused).toBeUndefined();
    expect(channelRunNotice("failed", { failure, output: { error: "x" } })).toBe("I could not finish this request because something failed partway through. Send your message again to retry.");
  });
  it("F1: a step whose failure is a plain one (a run limit, a hook) is not read as a refusal", () => {
    expect(channelRunFailure({ steps: [{ kind: "agent", status: "failed", error: BLOCK, metadata: { failure: "step_hook_failed" } }] }).refused).toBeUndefined();
  });
  it("F1: the error is read from own data fields only: a getter or an inherited error is not run", () => {
    let ran = false;
    const step = Object.create({ error: BLOCK }, { kind: { value: "agent", enumerable: true }, status: { value: "failed", enumerable: true } });
    const output = { get error() { ran = true; return BLOCK; } };
    expect(channelRunFailure({ steps: [step], output }).refused).toBeUndefined();
    expect(ran).toBe(false);
  });
  it("F1: the refusal wording names no file, says no retry, and avoids the banned words", () => {
    const notice = failed({ failure: { kind: "step", refused: true, stoppedBy: "policy" }, output: three })!;
    expect(notice).toBe(REFUSED_THREE);
    expect(notice).not.toMatch(/a1|a2|a3|retry|again/);
    expect(notice).not.toMatch(BANNED);
  });
  it("F1: a step limit with a refusal keeps the step limit reason; a cancelled refused run keeps the cancelled wording", () => {
    const failure = channelRunFailure({ stopReason: { kind: "step_limit", stepLimit: 40 }, steps: [{ kind: "agent", status: "failed", error: BLOCK }] });
    expect(failed({ failure, output: three })).toBe(
      "None of the 3 files were sent. I could not finish this request: the task needed more than the 40 steps I can take for one request.\n\nAsk for a smaller part of the task, or send your message again to retry.");
    expect(channelRunNotice("cancelled", { failure: { kind: "step", refused: true }, output: three })).toBe(
      "None of the 3 files were sent. This request was stopped before it finished.\n\nSend your message again to run it.");
  });
});

describe("graded fix F2: the closing sentences of Slack, Teams and Telegram", () => {
  it("F2: one sentence per status says how to try again, and names the files the run held back", () => {
    expect(defanged(channelRunText("failed", [fileOut("chart.png")])!)).toBe(
      "I could not finish this request because something failed partway through, so chart.png was not sent. Send your message again the same way to retry.");
    expect(defanged(channelRunText("cancelled", { content: [fileOut("chart.png")] })!)).toBe(
      "This request was stopped before it finished, so chart.png was not sent. Send your message again the same way to run it.");
    expect(channelRunText("failed", { error: "x" })).toBe(CHANNEL_RUN_TEXT.failed);
    expect(channelRunText("cancelled", [{ type: "text", text: "half" }])).toBe(CHANNEL_RUN_TEXT.cancelled);
    expect(channelRunText("succeeded", [fileOut("chart.png")])).toBeUndefined();
    expect(CHANNEL_RUN_TEXT).toEqual({
      failed: "I could not finish this request because something failed partway through. Send your message again the same way to retry.",
      cancelled: "This request was stopped before it finished. Send your message again the same way to run it."
    });
    expect(channelRunText("failed")).toBe(CHANNEL_RUN_TEXT.failed);
    expect(channelRunText("cancelled")).toBe(CHANNEL_RUN_TEXT.cancelled);
  });
  it("F2: the sentences carry no run detail, no jargon and none of the banned words", () => {
    for (const sentence of [...Object.values(CHANNEL_RUN_TEXT), channelRunText("failed", [fileOut("a.png")])!, channelRunText("cancelled", [fileOut("a.png")])!]) {
      expect(sentence).not.toMatch(/\bthe run\b|[0-9]/i);
      expect(sentence).not.toMatch(BANNED);
      expect(sentence).not.toContain("attached");
    }
  });
  it("F2: under a kept preview the sentence names the promised files that did not come", () => {
    expect(defanged(markedIncomplete("Building the weekly ops report and the queue chart now.", "failed", 4096, true, channelRunText("failed", [fileOut("report.pdf")])))).toBe(
      "Building the weekly ops report and the queue chart now.\n\nStopped: I could not finish this request because something failed partway through, so report.pdf was not sent. Send your message again the same way to retry.");
    expect(channelRunClosing(channelRunText("cancelled", [fileOut("a.png")])!)).toBe(`Cancelled: ${channelRunText("cancelled", [fileOut("a.png")])!}`);
  });
  it("F2: under a kept preview a run with no files ends with the sentence alone", () => {
    expect(markedIncomplete("Building the weekly ops report and the queue chart now.", "failed", 4096, true, channelRunText("failed"))).toBe(
      "Building the weekly ops report and the queue chart now.\n\nStopped: I could not finish this request because something failed partway through. Send your message again the same way to retry.");
  });
});

describe("grade r1 fix c: a streamed channel's failed sentence names the cause class from the run's end state and what was not sent", () => {
  const RETRY = " Send your message again the same way to retry.";
  const s9 = [{ type: "text", text: "Building the weekly ops report and the queue chart now." }, fileOut("lakeside-weekly-report.pdf", "file"), fileOut("queue-depth.png")];
  it("c: a run with no recorded cause says so neutrally and names the files that were not sent (s8, s9)", () => {
    expect(defanged(channelRunText("failed", [{ type: "text", text: "Partial analysis before the error." }, fileOut("half-done-chart.png")], channelRunFailure({}))!)).toBe(
      `I could not finish this request because something failed partway through, so half-done-chart.png was not sent.${RETRY}`);
    expect(defanged(channelRunText("failed", s9, channelRunFailure({}))!)).toBe(
      `No files were sent. I could not finish this request because something failed partway through.\n\nNot sent: lakeside-weekly-report.pdf and queue-depth.png.\n\n${RETRY.trimStart()}`);
  });
  it("c: each recorded cause class gives its reason; nothing is invented", () => {
    const one = [fileOut("chart.png")];
    expect(defanged(channelRunText("failed", one, channelRunFailure({ steps: [{ kind: "tool", status: "failed", error: "Tool x failed" }] }))!)).toBe(
      `I could not finish this request because one of my tools failed, so chart.png was not sent.${RETRY}`);
    expect(defanged(channelRunText("failed", one, { kind: "subtask" })!)).toBe(`I could not finish this request because one of my sub-tasks failed, so chart.png was not sent.${RETRY}`);
    expect(defanged(channelRunText("failed", one, { kind: "step_limit", stepLimit: 12 })!)).toBe(
      "I could not finish this request: the task needed more than the 12 steps I can take for one request, so chart.png was not sent. Ask for a smaller part of the task, or send your message again the same way to retry.");
    expect(channelRunText("failed", undefined, { kind: "step" })).toBe(`I could not finish this request because something failed partway through.${RETRY}`);
  });
  it("c: a refused or opaque run counts the files and names none; a refusal core recorded gives its own next step", () => {
    expect(channelRunText("failed", s9, { kind: "step", opaque: true })).toBe(
      `None of the 2 files were sent. I could not finish this request because something failed partway through.\n\n${RETRY.trimStart()}`);
    expect(channelRunText("failed", s9, { kind: "step", opaque: true, refused: true, stoppedBy: "policy" })).toBe(
      `None of the 2 files were sent. ${CHANNEL_REFUSED_REASON}\n\n${CHANNEL_REFUSED_NEXT}`);
    expect(channelRunText("failed", [fileOut("a.png")], { kind: "step", refused: true, stoppedBy: "setup" })).toBe(
      `I could not finish this request because of a problem with how I am set up, so the file was not sent.\n\n${CHANNEL_SETUP_NEXT}`);
  });
  it("c: held text alone gives no clause, since a stream may have shown it; no sentence says nothing was attached", () => {
    expect(channelRunText("failed", [{ type: "text", text: "half" }], { kind: "tool" })).toBe(`I could not finish this request because one of my tools failed.${RETRY}`);
    for (const status of ["failed", "cancelled"]) for (const output of [s9, [fileOut("a.png")], undefined]) {
      const text = channelRunText(status, output, { kind: "tool" })!;
      expect(text).not.toMatch(/nothing was attached|attached/i);
      expect(text).not.toMatch(BANNED);
    }
  });
});

describe("lens fix: the refusal reason is given only when a refusal core records ended the run; error text alone gives the failed step's reason", () => {
  const three = [fileOut("a1.png"), fileOut("a2.png"), fileOut("a3.png")];
  // Three held files counted only: the count leads, then the reason, then the next step in a paragraph of its own.
  const COUNTED = (reason: string, next: string) => `None of the 3 files were sent. ${reason}.\n\n${next.trim()}`;
  const NOTHING = "."; // a run with no file parts: the reason sentence ends with no clause about files
  const POLICY = "I could not finish this request because a safety or policy check stopped it";
  const POLICY_NEXT = " If you think the check is wrong, ask your admin to review it.";
  const SETUP = "I could not finish this request because of a problem with how I am set up";
  it("L1: a tool denial the run got past is not given as the cause of a later tool failure: tool reason, retry, count only", () => {
    const failure = channelRunFailure({ steps: [{ kind: "agent", status: "succeeded", output: { toolResults: [{ id: "t", name: "x", ok: false, content: [], metadata: { runtimeToolDenied: true } }] } },
      { kind: "tool", status: "failed", error: "fetch_dashboard timed out" }] });
    expect(failure.refused).toBe(true);
    expect(failed({ failure, output: three })).toBe(COUNTED("I could not finish this request because one of my tools failed", "Send your message again to retry."));
  });
  it("L1: a guardrail failure an error edge took over, then a later failure, keeps the later failure's reason", () => {
    const failure = channelRunFailure({ steps: [
      { kind: "agent", status: "succeeded", errorHandled: { error: { kind: "agent", attempts: 1, name: "OmegaGuardrailBlockedError", code: "guardrail_blocked" }, by: "errorEdges" } },
      { kind: "tool", status: "failed" }] });
    expect(failed({ failure, output: three })).toBe(COUNTED("I could not finish this request because one of my tools failed", "Send your message again to retry."));
  });
  const TRANSIENT: ReadonlyArray<readonly [string, string]> = [
    ["a gateway rate limit", "The gateway refused this request. (429 rate_limit_exceeded for 'fixture')"],
    ["a busy provider", "The gateway refused this request. (503 provider_busy for 'fixture')"],
    ["a gateway timeout", "The gateway refused this request. (504 gateway_timeout for 'fixture'); check whether it was applied before retrying."],
    ["an unreadable model catalogue", "The gateway model catalogue could not be read."]
  ];
  for (const [label, message] of TRANSIENT) {
    it(`L2: ${label} is not called a safety or policy check: the neutral reason and the retry advice stay, names hidden`, () => {
      const failure = channelRunFailure({ steps: [{ kind: "agent", status: "failed", error: message }], output: { error: message } });
      expect(channelRunNotice("failed", { failure, output: { content: three } })).toBe(COUNTED("I could not finish this request because something failed partway through", "Send your message again to retry."));
    });
  }
  const SETUP_ERRORS: ReadonlyArray<readonly [string, string]> = [
    ["a refused gateway key", "The gateway did not accept this key. Check it on Gateway > API Keys."],
    ["a key of the wrong kind", "This is an EE agent key; use a Gateway API key."],
    ["a key that is not a gateway key", "AGENTCC_API_KEY is set but is not a gateway key. Gateway keys start with sk-agentcc-."],
    ["a model outside the key's catalogue", "This model is not in the gateway catalogue for this key. Spec 'x': the catalogue does not list 'y'."],
    ["a guardrail with no check", 'Agent "helper" declares block guardrail "g" with no check, so nothing would enforce it. Attach a check by id.'],
    ["a refused sandbox credential", "Managed sandbox broker credential injection is disabled."]
  ];
  for (const [label, message] of SETUP_ERRORS) {
    it(`L3 (fi-sec P2): ${label} known from the error text alone gives the neutral reason and the retry, not the setup sentence`, () => {
      const failure = channelRunFailure({ steps: [{ kind: "agent", status: "failed", error: message }], output: { error: message } });
      expect(failure.stoppedBy).toBeUndefined();
      expect(channelRunNotice("failed", { failure, output: { error: message } })).not.toContain(SETUP);
      expect(channelRunNotice("failed", { failure, output: { error: message } })).toBe(`I could not finish this request because something failed partway through${NOTHING} Send your message again to retry.`);
    });
  }
  const POLICY_ERRORS: ReadonlyArray<readonly [string, string]> = [
    ["a guardrail block", 'Guardrail "visitor-records" blocked the answer: Blocked by the "visitor-records" guardrail.'],
    ["a model refusal", "Model m-1 from provider fixture refused the response (content_filter)."],
    ["a denied tool the provider cannot leave out", "Agent helper denies web_search, which provider fixture cannot leave out (provider_always_searches)."],
    ["a gateway permission denial", "The gateway refused this request. (403 permission_denied for 'fixture')"],
    ["a model the gateway does not permit", "The gateway refused this request. (403 model_not_permitted for 'fixture')"]
  ];
  for (const [label, message] of POLICY_ERRORS) {
    it(`L3 (fi-sec P2): ${label} known from the error text alone gives the neutral reason and the retry, not the policy sentence`, () => {
      const failure = channelRunFailure({ steps: [{ kind: "agent", status: "failed", error: message }], output: { error: message } });
      expect(failure.stoppedBy).toBeUndefined();
      expect(channelRunNotice("failed", { failure, output: { error: message } })).not.toContain(POLICY);
      expect(channelRunNotice("failed", { failure, output: { error: message } })).toBe(`I could not finish this request because something failed partway through${NOTHING} Send your message again to retry.`);
    });
  }
  it("L4: a failed tool step whose own result records a denial, or a rejected approval on the failed step, ended on a refusal", () => {
    const denied = channelRunFailure({ steps: [{ kind: "tool", status: "failed", metadata: { refusal: { kind: "policy" } }, toolResult: { id: "t", name: "x", ok: false, content: [], metadata: { guardrailDenied: "g" } } }] });
    expect(failed({ failure: denied, output: three })).toBe(COUNTED(POLICY, POLICY_NEXT));
    const rejected = channelRunFailure({ steps: [{ kind: "tool", status: "failed", metadata: { failure: "approval_rejected", refusal: { kind: "policy" } } }] });
    expect(failed({ failure: rejected, output: three })).toBe(COUNTED(POLICY, POLICY_NEXT));
  });
  it("L4: a refusal recorded on an earlier failed step that a later failed step followed is not the cause", () => {
    const failure = channelRunFailure({ steps: [{ kind: "agent", status: "failed", error: 'Guardrail "g" blocked the answer: r' }, { kind: "tool", status: "failed", error: "Tool publish-files failed" }] });
    expect(failed({ failure, output: three })).toBe(COUNTED("I could not finish this request because one of my tools failed", "Send your message again to retry."));
  });
});

describe("polish", () => {
  const FAILED = "I could not finish this request because something failed partway through. Send your message again the same way to retry.";
  const CANCELLED = "This request was stopped before it finished. Send your message again the same way to run it.";
  const named = (...names: string[]) => names.map(name => fileOut(name));
  it("polish: failed sentence is short and constant", () => {
    expect(CHANNEL_RUN_TEXT.failed).toBe(FAILED);
    expect(channelRunText("failed")).toBe(FAILED);
    expect(FAILED).not.toMatch(BANNED);
  });
  it("polish: cancelled sentence is short and constant", () => {
    expect(CHANNEL_RUN_TEXT.cancelled).toBe(CANCELLED);
    expect(channelRunText("cancelled")).toBe(CANCELLED);
    expect(CANCELLED).not.toMatch(BANNED);
  });
  it("polish: the closing helper labels the failed sentence Stopped: and the cancelled one Cancelled:", () => {
    expect(channelRunClosing(CHANNEL_RUN_TEXT.failed)).toBe(`Stopped: ${FAILED}`);
    expect(channelRunClosing(CHANNEL_RUN_TEXT.cancelled)).toBe(`Cancelled: ${CANCELLED}`);
  });
  it("polish: kept text ends with a blank line and the labelled sentence (s9)", () => {
    expect(markedIncomplete("Building the weekly ops report and the queue chart now.", "failed", 4096, true, CHANNEL_RUN_TEXT.failed)).toBe(
      `Building the weekly ops report and the queue chart now.\n\nStopped: ${FAILED}`);
    expect(markedIncomplete("Plan A costs less.", "failed", 4096, true, CHANNEL_RUN_TEXT.cancelled)).toBe(
      `Plan A costs less.\n\nCancelled: ${CANCELLED}`);
  });
  it("polish: a cut kept text keeps the labelled sentence whole within the limit", () => {
    const tail = `\n\nStopped: ${FAILED}`;
    const marked = markedIncomplete(`${"word ".repeat(60)}end`, "failed", tail.length + 20, true, CHANNEL_RUN_TEXT.failed);
    expect(marked.endsWith(`…${tail}`)).toBe(true);
    expect(marked.length).toBeLessThanOrEqual(tail.length + 20);
  });
  it("polish: on a Markdown channel a code block the kept text leaves open is closed before the label", () => {
    const shown = "Here is the script:\n\n```python\nimport os\nfor x in range(3):";
    expect(openFence(shown)).toBe("```");
    expect(openFence("~~~~\ncode\n~~~")).toBe("~~~~");
    expect(openFence("```js\nx\n```\ndone")).toBeUndefined();
    expect(channelRunEnding(shown, CHANNEL_RUN_TEXT.failed, true)).toBe(`${shown}\n\`\`\`\n\nStopped: ${FAILED}`);
    expect(markedIncomplete(shown, "failed", 4096, true, CHANNEL_RUN_TEXT.cancelled, true)).toBe(`${shown}\n\`\`\`\n\nCancelled: ${CANCELLED}`);
    expect(markedIncomplete(shown, "empty", 4096, true, undefined, true)).toBe(`${shown}\n\`\`\`\n\n— ${incompleteLine("empty", true)}`);
    // Telegram's end is plain text: its kept text stays as shown.
    expect(channelRunEnding(shown, CHANNEL_RUN_TEXT.failed, false)).toBe(`${shown}\n\nStopped: ${FAILED}`);
    expect(markedIncomplete(shown, "failed", 4096, true, CHANNEL_RUN_TEXT.failed)).toBe(`${shown}\n\nStopped: ${FAILED}`);
    // Closed or fenceless kept text is joined unchanged, and nothing shown gives the sentence alone.
    expect(channelRunEnding("Plan A costs less.", CHANNEL_RUN_TEXT.failed, true)).toBe(`Plan A costs less.\n\nStopped: ${FAILED}`);
    expect(channelRunEnding(undefined, CHANNEL_RUN_TEXT.failed, true)).toBe(FAILED);
    expect(channelRunEnding("", CHANNEL_RUN_TEXT.cancelled, true)).toBe(CANCELLED);
  });
  it("polish: a cut Markdown kept text closes its open block and stays within the limit", () => {
    const tail = `\n\nStopped: ${FAILED}`, max = tail.length + 40;
    const marked = markedIncomplete(`Intro\n\n\`\`\`\n${"code ".repeat(60)}`, "failed", max, true, CHANNEL_RUN_TEXT.failed, true);
    expect(marked.endsWith(`…\n\`\`\`${tail}`)).toBe(true);
    expect(marked.length).toBeLessThanOrEqual(max);
  });
  it("polish: the sentence sent alone carries no label", () => {
    expect(incompleteLine("failed", false, CHANNEL_RUN_TEXT.failed)).toBe(FAILED);
    expect(incompleteLine("failed", false, CHANNEL_RUN_TEXT.cancelled)).toBe(CANCELLED);
  });
  it("polish: the incomplete line of an empty reply keeps its dash marker", () => {
    expect(markedIncomplete("Plan A", "empty", 4096, true)).toBe("Plan A\n\n— This answer stopped before it was finished. Send your message again to retry.");
  });
  it("polish: one named held file reads <name> was not sent", () => {
    expect(failed({ failure: { kind: "tool" }, output: named("report.pdf") })).toBe(
      "I could not finish this request because one of my tools failed, so report\u200b.pdf was not sent. Send your message again to retry.");
  });
  it("polish: two named held files are joined with and", () => {
    expect(failed({ failure: { kind: "tool" }, output: named("a.png", "b.png") })).toBe(
      "No files were sent. I could not finish this request because one of my tools failed.\n\nNot sent: a\u200b.png and b\u200b.png.\n\nSend your message again to retry.");
  });
  it("polish: seven held files list five names and 2 more (s10)", () => {
    const output = named("q3-summary.pdf", "chart-a.png", "chart-b.png", "chart-c.png", "chart-d.png", "chart-e.png", "chart-f.png");
    expect(failed({ failure: { kind: "tool" }, output })).toBe(
      "No files were sent. I could not finish this request because one of my tools failed.\n\nNot sent: q3-summary\u200b.pdf, chart-a\u200b.png, chart-b\u200b.png, chart-c\u200b.png, chart-d\u200b.png and 2 more.\n\nSend your message again to retry.");
  });
  it("polish: a refusal counts the held files only (s11), one file as the file", () => {
    const failure = { kind: "step" as const, refused: true, stoppedBy: "policy" as const };
    expect(failed({ failure, output: named("a1.png", "a2.png", "a3.png") })).toBe(
      "None of the 3 files were sent. I could not finish this request because a safety or policy check stopped it.\n\nIf you think the check is wrong, ask your admin to review it.");
    expect(failed({ failure, output: named("a1.png") })).toBe(
      "I could not finish this request because a safety or policy check stopped it, so the file was not sent.\n\nIf you think the check is wrong, ask your admin to review it.");
  });
  it("polish: a refusal with nothing held back gives its reason and next step with no clause about files (s11b)", () => {
    expect(failed({ failure: { kind: "step", refused: true, stoppedBy: "policy" } })).toBe(
      "I could not finish this request because a safety or policy check stopped it. No files were sent.\n\nIf you think the check is wrong, ask your admin to review it.");
    expect(failed({ failure: { kind: "step", refused: true, stoppedBy: "setup" } })).toBe(
      "I could not finish this request because of a problem with how I am set up. No files were sent.\n\nAsk your admin to check my setup.");
  });
  it("polish: held text alone reads what I had written was not sent", () => {
    expect(failed({ failure: { kind: "tool" }, output: [{ type: "text", text: "half" }] })).toBe(
      "I could not finish this request because one of my tools failed, so what I had written was not sent. Send your message again to retry.");
  });
  it("polish: held text and files say the files clause only", () => {
    expect(failed({ failure: { kind: "tool" }, output: [{ type: "text", text: "half" }, fileOut("a.png"), fileOut("b.png")] })).toBe(
      "No files were sent. I could not finish this request because one of my tools failed.\n\nNot sent: a\u200b.png and b\u200b.png.\n\nSend your message again to retry.");
  });
  it("polish: a cancelled run with nothing held back says it was stopped with no clause about files", () => {
    expect(channelRunNotice("cancelled")).toBe("This request was stopped before it finished. Send your message again to run it.");
  });
  it("polish: a step limit with nothing held back gives its reason with no clause about files", () => {
    expect(failed({ failure: { kind: "step_limit", stepLimit: 12 } })).toBe(
      "I could not finish this request: the task needed more than the 12 steps I can take for one request. Ask for a smaller part of the task, or send your message again to retry.");
  });
  it("polish: the refusal and setup reasons keep their public text with the period", () => {
    expect(CHANNEL_REFUSED_REASON).toBe("I could not finish this request because a safety or policy check stopped it.");
    expect(CHANNEL_SETUP_REASON).toBe("I could not finish this request because of a problem with how I am set up.");
  });
  it("polish: stopped appears at most once and the old held-back words are gone", () => {
    const three = named("a1.png", "a2.png", "a3.png");
    const notices = [
      channelRunNotice("cancelled", { output: three })!, channelRunNotice("cancelled", { output: [{ type: "text", text: "x" }] })!,
      failed({ failure: { kind: "step", refused: true, stoppedBy: "policy" }, output: three })!,
      failed({ failure: { kind: "tool" }, output: [{ type: "text", text: "x" }, ...three] })!
    ];
    for (const notice of notices) {
      expect(notice.match(/stopped/g)?.length ?? 0, notice).toBeLessThanOrEqual(1);
      expect(notice, notice).not.toMatch(/the unfinished answer|I stopped partway|I did not send/);
      expect(notice, notice).not.toMatch(BANNED);
    }
  });
});

describe("fi-sec P2: the refusal kind is not chosen from a child run's or a tool's own error text", () => {
  const three = [fileOut("a1.png"), fileOut("a2.png"), fileOut("a3.png")];
  // Three held files counted only: the count leads, then the reason, then the next step in a paragraph of its own.
  const COUNTED = (reason: string, next: string) => `None of the 3 files were sent. ${reason}.\n\n${next.trim()}`;
  const NOTHING = "."; // a run with no file parts: the reason sentence ends with no clause about files
  const RETRY = " Send your message again to retry.";
  const SUBTASK = "I could not finish this request because one of my sub-tasks failed";
  // The exact opening core gives a guardrail block (packages/core/src/guardrails.ts:107), and a key refusal's opening, as a tool throws them.
  const BLOCK = 'Guardrail "visitor-records" blocked the answer: Blocked by the "visitor-records" guardrail.';
  const KEY = "The gateway did not accept this key. Check it on Gateway > API Keys.";
  // How core carries a child run's failure up to its parent step (packages/core/src/workflow-nested.ts:120-121, childError :510-513).
  const viaWorkflow = (text: string) => `Workflow step review failed in child workflow wf-child: ${text}`;
  const viaMap = (text: string) => `Map step each failed at item 2 (child workflow wf-item): ${text}`;
  const viaBoth = (text: string) => viaWorkflow(viaMap(text));
  const run = (kind: string, error: string) => ({ steps: [{ nodeId: "n", kind, status: "failed", error }], output: { error } });
  const notice = (record: ReturnType<typeof run>, output: unknown = record.output) => channelRunNotice("failed", { failure: channelRunFailure(record), output });

  for (const [label, wrap, kind] of [["a child workflow", viaWorkflow, "workflow"], ["a map item", viaMap, "map"], ["a map item in a child workflow", viaBoth, "workflow"]] as const) {
    it(`P2: ${label} whose tool step threw guardrail-shaped text gives the sub-task reason and the retry, not the policy sentence`, () => {
      const record = run(kind, wrap(BLOCK));
      const failure = channelRunFailure(record);
      expect(failure.stoppedBy).toBeUndefined();
      expect(notice(record)).toBe(`${SUBTASK}${NOTHING}${RETRY}`);
      expect(notice(record, three)).toBe(COUNTED(SUBTASK, RETRY));
    });
    it(`P2: ${label} whose tool step threw setup-shaped text gives the sub-task reason and the retry, not the setup sentence`, () => {
      const record = run(kind, wrap(KEY));
      expect(channelRunFailure(record).stoppedBy).toBeUndefined();
      expect(notice(record)).toBe(`${SUBTASK}${NOTHING}${RETRY}`);
    });
  }
  it("P2: a child failure still counts the withheld files and names none (count-only after any refusal is kept)", () => {
    const record = run("workflow", viaWorkflow(BLOCK));
    expect(channelRunFailure(record)).toMatchObject({ kind: "subtask", refused: true, opaque: true });
    expect(notice(record, three)).not.toMatch(/a1|a2|a3/);
  });
  it("P2: the run's output.error alone, carrying a child's guardrail-shaped text, gives no cause", () => {
    expect(channelRunFailure({ output: { error: viaWorkflow(BLOCK) } }).stoppedBy).toBeUndefined();
    expect(channelRunFailure({ output: { error: viaMap(KEY) } }).stoppedBy).toBeUndefined();
  });
});

describe("fi-sec P2: an agent step's raised tool error is not read for the refusal kind; core's own refusal records still are", () => {
  const three = [fileOut("a1.png"), fileOut("a2.png"), fileOut("a3.png")];
  // Three held files counted only: the count leads, then the reason, then the next step in a paragraph of its own.
  const COUNTED = (reason: string, next: string) => `None of the 3 files were sent. ${reason}.\n\n${next.trim()}`;
  const NOTHING = "."; // a run with no file parts: the reason sentence ends with no clause about files
  const RETRY = " Send your message again to retry.";
  const NEUTRAL = "I could not finish this request because something failed partway through";
  const POLICY = "I could not finish this request because a safety or policy check stopped it";
  const POLICY_NEXT = " If you think the check is wrong, ask your admin to review it.";
  const BLOCK = 'Guardrail "visitor-records" blocked the answer: Blocked by the "visitor-records" guardrail.';
  const KEY = "The gateway did not accept this key. Check it on Gateway > API Keys.";
  // An agent with toolErrors "raise" rethrows its tool's own error (packages/core/src/tools.ts:915-919); the failed step records
  // only that error's message (packages/core/src/workflow.ts:2209, :2279) and the run records it as output.error.
  const raised = (error: string) => ({ steps: [{ nodeId: "lakeside-helper", kind: "agent", status: "failed", error }], output: { error } });
  it("P2: an agent step whose raised tool error is guardrail-shaped gives the neutral reason and the retry, not the policy sentence", () => {
    const record = raised(BLOCK);
    expect(channelRunFailure(record).stoppedBy).toBeUndefined();
    expect(channelRunNotice("failed", { failure: channelRunFailure(record), output: record.output })).toBe(`${NEUTRAL}${NOTHING}${RETRY}`);
    expect(channelRunNotice("failed", { failure: channelRunFailure(record), output: three })).toBe(COUNTED(NEUTRAL, RETRY));
  });
  it("P2: an agent step whose raised tool error is setup-shaped gives the neutral reason and the retry, not the setup sentence", () => {
    const record = raised(KEY);
    expect(channelRunFailure(record).stoppedBy).toBeUndefined();
    expect(channelRunNotice("failed", { failure: channelRunFailure(record), output: record.output })).toBe(`${NEUTRAL}${NOTHING}${RETRY}`);
  });
  it("P2 control: such an error still hides the withheld file names (count only)", () => {
    expect(channelRunFailure(raised(BLOCK))).toMatchObject({ kind: "step", refused: true, opaque: true });
  });
  // The terminal field selects the reason; other recorded signals also protect file names.
  const OUTCOME = { guardrailId: "visitor-records", stage: "output", severity: "block", action: "blocked", reason: "Blocked by the \"visitor-records\" guardrail." };
  it("P2 control: a recorded policy block with a guardrail outcome in the run's output gives the policy sentence", () => {
    const run = { steps: [{ nodeId: "lakeside-helper", kind: "agent", status: "failed", metadata: { refusal: { kind: "policy" } }, error: BLOCK }] };
    expect(channelRunNotice("failed", { failure: channelRunFailure(run), output: { content: three, guardrails: [OUTCOME] } })).toBe(COUNTED(POLICY, POLICY_NEXT));
  });
  it("P2 control: a failed agent step whose own output records the blocked guardrail outcome gives the policy sentence", () => {
    const failure = channelRunFailure({ steps: [{ kind: "agent", status: "failed", metadata: { refusal: { kind: "policy" } }, error: BLOCK, output: { guardrails: [OUTCOME] } }] });
    expect(failure.stoppedBy).toBe("policy");
  });
  it("P2 control: a rejected approval and a refused tool result on the failed step give the policy sentence", () => {
    expect(channelRunFailure({ steps: [{ kind: "tool", status: "failed", metadata: { failure: "approval_rejected", refusal: { kind: "policy" } } }] }).stoppedBy).toBe("policy");
    expect(channelRunFailure({ steps: [{ kind: "tool", status: "failed", metadata: { refusal: { kind: "policy" } }, toolResult: { id: "t", name: "x", ok: false, content: [], metadata: { guardrailDenied: "g" } } }] }).stoppedBy).toBe("policy");
  });
});

describe("lens fix 4: a refusal the failed step got past is not the cause when core names a plain failure", () => {
  const three = [fileOut("a1.png"), fileOut("a2.png"), fileOut("a3.png")];
  // Core keeps a step's output when the state barrier or a parent command marks it failed (packages/core/src/workflow.ts:1537-1539, :2907).
  const answered = { toolResults: [{ id: "t", name: "x", ok: false, content: [], metadata: { runtimeToolDenied: true } }] };
  for (const failure of ["state_channel_type_mismatch", "parent_command_conflict"]) {
    it(`a failed agent step with metadata.failure ${failure} whose output records a denied tool the agent answered: no policy sentence, count only`, () => {
      const result = channelRunFailure({ steps: [{ kind: "agent", status: "failed", metadata: { failure }, output: answered }] });
      expect(result.stoppedBy).toBeUndefined();
      expect(result.refused).toBe(true);
      expect(channelRunNotice("failed", { failure: result, output: three })).toBe(
        "None of the 3 files were sent. I could not finish this request because something failed partway through.\n\nSend your message again to retry.");
    });
  }
  it("a hand-built stoppedBy setup failure gives the setup sentence and next step", () => {
    expect(channelRunNotice("failed", { failure: { kind: "step", stoppedBy: "setup" } })).toBe(
      "I could not finish this request because of a problem with how I am set up. No files were sent.\n\nAsk your admin to check my setup.");
    expect(channelRunNotice("failed", { failure: { kind: "step", refused: true, stoppedBy: "setup" }, output: three })).toBe(
      "None of the 3 files were sent. I could not finish this request because of a problem with how I am set up.\n\nAsk your admin to check my setup.");
  });
});

describe("core's refusal field chooses the refusal reason; error text does not", () => {
  const three = [fileOut("a1.png"), fileOut("a2.png"), fileOut("a3.png")];
  // Three held files counted only: the count leads, then the reason, then the next step in a paragraph of its own.
  const COUNTED = (reason: string, next: string) => `None of the 3 files were sent. ${reason}.\n\n${next.trim()}`;
  const NOTHING = "."; // a run with no file parts: the reason sentence ends with no clause about files
  const RETRY = " Send your message again to retry.";
  const unended = (reason: string) => reason.replace(/\.$/, "");
  const POLICY_REPLY = `${CHANNEL_REFUSED_REASON} No files were sent.\n\n${CHANNEL_REFUSED_NEXT}`;
  const POLICY_COUNTED = COUNTED(unended(CHANNEL_REFUSED_REASON), CHANNEL_REFUSED_NEXT);
  const SETUP_REPLY = `${CHANNEL_SETUP_REASON} No files were sent.\n\n${CHANNEL_SETUP_NEXT}`;
  const NEUTRAL = "I could not finish this request because something failed partway through";
  const SUBTASK = "I could not finish this request because one of my sub-tasks failed";
  const TOOL = "I could not finish this request because one of my tools failed";
  // The message core gives a guardrail block (packages/core/src/guardrails.ts); a tool can throw the same text.
  const BLOCK = 'Guardrail "visitor-records" blocked the answer: Blocked by the "visitor-records" guardrail.';
  const viaWorkflow = (text: string) => `Workflow step review failed in child workflow wf-child: ${text}`;
  const viaMap = (text: string) => `Map step each failed at item 2 (child workflow wf-item): ${text}`;
  const POLICY_FIELD = { refusal: { kind: "policy" } };
  const native = (step: Record<string, unknown>) => ({ steps: [{ nodeId: "lakeside-helper", status: "failed", ...step }], output: { error: step.error } });
  const reply = (record: Parameters<typeof channelRunFailure>[0], output: unknown = record.output) =>
    channelRunNotice("failed", { failure: channelRunFailure(record), output });

  it("a native failed agent step that carries core's policy field gives the policy sentence and counts the withheld files", () => {
    const record = native({ kind: "agent", error: BLOCK, metadata: POLICY_FIELD });
    expect(channelRunFailure(record)).toEqual({ kind: "step", refused: true, opaque: true, stoppedBy: "policy" });
    expect(reply(record)).toBe(POLICY_REPLY);
    const counted = reply(record, three)!;
    expect(counted).toBe(POLICY_COUNTED);
    expect(counted).not.toMatch(/a1|a2|a3/);
  });
  it("core's field is what is read: a failed step whose error text matches no refusal opening still gives the policy or setup sentence", () => {
    // A localised or reworded message (or one a wrapper rewrote) keeps core's kind, since the reason comes from the field alone.
    const policy = native({ kind: "agent", error: "The orchard answer was withheld.", metadata: POLICY_FIELD });
    expect(channelRunFailure(policy)).toEqual({ kind: "step", refused: true, opaque: true, stoppedBy: "policy" });
    expect(reply(policy, three)).toBe(POLICY_COUNTED);
    const setup = native({ kind: "workflow", error: "Workflow step review failed in child workflow wf-child: the orchard key was turned down.", metadata: { refusal: { kind: "setup" } } });
    expect(channelRunFailure(setup)).toEqual({ kind: "subtask", refused: true, opaque: true, stoppedBy: "setup" });
    expect(reply(setup)).toBe(SETUP_REPLY);
  });
  it("the same guardrail text with no field gives the neutral reason and the retry, count only, with no cause", () => {
    const record = native({ kind: "agent", error: BLOCK });
    const failure = channelRunFailure(record);
    expect(failure).toEqual({ kind: "step", refused: true, opaque: true });
    expect(failure.stoppedBy).toBeUndefined();
    expect(reply(record)).toBe(`${NEUTRAL}${NOTHING}${RETRY}`);
    expect(reply(record, three)).toBe(COUNTED(NEUTRAL, RETRY));
  });
  for (const [label, kind, text] of [["a child workflow step", "workflow", viaWorkflow(BLOCK)], ["a map item", "map", viaMap(BLOCK)],
    ["a map item in a child workflow", "workflow", viaWorkflow(viaMap(BLOCK))]] as const) {
    it(`${label} that carries core's policy field gives the policy sentence`, () => {
      const record = native({ kind, error: text, metadata: POLICY_FIELD });
      expect(channelRunFailure(record)).toMatchObject({ kind: "subtask", refused: true, stoppedBy: "policy" });
      expect(reply(record, three)).toBe(POLICY_COUNTED);
    });
    it(`${label} with the same child-prefixed text and no field gives the sub-task reason and the retry`, () => {
      const record = native({ kind, error: text });
      expect(channelRunFailure(record).stoppedBy).toBeUndefined();
      expect(reply(record)).toBe(`${SUBTASK}${NOTHING}${RETRY}`);
      expect(reply(record, three)).toBe(COUNTED(SUBTASK, RETRY));
    });
  }
  it("core's setup field gives the setup sentence and next step", () => {
    const record = native({ kind: "agent", error: "The gateway did not accept this key. Check it on Gateway > API Keys.", metadata: { refusal: { kind: "setup" } } });
    expect(channelRunFailure(record).stoppedBy).toBe("setup");
    expect(reply(record)).toBe(SETUP_REPLY);
    expect(reply(record, three)).toBe(COUNTED(unended(CHANNEL_SETUP_REASON), CHANNEL_SETUP_NEXT));
  });
  it("a run-level refusal field with no failed step gives its sentence", () => {
    const policy = { steps: [{ kind: "agent", status: "succeeded" }], output: { error: BLOCK }, metadata: POLICY_FIELD };
    expect(channelRunFailure(policy)).toEqual({ kind: "step", refused: true, stoppedBy: "policy" });
    expect(reply(policy)).toBe(POLICY_REPLY);
    const setup = { output: { error: "x" }, metadata: { refusal: { kind: "setup" } } };
    expect(channelRunFailure(setup).stoppedBy).toBe("setup");
    expect(reply(setup)).toBe(SETUP_REPLY);
  });
  it("a run-level field does not override the failed step: a failed tool step with no field keeps the tool reason", () => {
    const record = { steps: [{ kind: "tool", status: "failed", error: "fetch_dashboard timed out" }], output: { error: "fetch_dashboard timed out" }, metadata: POLICY_FIELD };
    expect(channelRunFailure(record).stoppedBy).toBeUndefined();
    expect(reply(record)).toBe(`${TOOL}${NOTHING}${RETRY}`);
  });
  it("an inherited or getter-backed refusal field gives no cause, and the getter is not run", () => {
    const inheritedMeta = native({ kind: "agent", error: BLOCK, metadata: Object.create(POLICY_FIELD) });
    expect(channelRunFailure(inheritedMeta).stoppedBy).toBeUndefined();
    const inheritedKind = native({ kind: "agent", error: BLOCK, metadata: { refusal: Object.create({ kind: "policy" }) } });
    expect(channelRunFailure(inheritedKind).stoppedBy).toBeUndefined();
    let ran = false;
    const getterRefusal = native({ kind: "agent", error: BLOCK, metadata: { get refusal() { ran = true; return { kind: "policy" }; } } });
    const getterKind = native({ kind: "agent", error: BLOCK, metadata: { refusal: { get kind() { ran = true; return "policy"; } } } });
    expect(channelRunFailure(getterRefusal).stoppedBy).toBeUndefined();
    expect(channelRunFailure(getterKind).stoppedBy).toBeUndefined();
    expect(ran).toBe(false);
    expect(reply(getterRefusal)).toBe(`${NEUTRAL}${NOTHING}${RETRY}`);
    const inheritedRun = { output: { error: "x" }, metadata: Object.create(POLICY_FIELD) };
    expect(channelRunFailure(inheritedRun).stoppedBy).toBeUndefined();
  });
  for (const [label, refusal] of [["kind other", { kind: "other" }], ["kind true", { kind: true }], ["kind POLICY", { kind: "POLICY" }],
    ["a policy string, not an object", "policy"], ["true", true]] as const) {
    it(`a refusal field with ${label} gives no cause and the neutral reason with the retry`, () => {
      const record = native({ kind: "agent", error: BLOCK, metadata: { refusal } });
      expect(channelRunFailure(record).stoppedBy).toBeUndefined();
      expect(reply(record)).toBe(`${NEUTRAL}${NOTHING}${RETRY}`);
      expect(channelRunFailure({ output: { error: "x" }, metadata: { refusal } }).stoppedBy).toBeUndefined();
    });
  }
  for (const failure of ["state_channel_type_mismatch", "step_hook_failed", "run_limit_exceeded"]) {
    it(`a refusal field on a step whose metadata.failure is ${failure} gives no cause`, () => {
      const record = native({ kind: "agent", error: BLOCK, metadata: { failure, refusal: { kind: "policy" } } });
      expect(channelRunFailure(record).stoppedBy).toBeUndefined();
      expect(reply(record)).toBe(`${NEUTRAL}${NOTHING}${RETRY}`);
    });
  }
  it("a tool step's own guardrail-shaped text gives the tool reason and the retry; it is not read at all", () => {
    const record = { steps: [{ kind: "agent", status: "succeeded" }, { nodeId: "orchard", kind: "tool", status: "failed", error: BLOCK }], output: { error: BLOCK } };
    expect(channelRunFailure(record)).toEqual({ kind: "tool" });
    expect(reply(record)).toBe(`${TOOL}${NOTHING}${RETRY}`);
  });
  it("a tool step's own guardrail-shaped text after a denial the run got past gives the tool reason and the retry, count only", () => {
    const denied = { toolResults: [{ id: "t", name: "x", ok: false, content: [], metadata: { runtimeToolDenied: true } }] };
    const record = { steps: [{ kind: "agent", status: "succeeded", output: denied }, { nodeId: "orchard", kind: "tool", status: "failed", error: BLOCK }], output: { error: BLOCK } };
    expect(channelRunFailure(record)).toEqual({ kind: "tool", refused: true });
    const counted = reply(record, three)!;
    expect(counted).toBe(COUNTED(TOOL, RETRY));
    expect(counted).not.toMatch(/a1|a2|a3/);
  });
  it("control: a rejected approval that ended the run still gives the policy sentence", () => {
    expect(reply({ steps: [{ kind: "tool", status: "failed", metadata: { failure: "approval_rejected", refusal: { kind: "policy" } } }] }, three)).toBe(POLICY_COUNTED);
  });
  it("control: a step limit keeps its sentence when the failed step carries core's policy field", () => {
    const record = { stopReason: { kind: "step_limit", stepLimit: 40 }, steps: [{ kind: "agent", status: "failed", error: BLOCK, metadata: POLICY_FIELD }] };
    expect(reply(record, three)).toBe(
      "None of the 3 files were sent. I could not finish this request: the task needed more than the 40 steps I can take for one request.\n\nAsk for a smaller part of the task, or send your message again to retry.");
  });
  for (const status of ["429 rate_limit_exceeded", "503 provider_busy", "504 gateway_timeout"]) {
    it(`control: gateway ${status} text gives the neutral reason and the retry`, () => {
      const record = native({ kind: "agent", error: `The gateway refused this request. (${status} for 'fixture')` });
      expect(channelRunFailure(record).stoppedBy).toBeUndefined();
      expect(reply(record)).toBe(`${NEUTRAL}${NOTHING}${RETRY}`);
    });
  }
});

// Blind grade t13: s12 and every failure with no file parts drop the clause about files; a nameless held-back file is "a file".
describe("t13-fix", () => {
  const FILE_CLAUSE = /, so nothing was attached|nothing was attached|no files? (was|were) (attached|sent)/i;
  const native = { error: "Model fixture-model from provider fixture refused the response (fixture)" };
  it("t13-fix B: a failed run with no file parts gives the reason and the retry advice, with no clause about files (s12)", () => {
    const cases: Array<[Parameters<typeof channelRunNotice>[1], string]> = [
      [{ failure: { kind: "step", opaque: true }, output: native }, "I could not finish this request because something failed partway through. Send your message again to retry."],
      [{ failure: { kind: "tool" }, output: "private Studio error" }, "I could not finish this request because one of my tools failed. Send your message again to retry."],
      [{ failure: { kind: "subtask" }, output: null }, "I could not finish this request because one of my sub-tasks failed. Send your message again to retry."],
      [{ failure: { kind: "step" } }, "I could not finish this request because something failed partway through. Send your message again to retry."],
      [undefined, "I could not finish this request because something failed partway through. Send your message again to retry."]
    ];
    for (const [details, expected] of cases) {
      const text = channelRunNotice("failed", details)!;
      expect(text).toBe(expected);
      expect(text).not.toMatch(FILE_CLAUSE);
    }
  });
  it("t13-fix B: a refusal, a setup stop and a step limit with no file parts keep their reason and next step; a refusal or setup stop says No files were sent. (s11b)", () => {
    expect(channelRunNotice("failed", { failure: { kind: "step", refused: true, stoppedBy: "policy" }, output: native }))
      .toBe(`${CHANNEL_REFUSED_REASON} No files were sent.\n\n${CHANNEL_REFUSED_NEXT}`);
    expect(channelRunNotice("failed", { failure: { kind: "step", refused: true, stoppedBy: "setup" }, output: native }))
      .toBe(`${CHANNEL_SETUP_REASON} No files were sent.\n\n${CHANNEL_SETUP_NEXT}`);
    expect(channelRunNotice("failed", { failure: { kind: "step_limit", stepLimit: 8 }, output: native }))
      .toBe("I could not finish this request: the task needed more than the 8 steps I can take for one request. Ask for a smaller part of the task, or send your message again to retry.");
  });
  it("t13-fix B: a cancelled run with no file parts says it was stopped and how to run it again, with no clause about files", () => {
    for (const output of [undefined, null, "partial private text", { error: "cancelled" }]) {
      const text = channelRunNotice("cancelled", { output })!;
      expect(text).toBe("This request was stopped before it finished. Send your message again to run it.");
      expect(text).not.toMatch(FILE_CLAUSE);
    }
  });
  it("t13-fix B: a run that held files back keeps its held-back clause (guard)", () => {
    expect(channelRunNotice("failed", { failure: { kind: "tool" }, output: [fileOut("chart.png")] }))
      .toBe("I could not finish this request because one of my tools failed, so chart\u200b.png was not sent. Send your message again to retry.");
    expect(channelRunNotice("failed", { failure: { kind: "step", refused: true, stoppedBy: "policy" }, output: [fileOut("a.png"), fileOut("b.png"), fileOut("c.png")] }))
      .toBe(`None of the 3 files were sent. ${CHANNEL_REFUSED_REASON}\n\n${CHANNEL_REFUSED_NEXT}`);
  });
  it("t13-fix D-d: a held-back file with no name reads as a file, not as its part type", () => {
    const nameless = (type: string) => ({ type, data: b64("data"), mimeType: "image/png" });
    for (const type of ["image", "file", "audio", "video"]) {
      for (const status of ["failed", "cancelled"] as const) {
        const text = channelRunNotice(status, { failure: { kind: "tool" }, output: [nameless(type)] })!;
        expect(text, `${status} ${type}`).not.toMatch(new RegExp(`so ${type} was not sent`));
        expect(text, `${status} ${type}`).toMatch(/so (a|one|the) file was not sent/);
      }
    }
    const two = channelRunNotice("failed", { failure: { kind: "tool" }, output: [nameless("image"), nameless("image")] })!;
    expect(two).not.toMatch(/\bimage and image\b/);
    expect(two).toMatch(/^None of the 2 files were sent\./);
  });
});

describe("round 4 RED", () => {
  const three = ["a1.png", "a2.png", "a3.png"].map(name => fileOut(name));

  it("uses the neutral reply for a legacy model kind from an untyped upstream", () => {
    const legacy = { kind: "model" } as unknown as ChannelRunFailure;
    expect(failed({ failure: legacy })).toBe("I could not finish this request because something failed partway through. Send your message again to retry.");
  });

  it("r4 s8/s9: a failed streamed reply ends with the retry and no rewording advice", () => {
    const failures: ChannelRunFailure[] = [{ kind: "tool" }, { kind: "subtask" }, { kind: "step" }, { kind: "step", opaque: true }, { kind: "step_limit", stepLimit: 3 }];
    expect(CHANNEL_RUN_TEXT.failed).toBe("I could not finish this request because something failed partway through. Send your message again the same way to retry.");
    for (const failure of failures) {
      for (const output of [undefined, [fileOut("a.png")], [fileOut("a.png"), fileOut("b.png")]]) {
        expect(channelRunText("failed", output, failure)).not.toMatch(/reword/i);
      }
    }
  });

  it("r4: several named files lead with No files were sent", () => {
    expect(defanged(failed({ failure: { kind: "tool" }, output: three })!)).toBe(
      "No files were sent. I could not finish this request because one of my tools failed.\n\nNot sent: a1.png, a2.png and a3.png.\n\nSend your message again to retry.");
  });

  it("r4: a counted several leads with the count", () => {
    expect(failed({ failure: { kind: "step", opaque: true }, output: three })).toBe(
      "None of the 3 files were sent. I could not finish this request because something failed partway through.\n\nSend your message again to retry.");
  });

  it("r4: a cancelled reply that leads with the files keeps its Cancelled: label", () => {
    const text = channelRunText("cancelled", [fileOut("a.png"), fileOut("b.png")])!;
    expect(channelRunClosing(text)).toMatch(/^Cancelled: No files were sent\. This request was stopped before it finished\./);
  });

  it("r4: a refusal never claims a count it does not know", () => {
    const output = { error: "private refusal detail" };
    expect(failed({ failure: { kind: "step", opaque: true, refused: true, stoppedBy: "policy" }, output })).toBe(
      "I could not finish this request because a safety or policy check stopped it. No files were sent.\n\nIf you think the check is wrong, ask your admin to review it.");
    expect(CHANNEL_REFUSED_NEXT).not.toMatch(/Change the request|again|retry/);
    expect(failed({ failure: { kind: "step", opaque: true, refused: true, stoppedBy: "setup" }, output })).toBe(
      "I could not finish this request because of a problem with how I am set up. No files were sent.\n\nAsk your admin to check my setup.");
  });
});
