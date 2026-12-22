import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";

import { normaliseMaskCut, normalisedForDisplay } from "./display-normalise.js";
import { registerKnownSecretValuesSource, resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import { TOKEN_ERROR_BODY_LIMIT, screenedTokenErrorBody } from "./token-endpoint-error-body.js";

// r5 (fi-security ADDENDUM-4 R1/R2), C3: a registered value with a control, zero-width, soft hyphen or bidi
// character inside its echo shows no part of itself once a terminal deletes that character, in a whole body and where
// the display cut ends inside it. Values are random hex built at run time; no secret literal is committed.

function hex(length: number): string {
  return randomBytes(Math.ceil(length / 2)).toString("hex").slice(0, length);
}

/** What a terminal or a later sanitizer may delete: every control, format character and whitespace. */
function terminalView(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\s]/gu, "");
}

/** The longest start of `value` (3 or more characters) the shown text (before " [truncated]") ends with, read as a terminal shows it. */
function trailingStart(out: string, value: string): string {
  const shown = terminalView(out.endsWith(" [truncated]") ? out.slice(0, -" [truncated]".length) : out);
  for (let length = value.length; length >= 3; length -= 1) if (shown.endsWith(value.slice(0, length))) return value.slice(0, length);
  return "";
}

const INSIDE: readonly (readonly [string, string])[] = [
  ["CR", "\r"], ["LF", "\n"], ["CRLF", "\r\n"], ["TAB", "\t"], ["SOH", "\u0001"], ["ESC", "\u001b"], ["DEL", "\u007f"], ["C1 CSI", "\u009b"],
  ["zero-width space", "\u200b"], ["soft hyphen", "\u00ad"], ["RLO", "\u202e"], ["RLI", "\u2067"], ["BOM", "\ufeff"]
];

afterEach(() => {
  resetKnownSecretValuesSourcesForTests();
});

describe("C3 r5: normalise before the registered mask", () => {
  for (const [label, inside] of INSIDE) {
    for (const at of [1, 3, 8, 20]) {
      it(`${label} at ${at} inside a registered value in a whole body: no part of the value`, async () => {
        const value = `${hex(16)}Zq${hex(16)}`;
        registerKnownSecretValuesSource(() => [value]);
        const body = `{"error":"invalid_client","detail":"${value.slice(0, at)}${inside}${value.slice(at)}"}`;
        const out = await screenedTokenErrorBody(new Response(body, { status: 400 }), [hex(40)]);
        expect(terminalView(out)).not.toContain(value.slice(0, 6));
        expect(terminalView(out)).not.toContain(value.slice(-6));
        expect(out).toContain("[redacted]");
      });

      it(`${label} at ${at} inside a registered value straddling the display cut: no start of it`, async () => {
        const value = `${hex(16)}Zq${hex(16)}`;
        registerKnownSecretValuesSource(() => [value]);
        const padding = "word ".repeat(Math.floor((TOKEN_ERROR_BODY_LIMIT - 10) / 5));
        const body = `${padding}${value.slice(0, at)}${inside}${value.slice(at)} ${"more words ".repeat(80)}`;
        const out = await screenedTokenErrorBody(new Response(body, { status: 400 }), [hex(40)]);
        expect(terminalView(out)).not.toContain(value.slice(0, 6));
        expect(trailingStart(out, value)).toBe("");
      });
    }
  }

  it("a registered value that itself holds a control is masked once the body is normalised", async () => {
    const value = `${hex(12)}\u0001${hex(20)}`;
    registerKnownSecretValuesSource(() => [value]);
    const out = await screenedTokenErrorBody(new Response(`detail: ${value} end`, { status: 400 }), [hex(40)]);
    expect(terminalView(out)).not.toContain(terminalView(value).slice(0, 8));
    expect(out).toContain("[redacted]");
  });

  it("a request value that itself holds a control is withheld once the body is normalised", async () => {
    const value = `${hex(12)}\r${hex(20)}`;
    const out = await screenedTokenErrorBody(new Response(`detail: ${value} end`, { status: 400 }), [value]);
    expect(terminalView(out)).not.toContain(terminalView(value).slice(0, 8));
  });

  it("control: ordinary text with tabs and newlines keeps them; a CR becomes a newline", () => {
    expect(normalisedForDisplay("a\tb\r\nc\rd", { keepTab: true, keepNewline: true })).toBe("a\tb\nc\nd");
    expect(normalisedForDisplay("a\tb\r\nc\u200bd\u202e")).toBe("abcd");
    const masker = { mask: (text: string) => text, spellings: [] as string[] };
    expect(normaliseMaskCut("plain words", masker, { max: 5, suffix: "\u2026" })).toBe("plain\u2026");
  });
});
