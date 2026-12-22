import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../dist/index.js");

type Input = { readonly pipe: "closed" | "left open" | "none"; readonly text?: string };

describe("omega chat --continue <word> in a real process with no terminal", () => {
  let dir = "";
  const launch = async (args: readonly string[], { pipe, text }: Input) => {
    const child = spawn(process.execPath, [cli, "chat", "--backend", "echo", ...args], {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        OMEGA_HOME: path.join(dir, ".omega-home"),
        OMEGA_TELEMETRY: "0",
        DO_NOT_TRACK: "1",
        OMEGA_NO_UPDATE_CHECK: "1",
      },
      stdio: [pipe === "none" ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let out = "";
    child.stdout!.on("data", (chunk) => (out += chunk));
    child.stdin?.on("error", () => undefined); // chat may exit before it reads
    if (text !== undefined) child.stdin!.write(text);
    if (pipe === "closed") child.stdin!.end();
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    return { code, out };
  };
  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-continue-pipe-"));
    await launch(["--session", "s-last"], { pipe: "closed", text: "hello\n/exit\n" });
  }, 60_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it.each<Input>([
    { pipe: "closed", text: "msg\n" },
    { pipe: "closed" },
    { pipe: "closed", text: " \n" },
    { pipe: "left open", text: "msg" },
    { pipe: "left open" },
    { pipe: "none" },
  ])(
    "exits 1 and runs no turn when no title matches: $pipe $text",
    async (input) => {
      const { code, out } = await launch(["--continue", "old title"], input);
      expect(code, out).toBe(1);
      expect(out).toContain('Send it as a prompt: omega chat --continue -- "old title"');
      expect(out).not.toContain("resumed session");
    },
    60_000,
  );

  it("runs the command it prints, and keeps the old JSON keys", async () => {
    const sent = await launch(["--continue", "--", "old title"], { pipe: "left open" });
    expect(sent.code, sent.out).toBe(0);
    expect(sent.out).toContain("resumed session s-last");
    const { code, out } = await launch(["--json", "--continue", "old title"], { pipe: "none" });
    expect(code).toBe(1);
    expect(JSON.parse(out)).toMatchObject({
      continue: {
        ok: false,
        reason: "title_not_found",
        requested: "old title",
        candidates: [],
        next: { resume: "omega chat --session <id>", newest: "omega chat --continue" },
      },
    });
  }, 60_000);
});
