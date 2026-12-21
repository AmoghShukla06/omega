// (fi-security binding ruling): a display cut of free text that ends inside a REGISTERED value (a
// credential-named environment value, or a key saved in the connect store) leaves the value's start with nothing after
// it, so no later output boundary can recognise it. The whole text is masked for registered values BEFORE any cut.
// Group S2S4:
// - S2 deploy-region.ts wrongRegionMessage: a bundle_invalid refusal's message is cut at 1000 characters before only
//   the deploy token is split out, so a registered value straddling character 1000 reaches stderr as its start.
// - S4 framework-command.ts: an invalid proof receipt's error is cut to its first two lines, so a multi-line registered
//   value carried in an evidenceRefs key keeps its first line in `omega framework status`.
// Values here are synthetic; the filler text never holds the value's first character ("Z"), so every prefix of the
// value, down to one character, is asserted absent.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, agentStep, createFrameworkBundle, defineWorkflow, frameworkBundleToFiles, outputStep } from "@omega/core";
import { wrongRegionMessage } from "./deploy-region.js";
import { frameworkCommand, type FrameworkCommandIo } from "./framework-command.js";

const STRADDLE_NAME = "OMEGA_STRADDLE_FOO_API_KEY";
const WHOLE_NAME = "OMEGA_STRADDLE_WHOLE_API_KEY";
/** Registered value cut by the site; starts with "Z", which no filler or fixed text below holds. */
const STRADDLE = "Zq7mPx2KwL9rT4vNbH3yC8dS";
/** Registered value that sits whole before the cut, so it must show as the placeholder. */
const WHOLE = "Wk4hRt9pLm2vXc6nBq8s";
const DEPLOY_TOKEN = "deploy-token-a1b2c3d4e5f6";

afterEach(() => {
  delete process.env[STRADDLE_NAME];
  delete process.env[WHOLE_NAME];
});

/** No prefix of `value`, down to a single character, appears in `out`. */
function expectNoPrefix(out: string, value: string, label: string): void {
  for (let k = 1; k <= value.length; k += 1) {
    expect(out.includes(value.slice(0, k)), `${label}: output holds the registered value's first ${k} character(s) ${JSON.stringify(value.slice(0, k))}`).toBe(false);
  }
}

// Offsets: how many characters of the value lie before the cut (1, 2 and 3 required; then up to 8 and further).
const OFFSETS = [1, 2, 3, 4, 5, 6, 7, 8, 12, 16];

describe("S2: wrongRegionMessage, bundle_invalid refusal cut at 1000 characters", () => {
  const CUT = 1000;
  const HEAD = "langgraph.json key graphs.agent is not accepted: ";
  // Filler without "Z" (the value's first character).
  const filler = (length: number): string => "abcdefghij klmnop ".repeat(Math.ceil(length / 18)).slice(0, length);

  for (const before of OFFSETS) {
    it(`a registered value with ${before} character(s) before the cut leaves none of it; the text before it is kept`, () => {
      process.env[STRADDLE_NAME] = STRADDLE;
      process.env[WHOLE_NAME] = WHOLE;
      const lead = `${HEAD}ref ${WHOLE} `;
      const message = `${lead}${filler(CUT - before - lead.length)}${STRADDLE} rest of the refusal`;
      expect(message.indexOf(STRADDLE)).toBe(CUT - before);
      const out = wrongRegionMessage({ error: { code: "bundle_invalid", message } }, DEPLOY_TOKEN);
      expect(out).toBeDefined();
      const text = out ?? "";
      // Kept text: the refusal and the ordinary text before the straddle.
      expect(text).toContain(`The control plane refused the bundle (400, bundle_invalid): ${HEAD}ref `);
      expect(text).toContain(filler(CUT - before - lead.length).slice(0, 200));
      // The straddling value: no prefix at all.
      expectNoPrefix(text, STRADDLE, `S2 before=${before}`);
      // The value that was whole before the cut is the placeholder.
      expect(text).not.toContain(WHOLE);
      expect(text).toContain("[redacted]");
    });
  }
});

