// adversarial pass: display cuts whose producer transforms the text AFTER the cut, so a spelling the masker did
// not match before the cut becomes a registered value's start after it (the uncut text would become the whole value,
// which the output boundary masks; the cut leaves only its start, which nothing can recognise).
// - S2 deploy-region.ts wrongRegionMessage: terminalText deletes control characters (C0 including tab and newline, DEL,
//   C1) after the 1000-character cut, so a registered value interleaved with a control character becomes its raw start.
// - S4 framework-command.ts: the receipt error's first two lines are joined with a space after the cut, so a registered
//   value holding spaces, carried with newlines in their place, becomes its raw start.
// Values are synthetic; the filler never holds the value's first character ("Z").
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, agentStep, createFrameworkBundle, defineWorkflow, frameworkBundleToFiles, outputStep } from "@omega/core";
import { wrongRegionMessage } from "./deploy-region.js";
import { frameworkCommand, type FrameworkCommandIo } from "./framework-command.js";

const NAME = "OMEGA_ADVERSARIAL_FOO_API_KEY";
const VALUE = "Zq7mPx2KwL9rT4vNbH3yC8dS";
const SPACED = "Zq7m Px2K wL9r T4vN bH3y";

afterEach(() => {
  delete process.env[NAME];
});

/** The longest prefix (3+ characters) of `value` that `out` holds, or "" when none. */
function heldPrefix(out: string, value: string): string {
  let held = "";
  for (let k = 3; k <= value.length; k += 1) if (out.includes(value.slice(0, k))) held = value.slice(0, k);
  return held;
}

describe("S2: bundle_invalid refusal, control characters deleted after the 1000-character cut", () => {
  const HEAD = "langgraph.json key graphs.agent is not accepted: ";
  const filler = (length: number): string => "abcdefghij klmnop ".repeat(Math.ceil(length / 18)).slice(0, length);
  const interleaved: readonly (readonly [string, string])[] = [
    ["BEL", `${VALUE.slice(0, 4)}\u0007${VALUE.slice(4)}`],
    ["tab", `${VALUE.slice(0, 3)}\t${VALUE.slice(3)}`],
    ["newline per character", [...VALUE].join("\n")],
    ["C1", `${VALUE.slice(0, 2)}\u0085${VALUE.slice(2)}`]
  ];
  for (const [label, spelling] of interleaved) {
    for (const before of [3, 5, 8, 12]) {
      it(`${label}: ${before} character(s) before the cut leave no start of the value`, () => {
        process.env[NAME] = VALUE;
        const message = `${HEAD}${filler(1000 - before - HEAD.length)}${spelling} rest of the refusal`;
        const out = wrongRegionMessage({ error: { code: "bundle_invalid", message } }, "deploy-token-a1b2c3d4e5f6") ?? "";
        expect(out).toContain("The control plane refused the bundle (400, bundle_invalid): ");
        expect(heldPrefix(out, VALUE), `S2 ${label} before=${before}: ${JSON.stringify(out.slice(-40))}`).toBe("");
      });
    }
  }

  it("a registered multi-line value carried raw is still masked whole", () => {
    const multi = "Zq7mPx2K\nwL9rT4vN\nbH3yC8dS";
    process.env[NAME] = multi;
    const message = `${HEAD}${filler(1000 - 5 - HEAD.length)}${multi} rest`;
    const out = wrongRegionMessage({ error: { code: "bundle_invalid", message } }, "deploy-token-a1b2c3d4e5f6") ?? "";
    expect(heldPrefix(out, "Zq7mPx2KwL9rT4vNbH3yC8dS")).toBe("");
    expect(heldPrefix(out, multi)).toBe("");
  });
});

describe("S4: omega framework status, the receipt error's first two lines joined with a space", () => {
  async function run(args: string[]): Promise<{ code: number; out: string }> {
    const chunks: string[] = [];
    const io: FrameworkCommandIo = { stdout: { write(chunk: string): void { chunks.push(chunk); } } };
    const code = await frameworkCommand(args, io);
    return { code, out: chunks.join("") };
  }

  async function statusWithKey(key: string): Promise<string> {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-adversarial-s4-"));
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

  for (const first of [1, 2, 3]) {
    it(`a space-holding value carried with newlines for its spaces (${first} word(s) on line 2) leaves no start of it`, async () => {
      process.env[NAME] = SPACED;
      const words = SPACED.split(" ");
      // Line 1 ends with the value's first `first` words, line 2 holds the next one, the rest is past the two-line cut.
      const key = `ref ${words.slice(0, first).join(" ")}\n${words[first]}\n${words.slice(first + 1).join("\n")}`;
      const out = await statusWithKey(key);
      expect(out).toContain("invalid proof receipt: ");
      expect(heldPrefix(out, SPACED), `S4 first=${first}: ${out}`).toBe("");
    });
  }
});
