// r5 (fi-security ADDENDUM-4, R1/R2) for the S1-S5 and os-command display sites: a registered value split by
// \r, \n, \t, \x01, U+200B, U+00AD or U+202E shows no start of 3+ characters, and none rejoins once those characters
// (and their JSON escapes) are removed. Order required: normalise, then mask whole, then cut.
// - S1 connect/token-error-body.ts screenedTokenErrorText; S3 the `omega run --debug` Cause: line; S5 vendorReplyReason and
//   cutReason; S4 `omega framework status` receipt error; os-command inlineText (`omega os status` daemon error).
// - S2 (deploy-region.ts wrongRegionMessage) is in deploy-cut-invisible-r5.test.ts.
// The value is synthetic and starts with "Z", which no filler or fixed text below holds.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agent, agentStep, createFrameworkBundle, defineWorkflow, frameworkBundleToFiles, outputStep } from "@omega/core";
import { screenedTokenErrorText } from "./connect/token-error-body.js";
import { maskPrintedError } from "./environment-variable-name.js";
import { frameworkCommand, type FrameworkCommandIo } from "./framework-command.js";
import { cutReason, modelErrorDebugView, modelKeyRefusalSentence, vendorReplyReason } from "./model-network-error.js";
import { osCommand, type OsCommandIo } from "./os-command.js";

const NAME = "OMEGA_R5_INVISIBLE_S_API_KEY";
const VALUE = "Zq7mPx2KwL9rT4vNbH3yC8dS"; // gitleaks:allow -- fixture
const SPLITTERS: ReadonlyArray<readonly [string, string]> = [
  ["CR", "\r"], ["LF", "\n"], ["TAB", "\t"], ["\\x01", "\u0001"], ["U+200B", "\u200b"], ["U+00AD", "\u00ad"], ["U+202E", "\u202e"]
];
const OFFSETS = [1, 2, 5, 12];

/** Controls, invisible characters and their JSON escapes: what a reader or a later step may drop. */
const DROPPABLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]|\\[rntbf]|\\u(?:00[0-1][0-9a-fA-F]|007[fF]|00[89][0-9a-fA-F]|00[aA][dD]|20[0-6][0-9a-fA-F]|[fF][eE][fF][fF])/gu;

beforeEach(() => {
  process.env[NAME] = VALUE;
});
afterEach(() => {
  delete process.env[NAME];
});

function split(at: number, char: string): string {
  return `${VALUE.slice(0, at)}${char}${VALUE.slice(at)}`;
}

const filler = (length: number): string => "the server refused this request because ".repeat(Math.ceil(length / 40) + 1).slice(0, length);

/** No start of VALUE of 3+ characters in `out`, nor in `out` with invisible characters and their escapes removed. */
function expectNoValue(out: string, label: string): void {
  const dropped = out.replace(DROPPABLE, "");
  for (let k = 3; k <= VALUE.length; k += 1) {
    expect(out.includes(VALUE.slice(0, k)), `${label}: output holds the value's first ${k} characters`).toBe(false);
    expect(dropped.includes(VALUE.slice(0, k)), `${label}: output without invisible characters holds the value's first ${k} characters`).toBe(false);
  }
}

describe("S1 screenedTokenErrorText: a registered value split by an invisible character", () => {
  const show = (body: string): Promise<string> => screenedTokenErrorText(new Response(body, { status: 400 }), [], 500);
  for (const [name, char] of SPLITTERS) {
    for (const at of OFFSETS) {
      it(`${name} after ${at} character(s), in a short body, shows no part of the value`, async () => {
        const out = await show(`error: bad ${split(at, char)} end`);
        expect(out).toContain("error: bad");
        expectNoValue(out, `S1 short ${name} at=${at}`);
      });
      it(`${name} after ${at} character(s), in a body longer than the cut, shows no part of the value`, async () => {
        const out = await show(`${filler(300)}${split(at, char)} ${filler(400)}`);
        expect(out).toContain("the server refused");
        expectNoValue(out, `S1 long ${name} at=${at}`);
      });
    }
  }
});

