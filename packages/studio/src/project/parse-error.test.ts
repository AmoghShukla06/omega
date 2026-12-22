// the shared parse-error reason. Built from the parser's kind of error and its position only: a reason off the
// fixed list, any "Unexpected token", any excerpt V8 quotes and any message of another shape never reach the result.
import { describe, expect, it } from "vitest";
import { formatParseReason, jsonParseReason } from "./parse-error.js";

function parsed(text: string): unknown {
  try { JSON.parse(text); } catch (error) { return error; }
  throw new Error("expected JSON.parse to fail");
}

describe("jsonParseReason", () => {
  it.each([
    ['{"a":Z1286M}', ["Z1286M", "'Z'"], "JSON Unexpected character"],
    ['{"pad":"aaaaaaaaaaaaaaaaaaaaaaaaaaaa","k":OMEGA_1286_JSON_MARK}', ["OMEGA_1286_JSON_MARK", "'O'", "aaaa"], "JSON Unexpected character"],
    ['{"a":q}', ["q"], "JSON Unexpected character"],
    ["undefined", ["undefined"], "JSON syntax error"],
    ['{"OMEGA_1286_KEY_MARK": 1,}', ["OMEGA_1286_KEY_MARK"], "JSON Expected double-quoted property name at line 1 column 27"],
    ['{\n  "a": 1\n  "b": 2\n}', [], "JSON Expected ',' or '}' after property value at line 3 column 3"],
    ['{"a": "OMEGA_1286_OPEN_MARK', ["OMEGA_1286_OPEN_MARK"], "JSON Unterminated string at line 1 column 28"],
    ["", [], "JSON Unexpected end of JSON input"],
    ['{"a":1} OMEGA_1286_TAIL', ["OMEGA_1286_TAIL"], "JSON Unexpected non-whitespace character after JSON at line 1 column 9"]
  ])("JSON.parse(%j) gives only the reason and position", (text, forbidden, reason) => {
    const shown = jsonParseReason(parsed(text), text);
    expect(shown).toBe(reason);
    for (const marker of forbidden) expect(shown).not.toContain(marker);
  });

  it("counts the line and column from the text when the message names only a position (older V8 wording)", () => {
    expect(jsonParseReason(new SyntaxError("Unexpected token x in JSON at position 7"), '{\n  "a":x}')).toBe("JSON Unexpected character at line 2 column 6");
    expect(jsonParseReason(new SyntaxError("Unexpected token x in JSON at position 7"))).toBe("JSON Unexpected character");
    expect(jsonParseReason(new SyntaxError("Unexpected token x in JSON at position 99"), "{}")).toBe("JSON Unexpected character");
  });

  it("never passes through a message that is not on the fixed list, whatever its shape", () => {
    expect(jsonParseReason(new SyntaxError("OMEGA_1286_ANY_MARK in JSON at position 3 (line 1 column 4)"))).toBe("JSON syntax error at line 1 column 4");
    expect(jsonParseReason(new SyntaxError('Unexpected token \'s\', "staging at position 1 (line 9 column 9)" is not valid JSON'))).toBe("JSON Unexpected character");
    expect(jsonParseReason(new Error("OMEGA_1286_ERR_MARK"))).toBe("JSON syntax error");
    expect(jsonParseReason("OMEGA_1286_STRING_MARK")).toBe("JSON syntax error");
    expect(jsonParseReason(undefined)).toBe("JSON syntax error");
  });
});

describe("formatParseReason", () => {
  it("names the parser, the caller's fixed reason and a valid position only", () => {
    expect(formatParseReason("YAML", "missing specifier", { line: 5, column: 7 })).toBe("YAML missing specifier at line 5 column 7");
    expect(formatParseReason("dotenv", "expected NAME=value", { line: 2 })).toBe("dotenv expected NAME=value at line 2");
    expect(formatParseReason("TOML", "syntax error")).toBe("TOML syntax error");
    expect(formatParseReason("INI", "syntax error", { line: 0, column: 3 })).toBe("INI syntax error");
    expect(formatParseReason("JSON", "syntax error", { line: 4, column: Number.NaN })).toBe("JSON syntax error at line 4");
  });
});
