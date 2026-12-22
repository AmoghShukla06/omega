// which keys and names read from a project file a validation message may show. The same cases run against the
// copies in @omega/studio (project/parse-error.ts), @omega/studio-protocol (shown-name.ts) and @omega/core (shown-name.ts).
import { describe, expect, it } from "vitest";
import { isShownName, looksLikeCredential, shownName } from "./parse-error.js";

const SHOWN = [
  "colour", "OPENAI_API_KEY", "ttlMinutes", "my-entry.v2", "_private", "disk-cache", "NODE_OPTIONS", "LD_PRELOAD",
  "a".repeat(64), "OMEGA_STUDIO_SESSION_KEY_ROTATION_DAYS_LONG_NAME"
];
/** [label, text]: every text holds the marker, and none may be shown. */
const HIDDEN: ReadonlyArray<readonly [string, string]> = [
  ["a pasted dotenv line used as a key", ["OPENAI_API_KEY=sk", "live", "REF1286" + "a".repeat(16)].join("-")],
  ["an sk- token", ["sk", "proj", "REF1286" + "a".repeat(20)].join("-")],
  ["an sk- token after an underscore", ["MY_sk", "REF1286" + "a".repeat(10)].join("-")],
  ["a GitHub token", ["ghp", "REF1286" + "a".repeat(24)].join("_")],
  ["a GitHub token after a prefix", ["LD", "ghs", "REF1286" + "a".repeat(12)].join("_")],
  ["a fine-grained GitHub token", ["github", "pat", "11REF1286" + "a".repeat(6)].join("_")],
  ["a GitLab token", ["glpat", "REF1286" + "a".repeat(10)].join("-")],
  ["a Slack token", ["xoxb", "REF1286", "abcdef"].join("-")],
  ["an AWS access key id", "AKIA" + "REF1286" + "EXAMPLEKEY"],
  ["a Google API key", "AIza" + "REF1286" + "a".repeat(16)],
  ["a JWT", "eyJREF1286hbGciOiJIUzI1NiJ9"],
  ["a long run of mixed capitals and digits", "OMEGA_REF1286ABCDEF0123456789ABCDEF0123"],
  ["a long run of mixed lowercase and digits", "ref1286abcdef0123456789abcdef01234"],
  ["a key with a space", "REF1286 key"],
  ["a key that starts with a digit", "1REF1286"],
  ["a key with a slash", "config/REF1286"],
  ["a dotfile", ".REF1286"],
  ["a key over 64 characters", `REF1286${"a".repeat(60)}`],
  ["a key with a quote", 'REF1286"x']
];

describe("shownName", () => {
  it.each(SHOWN)("shows %s: a safe name that does not look like a credential", (name) => {
    expect(isShownName(name)).toBe(true);
    expect(shownName(name)).toBe(name);
  });

  it.each(HIDDEN)("never shows %s, only its length", (_label, text) => {
    expect(isShownName(text)).toBe(false);
    expect(shownName(text)).toBe(`an unknown key (${text.length} chars)`);
    expect(shownName(text, "a name")).toBe(`a name (${text.length} chars)`);
    expect(shownName(text)).not.toContain("REF1286");
  });

  it("looksLikeCredential reads prefixes only at a word start, and long runs only when they mix classes", () => {
    expect(looksLikeCredential("risk-level")).toBe(false);
    expect(looksLikeCredential("task-runner")).toBe(false);
    expect(looksLikeCredential("x-sk-REF1286")).toBe(true);
    expect(looksLikeCredential("A".repeat(40))).toBe(false);
    expect(looksLikeCredential(`${"A".repeat(31)}1`)).toBe(true);
    expect(looksLikeCredential(`${"A".repeat(30)}1`)).toBe(false);
    expect(isShownName("")).toBe(false);
  });
});