describe("S3 Cause: line and S5 vendorReplyReason / cutReason: a registered value split by an invisible character", () => {
  for (const [name, char] of SPLITTERS) {
    for (const at of OFFSETS) {
      it(`S5 vendorReplyReason: ${name} after ${at} character(s) shows no part of the value`, () => {
        const reason = vendorReplyReason(JSON.stringify({ error: { message: `bad key ${split(at, char)} end` } })) ?? "";
        expect(reason).toContain("bad key");
        expectNoValue(reason, `S5 vendorReplyReason ${name} at=${at}`);
      });
      it(`S5 cutReason: ${name} after ${at} character(s) shows no part of the value`, () => {
        const out = cutReason(`bad key ${split(at, char)} end ${filler(200)}`, 120) ?? "";
        expect(out).toContain("bad key");
        expectNoValue(out, `S5 cutReason ${name} at=${at}`);
      });
      it(`S3 --debug Cause: ${name} after ${at} character(s) shows no part of the value`, () => {
        const body = `{"error":{"message":"bad key ${split(at, char)} end","type":"invalid_request_error","param":null,"code":"invalid_api_key"}}`;
        const error = Object.assign(new Error(`Model provider gpt-4o-mini failed: 401 ${body}`), { name: "ModelProviderHttpError", status: 401 });
        const plain = modelKeyRefusalSentence(error, "openai");
        expect(plain).toBeDefined();
        const printed = maskPrintedError(error, modelErrorDebugView(error, plain!, process.env, "openai"));
        expect(printed).toContain("Cause: Model provider openai:gpt-4o-mini failed: 401 ");
        expectNoValue(printed, `S3 ${name} at=${at}`);
      });
    }
  }
});

describe("os-command inlineText (omega os status daemon error): a registered value split by an invisible character", () => {
  async function errorText(message: string): Promise<string> {
    let out = "";
    let err = "";
    const io: OsCommandIo = {
      stdout: { write: (chunk: string | Uint8Array) => ((out += chunk.toString()), true) },
      stderr: { write: (chunk: string | Uint8Array) => ((err += chunk.toString()), true) },
      env: {},
      fetch: (async () => new Response(JSON.stringify({ code: "bad", message }), { status: 500, headers: { "content-type": "application/json" } })) as typeof fetch
    };
    expect(await osCommand(["status", "--url", "http://127.0.0.1:7788"], io)).not.toBe(0);
    return out + err;
  }
  for (const [name, char] of SPLITTERS) {
    for (const at of OFFSETS) {
      it(`${name} after ${at} character(s) shows no part of the value`, async () => {
        const out = await errorText(`${filler(200)}${split(at, char)} and more words after`);
        expect(out).toContain("the server refused this request");
        expectNoValue(out, `os-command ${name} at=${at}`);
      });
    }
  }
});

describe("S4 omega framework status: a registered value split by an invisible character in a receipt error", () => {
  async function run(args: string[]): Promise<{ code: number; out: string }> {
    const chunks: string[] = [];
    const io: FrameworkCommandIo = { stdout: { write(chunk: string): void { chunks.push(chunk); } } };
    const code = await frameworkCommand(args, io);
    return { code, out: chunks.join("") };
  }
  async function statusWithKey(key: string): Promise<string> {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-r5-invisible-s4-"));
    const cwd = process.cwd();
    try {
      const drafter = agent({ id: "r5-drafter", name: "R5 Drafter", instructions: "Draft.", memory: false });
      const workflow = defineWorkflow({ id: "r5-flow", name: "R5 Flow", steps: [agentStep("draft", drafter), outputStep("final", { inputFrom: "nodes.draft.content" })] });
      const bundle = createFrameworkBundle({ id: "r5-bundle", name: "R5 Bundle", agents: [drafter], workflows: [workflow], cases: [{ id: "smoke", input: "omega" }] });
      for (const file of frameworkBundleToFiles(bundle, { basePath: "dist/omega" })) {
        const diskPath = path.join(tmp, file.path);
        await mkdir(path.dirname(diskPath), { recursive: true });
        await writeFile(diskPath, `${JSON.stringify(file.content, null, 2)}\n`, "utf8");
      }
      const manifestPath = path.join(tmp, "dist", "omega", "omega.framework.json");
      process.chdir(tmp);
      const initial = JSON.parse((await run(["status", manifestPath, "--json"])).out) as { status: { commands: { command: { produces: string[] } }[] } };
      const receiptPath = path.resolve(initial.status.commands[0]!.command.produces[0]!);
      await mkdir(path.dirname(receiptPath), { recursive: true });
      const receipt = {
        protocol: "omega-evidence-proof/v0",
        status: "passed",
        generatedAt: "2026-11-02T08:21:00+00:00",
        surface: "framework",
        subject: { kind: "bundle", id: "r5-bundle" },
        checks: [{ id: "smoke", status: "passed", assertions: ["ran"] }],
        evidenceRefs: { [key]: "not-a-list" }
      };
      await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
      const result = await run(["status", manifestPath]);
      expect(result.code).toBe(1);
      return result.out.split(tmp).join("<tmp>");
    } finally {
      process.chdir(cwd);
      await rm(tmp, { recursive: true, force: true });
    }
  }
  for (const [name, char] of SPLITTERS) {
    for (const at of [2, 5]) {
      it(`${name} after ${at} character(s) shows no part of the value`, async () => {
        const out = await statusWithKey(`ref ${split(at, char)}`);
        expect(out).toContain("invalid proof receipt: ");
        expectNoValue(out, `S4 ${name} at=${at}`);
      });
    }
  }
});
