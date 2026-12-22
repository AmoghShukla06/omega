// r6 item 2: a REMEMBERED value (a deploy token, a --token-file token, a project secret: display-cut.ts
// displayText's `remembered`) of DISPLAY_CUT_PREFIX_MIN (3) to 7 characters, split by an ESC, a C1 introducer, a C0
// control or an invisible character, shows no start of 3+ characters. Whole-sequence deletion can eat the value's own
// characters (ESC E, CSI 9 f, a DCS or OSC string to the end), so the exact mask that follows misses it; the pre-mask
// across ignorable characters (environment-variable-name.ts maskedAcrossIgnorable) covers remembered values from 3
// characters. An 8-character value is the control (the 8-character floor of r5 covers it), except for an "ESC ["
// split: "[" is not an ignorable character, so the r5 pre-mask misses that split at any length and the CSI final byte
// eats a character of the value; that gap is display-split-csi-introducer-r6.test.ts's, not this file's.
// CONTROL: a short REGISTERED value (credential-named environment variable) keeps the r5 output, recorded at 8dc6b133.
// Values are synthetic and start with "A", which no filler or literal text below holds as a start of them.
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";
import { wrongRegionMessage } from "./deploy-region.js";
import { displayText } from "./display-cut.js";

/** Synthetic values of 3 to 8 characters are its starts. */
const LONGEST = "Ab3dE9fQ"; // gitleaks:allow -- fixture
const TOKEN = "Yh3kWn8tRb5mQc2vLs9pFd4g"; // gitleaks:allow -- fixture
const SHORT_REGISTERED_NAME = "OMEGA_R6_SHORT_REGISTERED_API_KEY";

const SPLITTERS: ReadonlyArray<readonly [string, string]> = [
  ["ESC", "\u001b"], ["ESC [", "\u001b["], ["U+009B", "\u009b"], ["U+0090", "\u0090"], ["U+009D", "\u009d"],
  ["\\x01", "\u0001"], ["U+200B", "\u200b"], ["U+00AD", "\u00ad"]
];

/** What a terminal or a later step may delete on its own. */
const IGNORABLE = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

