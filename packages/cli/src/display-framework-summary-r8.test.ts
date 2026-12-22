// r8 item 3 (lens r7 P2-3): framework-command.ts verifiedFrameworkReceiptStatus builds the receipt summary by
// splitting the masked message, keeping two lines and joining them with a space, after the last mask. A registered
// value holding a space that a receipt error carries with an LF for that space, after an OSC that itself holds an LF:
// REL 2be5f942 counted three lines (the OSC's LF too) and masked the joined text whole; 0f2948fc's normalisation
// deletes the OSC with its LF, counts two lines, and the join made the value whole after the last mask.
// Today's core receipt reader puts its own header line first, so the summary's two lines cannot hold such a split
// value end to end; the core reader is mocked here to give the message straight, as another reader could.
// Values are synthetic, drawn per case from crypto.randomBytes over [A-Z0-9]; the fixture text is lower case. Messages
// hold ids and counts only.
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agent, agentStep, createFrameworkBundle, defineWorkflow, frameworkBundleToFiles, outputStep } from "@omega/core";
import { frameworkCommand, type FrameworkCommandIo } from "./framework-command.js";

/** The message the mocked core reader throws for a receipt marked r8 (set per case). */
const thrown = vi.hoisted(() => ({ message: "" }));
vi.mock("@omega/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@omega/core")>();
  return {
    ...core,
    summarizeOmegaProofReceiptStatus: (value: unknown) => {
      if (value !== null && typeof value === "object" && Object.getOwnPropertyDescriptor(value, "r8")?.value === true) throw new Error(thrown.message);
      return core.summarizeOmegaProofReceiptStatus(value);
    }
  };
});

const REPS = 3;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const PIECE = 6;
const DROPPED = /[\s\u0000-\u001f\u007f-\u009f]/gu;
const REGISTERED_NAME = "OMEGA_R8_FRAMEWORK_API_KEY";

function draw(length: number): string {
  let out = "";
  const limit = 256 - (256 % ALPHABET.length);
  while (out.length < length) for (const byte of randomBytes(64)) if (byte < limit && out.length < length) out += ALPHABET[byte % ALPHABET.length];
  return out;
}

function shownPieces(output: string, compact: string): number {
  const clean = output.replace(DROPPED, "");
  let count = 0;
  for (let i = 0; i + PIECE <= compact.length; i += 1) if (clean.includes(compact.slice(i, i + PIECE))) count += 1;
  return count;
}

const roots: string[] = [];
afterEach(async () => {
  delete process.env[REGISTERED_NAME];
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** `omega framework status` with the first command's receipt marked r8 (the mocked reader throws `message` for it). */
async function statusWithThrownMessage(message: string): Promise<string> {
  const chunks: string[] = [];
  const io: FrameworkCommandIo = { stdout: { write(chunk: string): void { chunks.push(chunk); } } };
  const run = async (args: string[]) => {
    chunks.length = 0;
    const code = await frameworkCommand(args, io);
    return { code, out: chunks.join("") };
  };
  const tmp = await mkdtemp(path.join(tmpdir(), "omega-r8-framework-"));
  roots.push(tmp);
  const cwd = process.cwd();
  try {
    const drafter = agent({ id: "r8-drafter", name: "r8 drafter", instructions: "draft.", memory: false });
    const workflow = defineWorkflow({ id: "r8-flow", name: "r8 flow", steps: [agentStep("draft", drafter), outputStep("final", { inputFrom: "nodes.draft.content" })] });
    const bundle = createFrameworkBundle({ id: "r8-bundle", name: "r8 bundle", agents: [drafter], workflows: [workflow], cases: [{ id: "smoke", input: "omega" }] });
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
    await writeFile(receiptPath, `${JSON.stringify({ r8: true })}\n`, "utf8");
    thrown.message = message;
    const result = await run(["status", manifestPath]);
    expect(result.code).toBe(1);
    return result.out.split(tmp).join("<tmp>");
  } finally {
    process.chdir(cwd);
  }
}

const VARIANTS: ReadonlyArray<readonly [string, (a: string, b: string) => string]> = [
  ["plain two lines, no OSC (REL shows it as well)", (a, b) => `bad ref ${a}\n${b} is not a list`],
  ["control: three lines, no OSC", (a, b) => `bad ref\n${a}\n${b} is not a list`],
  ["OSC with LF, BEL-terminated", (a, b) => `bad ref \u001b]0;x\nx\u0007${a}\n${b} is not a list`],
  ["OSC with LF, ST-terminated", (a, b) => `bad ref \u001b]0;x\nx\u001b\\${a}\n${b} is not a list`],
  ["C1 OSC with LF", (a, b) => `bad ref \u009d0;x\nx\u009c${a}\n${b} is not a list`]
];

describe("r8 P2-3: the framework receipt summary masks the joined lines", () => {
  for (const [name, message] of VARIANTS) {
    it(`${name}: shows no piece of a registered value held with an LF for its space`, async () => {
      const shown: string[] = [];
      for (let rep = 0; rep < REPS; rep += 1) {
        const a = draw(10), b = draw(10);
        process.env[REGISTERED_NAME] = `${a} ${b}`;
        const out = await statusWithThrownMessage(message(a, b));
        expect(out, `framework ${name} rep=${rep}: the receipt error is shown`).toContain("invalid proof receipt: ");
        const n = shownPieces(out, `${a}${b}`) + shownPieces(out, a) + shownPieces(out, b);
        if (n > 0) shown.push(`rep=${rep} n=${n}`);
      }
      expect(shown, `framework ${name}`).toEqual([]);
    }, 120_000);
  }
});
