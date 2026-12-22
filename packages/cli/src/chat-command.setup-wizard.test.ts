import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { chatCommand } from "./chat-command.js";

/** The setup wizard in line mode: `--onboarding` opens it, and its steps take `next`, `back` and `skip` on their own. */
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const freshDir = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-line-setup-"));
  dirs.push(dir);
  return dir;
};

async function lineChat(args: readonly string[], lines: readonly string[]): Promise<string> {
  const chunks: string[] = [];
  const home = freshDir();
  await chatCommand(["--backend", "echo", ...args], {
    isTty: false,
    workspace: freshDir(),
    env: {
      OMEGA_HOME: home,
      HOME: home,
      PATH: process.env.PATH ?? "",
      OMEGA_MODELS_DEV_REFRESH: "0",
      OMEGA_NO_UPDATE_CHECK: "1",
    } as NodeJS.ProcessEnv,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    stdout: { write: (chunk: string) => (chunks.push(String(chunk)), true) } as never,
    stdin: (async function* () {
      for (const line of lines) yield `${line}\n`;
    })() as never,
  });
  return chunks.join("");
}

/** The setup steps printed, in order (`setup 2/6` is 2). */
const steps = (text: string): readonly number[] =>
  [...text.matchAll(/setup (\d)\/\d/gu)].map((match) => Number(match[1]));

describe("the setup wizard in line mode", () => {
  it("--onboarding and --getstarted open it at launch; without them it stays closed", async () => {
    expect(steps(await lineChat(["--onboarding"], ["/exit"]))).toEqual([1]);
    expect(steps(await lineChat(["--getstarted"], ["/exit"]))).toEqual([1]);
    expect(steps(await lineChat([], ["/exit"]))).toEqual([]);
  });

  it("takes next, Enter, back and skip as its own keys", async () => {
    const text = await lineChat(["--onboarding"], ["next", "", "back", "skip", "/exit"]);
    expect(steps(text)).toEqual([1, 2, 3, 2]);
    expect(text).toContain("setup skipped");
    expect(text).not.toContain("echo:");
  });

  it("sends the same words to the model once the user is talking to it, or when no step is open", async () => {
    const talked = await lineChat(["--onboarding"], ["fix the login bug", "next", "/exit"]);
    expect(steps(talked)).toEqual([1]);
    const closed = await lineChat([], ["next", "/exit"]);
    expect(steps(closed)).toEqual([]);
    const resumed = await lineChat(
      ["--onboarding"],
      ["hello", "/getstarted next", "next", "/exit"],
    );
    expect(steps(resumed)).toEqual([1, 2, 3]);
  });
});
