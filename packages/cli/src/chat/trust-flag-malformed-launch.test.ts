import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelProvider } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { savedDirectoryTrustDecision } from "./directory-trust.js";

const cleanup: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function launch(flags: readonly string[]) {
  const home = mkdtempSync(path.join(tmpdir(), "omega-trust-flag-home-"));
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-trust-flag-ws-"));
  cleanup.push(home, workspace);
  let calls = 0;
  const provider: ModelProvider = {
    id: "gpt-4o",
    supports: ["text"],
    async generate() {
      calls += 1;
      return { content: "ran" };
    },
  };
  let stdout = "";
  let stderr = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  const env = { ...process.env, OMEGA_HOME: home, HOME: home };
  const code = await chatCommand(
    ["--model", "gpt-4o", "--no-tui", "--lean", "--workspace", workspace, ...flags, "say hi"],
    {
      stdout: {
        isTTY: false,
        write: (chunk: string) => {
          stdout += chunk;
          return true;
        },
      },
      provider,
      env,
    },
  );
  return {
    code,
    calls,
    stdout,
    stderr,
    saved: savedDirectoryTrustDecision({ workspaceRoot: workspace, env }),
  };
}

describe("omega chat with a --trust-directory value it cannot read", () => {
  it.each([
    [["--trust-directory", "trust"], 'must be trusted or reduced, got "trust"'],
    [["--trust-directory=maybe"], 'must be trusted or reduced, got "maybe"'],
    [["--trust-directory", "trusted", "--trust-directory=reduced"], "two different decisions"],
  ])("%j stops with exit 2 before any model call", async (flags, reason) => {
    const run = await launch(flags);
    expect(run).toMatchObject({ code: 2, calls: 0, saved: undefined });
    expect(run.stderr).toContain("omega chat did not start: --trust-directory");
    expect(run.stderr).toContain(reason);
  });

  it("prints the refusal as JSON with --json", async () => {
    const run = await launch(["--trust-directory=maybe", "--json"]);
    expect(run).toMatchObject({ code: 2, calls: 0 });
    expect(JSON.parse(run.stdout)).toEqual({
      ok: false,
      error: 'omega chat did not start: --trust-directory must be trusted or reduced, got "maybe".',
    });
  });

  it("still runs with a value it can read", async () => {
    const run = await launch(["--trust-directory", "trusted", "--json"]);
    expect(run).toMatchObject({ code: 0, calls: 1, saved: "trusted" });
  });
});