describe("S4: omega framework status, invalid proof receipt error cut to two lines", () => {
  async function run(args: string[]): Promise<{ code: number; out: string }> {
    const chunks: string[] = [];
    const io: FrameworkCommandIo = { stdout: { write(chunk: string): void { chunks.push(chunk); } } };
    const code = await frameworkCommand(args, io);
    return { code, out: chunks.join("") };
  }

  async function writeBundle(tmp: string): Promise<string> {
    const drafter = agent({ id: "straddle-drafter", name: "Straddle Drafter", instructions: "Draft.", memory: false });
    const reviewer = agent({ id: "straddle-reviewer", name: "Straddle Reviewer", instructions: "Review.", memory: false });
    const workflow = defineWorkflow({
      id: "straddle-review-flow",
      name: "Straddle Review Flow",
      steps: [
        agentStep("draft", drafter),
        agentStep("review", reviewer, { inputFrom: "nodes.draft.content" }),
        outputStep("final", { inputFrom: "nodes.review.content" })
      ]
    });
    const bundle = createFrameworkBundle({
      id: "straddle-bundle",
      name: "Straddle Bundle",
      agents: [drafter],
      workflows: [workflow],
      cases: [{ id: "smoke", input: "omega" }]
    });
    for (const file of frameworkBundleToFiles(bundle, { basePath: "dist/omega" })) {
      const diskPath = path.join(tmp, file.path);
      await mkdir(path.dirname(diskPath), { recursive: true });
      await writeFile(diskPath, `${JSON.stringify(file.content, null, 2)}\n`, "utf8");
    }
    return path.join(tmp, "dist", "omega", "omega.framework.json");
  }

  async function statusWithKey(key: string, json = false): Promise<string> {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-straddle-s4-"));
    const cwd = process.cwd();
    try {
      const manifestPath = await writeBundle(tmp);
      process.chdir(tmp);
      const initial = JSON.parse((await run(["status", manifestPath, "--json"])).out) as {
        status: { commands: { command: { produces: string[] } }[] };
      };
      const receiptPath = path.resolve(initial.status.commands[0]!.command.produces[0]!);
      await mkdir(path.dirname(receiptPath), { recursive: true });
      // A proof receipt valid but for one evidenceRefs entry, so that entry is the error's first issue line.
      const receipt = {
        protocol: "omega-evidence-proof/v0",
        status: "passed",
        generatedAt: "2026-11-02T08:21:00+00:00",
        surface: "framework",
        subject: { kind: "bundle", id: "straddle-bundle" },
        checks: [{ id: "smoke", status: "passed", assertions: ["ran"] }],
        evidenceRefs: { [key]: "not-a-list" }
      };
      await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
      const result = await run(json ? ["status", manifestPath, "--json"] : ["status", manifestPath]);
      expect(result.code).toBe(1);
      return result.out;
    } finally {
      process.chdir(cwd);
      await rm(tmp, { recursive: true, force: true });
    }
  }

  for (const before of OFFSETS) {
    it(`a multi-line registered value with ${before} character(s) on its first line leaves none of it; the text before it is kept`, async () => {
      const multiLine = `${STRADDLE.slice(0, before)}\n${STRADDLE.slice(before)}`;
      process.env[STRADDLE_NAME] = multiLine;
      process.env[WHOLE_NAME] = WHOLE;
      const out = await statusWithKey(`ref ${WHOLE} then ${multiLine}`);
      // Kept text: the failed receipt line and the ordinary text before the values.
      expect(out).toContain("failed receipt: ");
      expect(out).toContain("invalid proof receipt: Invalid OmegaProofReceipt: $.evidenceRefs.ref ");
      // The multi-line value: not its first line, not any prefix of it.
      expect(out).not.toContain(` then ${STRADDLE.slice(0, before)}`);
      expectNoPrefix(out, multiLine, `S4 first line=${before}`);
      // The value that was whole before the cut is the placeholder.
      expect(out).not.toContain(WHOLE);
      expect(out).toContain("[redacted]");
    });
  }

  it("the --json status answer carries no line of a multi-line registered value either", async () => {
    const multiLine = `${STRADDLE.slice(0, 6)}\n${STRADDLE.slice(6)}`;
    process.env[STRADDLE_NAME] = multiLine;
    process.env[WHOLE_NAME] = WHOLE;
    const out = await statusWithKey(`ref ${WHOLE} then ${multiLine}`, true);
    expect(out).toContain("invalid proof receipt: Invalid OmegaProofReceipt: $.evidenceRefs.ref ");
    expectNoPrefix(out, multiLine, "S4 --json");
    expect(out).not.toContain(WHOLE);
    expect(out).toContain("[redacted]");
  });
});