const roots: string[] = [];
afterEach(async () => {
  delete process.env[SHORT_REGISTERED_NAME];
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function split(value: string, at: number, char: string): string {
  return `${value.slice(0, at)}${char}${value.slice(at)}`;
}

/** No start of `value` of 3+ characters in `printed`, nor in `printed` with ignorable characters removed. */
function expectNoStart(printed: string, value: string, label: string): void {
  const out = roots.reduce((text, root) => text.split(root).join("<root>"), printed);
  const dropped = out.replace(IGNORABLE, "");
  for (let k = 3; k <= value.length; k += 1) {
    expect(out.includes(value.slice(0, k)), `${label}: output ${JSON.stringify(out)} holds the value's first ${k} characters`).toBe(false);
    expect(dropped.includes(value.slice(0, k)), `${label}: output without ignorable characters ${JSON.stringify(dropped)} holds the value's first ${k} characters`).toBe(false);
  }
}

/** No run of 3+ consecutive characters of `value` in `printed`, nor in `printed` with ignorable characters removed. */
function expectNoSubstring(printed: string, value: string, label: string): void {
  const dropped = printed.replace(IGNORABLE, "");
  for (let from = 0; from + 3 <= value.length; from += 1) {
    for (let to = from + 3; to <= value.length; to += 1) {
      const part = value.slice(from, to);
      expect(printed.includes(part), `${label}: output ${JSON.stringify(printed)} holds ${JSON.stringify(part)}`).toBe(false);
      expect(dropped.includes(part), `${label}: output without ignorable characters ${JSON.stringify(dropped)} holds ${JSON.stringify(part)}`).toBe(false);
    }
  }
}

describe("displayText: a short remembered value split by a deleted character", () => {
  it("x Ab3dE<U+009B>9f y with remembered Ab3dE9f shows no start and no 3+ character part of the value", () => {
    const out = displayText("x Ab3dE\u009b9f y", { remembered: ["Ab3dE9f"] });
    expect(out.startsWith("x ")).toBe(true);
    expect(out.endsWith(" y")).toBe(true);
    expectNoStart(out, "Ab3dE9f", "headline");
    expectNoSubstring(out, "Ab3dE9f", "headline");
  });

  for (let length = 3; length <= 8; length += 1) {
    const value = LONGEST.slice(0, length);
    for (const [name, char] of SPLITTERS) {
      if (length === 8 && char === "\u001b[") continue; // display-split-csi-introducer-r6.test.ts
      for (let at = 1; at < length; at += 1) {
        it(`${length} characters${length === 8 ? " (control)" : ""}: ${name} after ${at} character(s) shows no start of the value`, () => {
          const out = displayText(`x ${split(value, at, char)} y`, { remembered: [value] });
          expect(out.startsWith("x ")).toBe(true);
          expectNoStart(out, value, `length=${length} ${name} at=${at}`);
        });
      }
    }
  }

  for (const max of [6, 40]) {
    it(`a short remembered value split by U+009B and cut at ${max} shows no start of the value`, () => {
      const out = displayText("x Ab3dE\u009b9f y and more words after", { remembered: ["Ab3dE9f"], max, suffix: "…" });
      expectNoStart(out, "Ab3dE9f", `max=${max}`);
    });
  }
});

describe("F1: a short remembered project secret split by a deleted character in a bundle_invalid refusal", () => {
  const HEAD = "langgraph.json key graphs.agent is not accepted: ";
  const REFUSED = "The control plane refused the bundle (400, bundle_invalid): ";
  const SECRET = "Ab3dE9f"; // gitleaks:allow -- fixture

  for (const [name, char] of SPLITTERS) {
    for (const at of [3, 4, 5]) {
      it(`wrongRegionMessage: ${name} after ${at} character(s) of a 7-character secret shows no start of it`, () => {
        const out = wrongRegionMessage({ error: { code: "bundle_invalid", message: `${HEAD}${split(SECRET, at, char)} rest of the refusal` } }, TOKEN, [SECRET]) ?? "";
        expect(out).toContain(`${REFUSED}${HEAD}`);
        expectNoStart(out, SECRET, `F1 wrongRegionMessage ${name} at=${at}`);
      });
    }
  }

  async function deployRefused(message: string): Promise<{ code: number; text: string }> {
    const root = await mkdtemp(path.join(tmpdir(), "omega-r6-short-"));
    roots.push(root);
    const dir = path.join(root, "project");
    await mkdir(dir);
    await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "walk", private: true, type: "module" }));
    await writeFile(path.join(dir, "langgraph.json"), JSON.stringify({ graphs: { agent: "./agent.mjs:graph" }, env: ".env" }));
    await writeFile(path.join(dir, "agent.mjs"), "export const graph = {};\n");
    await writeFile(path.join(dir, ".env"), `LOG_TAIL=${SECRET}\n`);
    const tokenFile = path.join(root, "management");
    await writeFile(tokenFile, TOKEN, { mode: 0o600 });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) =>
      init?.method === "POST" ? new Response(JSON.stringify({ error: { code: "bundle_invalid", message } }), { status: 400, headers: { "content-type": "application/json" } })
        : new Response(JSON.stringify({ id: "dep_1", name: "walk", revision: 1, status: "live", url: "https://served.example", studioUrl: null, message: null }), { status: 200, headers: { "content-type": "application/json" } }));
    const out: string[] = [], err: string[] = [];
    const code = await deployCommand(["--project", dir, "--control-plane", "https://deploy.example", "--token-file", tokenFile, "--name", "walk"],
      { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} as NodeJS.ProcessEnv });
    return { code, text: [...out, ...err].join("\n") };
  }

  for (const [name, char] of [["U+009B", "\u009b"], ["ESC", "\u001b"], ["U+0090", "\u0090"]] as const) {
    it(`omega deploy --control-plane: a 7-character .env secret with ${name} after 5 characters shows no start of it`, async () => {
      const result = await deployRefused(`${HEAD}x ${split(SECRET, 5, char)} rest of the refusal`);
      expect(result.code).toBe(1);
      expect(result.text).toContain(`${REFUSED}${HEAD}`);
      expectNoStart(result.text, SECRET, `F1 deploy ${name}`);
    });
  }
});

describe("CONTROL: a short registered value keeps the r5 output (recorded at 8dc6b133)", () => {
  const CASES: ReadonlyArray<readonly [string, string, { readonly max?: number }, string]> = [
    ["Ab3dE9f", "x Ab3dE\u009b9f y", {}, "x Ab3dE y"],
    ["Ab3dE9f", "x Ab3dE9f y", {}, "x Ab3dE9f y"],
    ["Ab3dE9f", "x Ab3d\u200bE9f y", {}, "x Ab3dE9f y"],
    ["Ab3dE9f", "x Ab3dE\u009b9f y", { max: 8 }, "x Ab3dE "],
    ["Ab3", "x Ab3 y", {}, "x Ab3 y"],
    ["Ab3", "x A\u001bb3 y", {}, "x Ab3 y"]
  ];
  for (const [value, text, options, expected] of CASES) {
    it(`registered ${value} in ${JSON.stringify(text)}${options.max === undefined ? "" : ` max ${options.max}`} gives ${JSON.stringify(expected)}`, () => {
      process.env[SHORT_REGISTERED_NAME] = value;
      expect(displayText(text, options)).toBe(expected);
    });
  }
});
