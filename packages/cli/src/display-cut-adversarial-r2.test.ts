// adversarial round 2 (Workflow agent wf_5c9298bb-849, confirmed by reproduction against the built CLI):
// - os-command.ts inlineText: masked, THEN terminal-sanitized (deletes controls, so an interleaved registered value becomes
//   the value itself), THEN cut at maxLength - 3: the cut left its start. Sanitize, mask again, and cut with cutForDisplay.
// - model-network-error.ts vendorReplyReason / cutReason (S5): a registered value that holds spaces and is echoed with
//   other whitespace for them only becomes the value in the whitespace normalization, after the mask; text that fits was
//   returned unmasked.
// - framework-command.ts (S4): a registered value that holds spaces, carried with CRLF in their place, left `Qzj9\r` as the
//   first of the two kept lines.
// Values are synthetic; the filler never holds a value's first character ("Q").
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, agentStep, createFrameworkBundle, defineWorkflow, frameworkBundleToFiles, outputStep } from "@omega/core";
import { frameworkCommand, type FrameworkCommandIo } from "./framework-command.js";
import { vendorReplyReason, cutReason } from "./model-network-error.js";
import { osCommand, type OsCommandIo } from "./os-command.js";

const NAME = "OMEGA_ADVERSARIAL_R2_API_KEY";
const VALUE = "Qzj9Xk2Lm4Wp7Rv5";
const SPACED = "Qzj9 Xk2 Lm4Wp 7Rv5";

afterEach(() => {
  delete process.env[NAME];
});

/** The longest prefix (1+ characters) of `value` that `out` holds with `value`'s start intact, or "" when none. */
function heldPrefix(out: string, value: string, min = 1): string {
  let held = "";
  for (let k = min; k <= value.length; k += 1) if (out.includes(value.slice(0, k))) held = value.slice(0, k);
  return held;
}

describe("os-command inlineText (omega os status daemon error): sanitize, then mask, then cut", () => {
  const BASE = "http://127.0.0.1:7788";
  const filler = (length: number): string => "the daemon refused this request because ".repeat(Math.ceil(length / 40)).slice(0, length);
  async function errorText(message: string): Promise<string> {
    let out = "";
    let err = "";
    const io: OsCommandIo = {
      stdout: { write: (chunk: string | Uint8Array) => ((out += chunk.toString()), true) },
      stderr: { write: (chunk: string | Uint8Array) => ((err += chunk.toString()), true) },
      env: {},
      fetch: (async () => new Response(JSON.stringify({ code: "bad", message }), { status: 500, headers: { "content-type": "application/json" } })) as typeof fetch
    };
    expect(await osCommand(["status", "--url", BASE], io)).not.toBe(0);
    return out + err;
  }
  const spellings: readonly (readonly [string, string])[] = [
    ["NUL per character", [...VALUE].join("\u0000")],
    ["BEL after 3", `${VALUE.slice(0, 3)}\u0007${VALUE.slice(3)}`],
    ["ESC [0m after 1", `${VALUE.slice(0, 1)}\u001b[0m${VALUE.slice(1)}`.replace("\u001b[0m", "\u0001")]
  ];
  for (const [label, spelling] of spellings) {
    for (const before of [1, 2, 3, 5, 8]) {
      it(`${label}: ${before} character(s) before the cut leave no start of the value`, async () => {
        process.env[NAME] = VALUE;
        const out = await errorText(`${filler(997 - before)}${spelling} and more words after`);
        expect(out).toContain("the daemon refused this request");
        expect(heldPrefix(out.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, ""), VALUE), `${label} before=${before}: ${JSON.stringify(out.slice(-60))}`).toBe("");
      });
    }
  }
});

describe("S5 vendorReplyReason / cutReason: a value that only becomes the value after whitespace normalization", () => {
  for (const [label, echo] of [
    ["newlines and tabs for the spaces", "Qzj9 \n Xk2 \n  Lm4Wp\t7Rv5"],
    ["double spaces", "Qzj9  Xk2   Lm4Wp  7Rv5"],
    ["after a 21-character key-shaped run", `${".".repeat(21)}Qzj9 \n Xk2 \n  Lm4Wp\t7Rv5`]
  ] as const) {
    it(`${label}: shows neither the value nor a part of it`, () => {
      process.env[NAME] = SPACED;
      const reason = vendorReplyReason(JSON.stringify({ error: { message: `bad key ${echo} end` } })) ?? "";
      expect(reason).toContain("bad key");
      expect(reason).toContain("[redacted]");
      for (const piece of ["Qzj9", "Xk2", "Lm4Wp", "7Rv5"]) expect(reason, `piece ${piece}: ${reason}`).not.toContain(piece);
    });
  }

  it("cutReason masks text that fits the limit", () => {
    process.env[NAME] = SPACED;
    const out = cutReason(`bad key ${SPACED} end`, 200) ?? "";
    expect(out).toContain("bad key");
    expect(out).not.toContain("Qzj9");
    expect(out).not.toContain("7Rv5");
  });
});

describe("S4 omega framework status: a space-holding value carried with CRLF for its spaces", () => {
  async function run(args: string[]): Promise<{ code: number; out: string }> {
    const chunks: string[] = [];
    const io: FrameworkCommandIo = { stdout: { write(chunk: string): void { chunks.push(chunk); } } };
    const code = await frameworkCommand(args, io);
    return { code, out: chunks.join("") };
  }
  async function statusWithKey(key: string): Promise<string> {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-adversarial-r2-s4-"));
    const cwd = process.cwd();
    try {
      const drafter = agent({ id: "adv-drafter", name: "Adv Drafter", instructions: "Draft.", memory: false });
      const workflow = defineWorkflow({ id: "adv-flow", name: "Adv Flow", steps: [agentStep("draft", drafter), outputStep("final", { inputFrom: "nodes.draft.content" })] });
      const bundle = createFrameworkBundle({ id: "adv-bundle", name: "Adv Bundle", agents: [drafter], workflows: [workflow], cases: [{ id: "smoke", input: "omega" }] });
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
        subject: { kind: "bundle", id: "adv-bundle" },
        checks: [{ id: "smoke", status: "passed", assertions: ["ran"] }],
        evidenceRefs: { [key]: "not-a-list" }
      };
      await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
      const result = await run(["status", manifestPath]);
      expect(result.code).toBe(1);
      return result.out;
    } finally {
      process.chdir(cwd);
      await rm(tmp, { recursive: true, force: true });
    }
  }
  for (const [label, separator] of [["CRLF", "\r\n"], ["lone CR", "\r"]] as const) {
    it(`${label} for each space leaves no start of the value`, async () => {
      process.env[NAME] = SPACED;
      const out = await statusWithKey(`ref ${SPACED.split(" ").join(separator)}`);
      expect(out).toContain("invalid proof receipt: ");
      expect(heldPrefix(out, SPACED, 4), `S4 ${label}: ${JSON.stringify(out)}`).toBe("");
    });
  }
});
