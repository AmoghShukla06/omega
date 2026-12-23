/**
 * GATE-CMP-018 — `omega chat --spend-max-usd` / `--spend-max-tokens` / `--spend-default-ceiling`.
 *
 * These configure the blocking pre-inference ledger built ONLY by `code-worker-chat-runtime.ts`.
 * They sat in the chat launch allowlist, so chat accepted them and read none of them. Measured
 * before this fix, driving the REAL live controller with `--spend-max-tokens 4`: the model call
 * fired anyway (provider calls = 1) and the system transcript was EMPTY — no cap, no warning, no
 * word to the operator.
 *
 * These tests pin that BOTH chat surfaces now refuse the flags, in BOTH argv encodings, and that
 * the refusal names where the flags do work.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { shouldRouteToChatTui } from "../chat-command/tui-routing.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import {
  assertChatSpendCapsUnset,
  formatUnsupportedChatSpendFlagError,
  unsupportedChatSpendFlags,
} from "./spend-cap-guard.js";

/** Counts model calls, so "refused" can be proven as "no inference happened", not just an exit code. */
class CountingProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  calls = 0;
  async generate(_request: ModelRequest): Promise<{ content: string }> {
    this.calls += 1;
    return { content: "ok" };
  }
  async *stream(_request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.calls += 1;
    yield { kind: "model.stream.completed", response: { content: "ok" } };
  }
}

function capture(): { stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return { stdout: { write: (v: string) => (buffer.push(v), true) }, text: () => buffer.join("") };
}

async function* scriptedLines(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) yield line;
}

let workspace: string;
beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), "omega-spend-cap-guard-"));
});
afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

/** A line-mode (classic surface) launch: injected stdin/stdout keep `shouldRouteToChatTui` false. */
async function runClassic(args: readonly string[]): Promise<{ code: number; text: string; calls: number }> {
  const out = capture();
  const provider = new CountingProvider();
  const code = await chatCommand(args, {
    stdout: out.stdout,
    stdin: scriptedLines(["hello", "/exit"]),
    isTty: false,
    workspace,
    provider,
    memory: new InMemoryMemoryStore(),
  });
  return { code, text: out.text(), calls: provider.calls };
}

describe("GATE-CMP-018 — hard spend caps are refused, not silently accepted", () => {
  describe("the classic (line-mode) surface", () => {
    it("refuses --spend-max-usd and fires no inference", async () => {
      const { code, text, calls } = await runClassic(["--spend-max-usd", "5"]);
      expect(code, `stdout was: ${text}`).toBe(1);
      expect(text).toContain("omega chat does not honor --spend-max-usd");
      expect(calls, "a refused launch must not reach the model").toBe(0);
    }, 60_000);

    it("refuses the `=` encoding too — the form `valueAfter` cannot see", async () => {
      // `valueAfter` resolves values with `args.indexOf(flag)`, so `--spend-max-usd=5` is invisible
      // to every consumer. A guard that matched only the space-separated form would leave the more
      // dangerous encoding — the one that is ALREADY silently dropped — walking straight through.
      const { code, text, calls } = await runClassic(["--spend-max-usd=5"]);
      expect(code, `stdout was: ${text}`).toBe(1);
      expect(text).toContain("omega chat does not honor --spend-max-usd");
      expect(calls).toBe(0);
    }, 60_000);

    it("refuses --spend-max-tokens — the twin dimension, not just the USD one", async () => {
      const { code, text, calls } = await runClassic(["--spend-max-tokens", "100000"]);
      expect(code, `stdout was: ${text}`).toBe(1);
      expect(text).toContain("omega chat does not honor --spend-max-tokens");
      expect(calls).toBe(0);
    }, 60_000);

    it("refuses --spend-default-ceiling", async () => {
      const { code, text, calls } = await runClassic(["--spend-default-ceiling", "10"]);
      expect(code, `stdout was: ${text}`).toBe(1);
      expect(text).toContain("omega chat does not honor --spend-default-ceiling");
      expect(calls).toBe(0);
    }, 60_000);
  });

  it.each([["--spend-=5"], ["--spend-", "5"]])(
    "refuses a malformed spend-family token before line-mode inference: %j",
    async (...args) => {
      // Built CLI167 reached the provider and exited0 for both spellings. There is no later
      // unknown-flag guard in line mode, so an empty suffix cannot be skipped here.
      const { code, text, calls } = await runClassic(args);
      expect(code, text).toBe(1);
      expect(text).toContain("omega chat does not honor --spend-");
      expect(calls).toBe(0);
    }
  );

  describe("the TUI (default) surface", () => {
    it("a --tui launch carrying a spend cap is refused BEFORE the TUI is mounted", async () => {
      // This argv really does route to the TUI, so the refusal is preempting the default surface
      // and not merely sitting on a branch line mode happens to take.
      expect(shouldRouteToChatTui(["--tui", "--spend-max-usd", "5"], {})).toBe(true);
      const out = capture();
      const code = await chatCommand(["--tui", "--spend-max-usd", "5"], {
        stdout: out.stdout,
        workspace,
        memory: new InMemoryMemoryStore(),
      });
      expect(code, `stdout was: ${out.text()}`).toBe(1);
      expect(out.text()).toContain("omega chat does not honor --spend-max-usd");
    }, 30_000);

    it("the live controller itself refuses — the surface the reproduction measured", async () => {
      // The pre-fix measurement drove exactly this constructor with `--spend-max-tokens 4` and got
      // provider calls = 1 with an empty system transcript. It is also what the gateway's
      // `createChatTurnRunner` builds from the gateway command's own argv, so this backstop covers
      // the callers that never pass through `chatCommand`'s validation at all.
      expect(() =>
        createLiveTuiController({
          io: { provider: new CountingProvider(), memory: new InMemoryMemoryStore(), workspace },
          args: ["--model", "gemini-3.5-flash", "--spend-max-tokens", "4"],
          workspaceRoot: workspace,
        }),
      ).toThrow(/does not honor --spend-max-tokens/);
    });

    it("the live controller refuses the `=` encoding as well", () => {
      expect(() =>
        createLiveTuiController({
          io: { provider: new CountingProvider(), memory: new InMemoryMemoryStore(), workspace },
          args: ["--spend-max-usd=5"],
          workspaceRoot: workspace,
        }),
      ).toThrow(/does not honor --spend-max-usd/);
    });
  });

  describe("what the guard matches", () => {
    it("matches the whole --spend-* family, not the three names in the defect row", () => {
      // Enumerating names is the trap this program has already seen twice: a backstop that listed
      // one encoding, and one that listed one spelling. The custom-pricing flags configure the same
      // unreachable ledger and would otherwise be accepted in silence.
      expect(unsupportedChatSpendFlags(["--spend-input-per-million-usd", "1"])).toEqual([
        "--spend-input-per-million-usd",
      ]);
      expect(unsupportedChatSpendFlags(["--spend-warn"])).toEqual(["--spend-warn"]);
    });

    it("reaches past a `--` separator, because every argv consumer does", () => {
      // `hasFlag`/`valueAfter`/`numberArg` all scan the whole array with indexOf/includes. A guard
      // that stopped at `--` would read the flag as absent while a parser read it as present.
      expect(unsupportedChatSpendFlags(["--", "--spend-max-usd", "5"])).toEqual(["--spend-max-usd"]);
    });

    it("does not over-fire: chat's own budgets and ordinary flags are untouched", () => {
      expect(
        unsupportedChatSpendFlags([
          "--model", "gemini-3.5-flash", "--cost-budget-usd", "5", "--token-budget", "100000",
          "--no-society-auto", "--organs=lean",
        ]),
      ).toEqual([]);
    });

    it("does not fire on a positional prompt that merely mentions a flag", () => {
      expect(unsupportedChatSpendFlags(["how do I use --spend-max-usd?"])).toEqual([]);
    });

    it("de-duplicates and preserves argv order", () => {
      expect(
        unsupportedChatSpendFlags(["--spend-max-tokens", "1", "--spend-max-usd=2", "--spend-max-tokens=3"]),
      ).toEqual(["--spend-max-tokens", "--spend-max-usd"]);
    });
  });

  describe("the superset invariant — what the code-worker parser can read, the guard refuses", () => {
    // The trap this program has rejected twice is a backstop that enumerates ONE encoding of an
    // attack. The defence is not a longer list but an invariant: the guard matches the `--spend-`
    // prefix, which strictly contains every encoding any consumer can read. This test pins the
    // containment for every flag the code-worker lane actually reads, in both encodings.
    //
    // ROUND 4 — the containment is now load-bearing rather than incidental. When this test was
    // written `codeWorkerSpendBudget` resolved every flag through `numberArg` -> `valueAfter` ->
    // `args.indexOf(flag)`, an EXACT-token match, so the bare token was the only encoding ANY
    // consumer could honor and the `=` cases below were belt-and-braces. `code-worker-spend-argv.ts`
    // now normalizes the family in that lane, so `--spend-max-usd=5` really does configure a ledger
    // there; the `=` cases below are the ones that keep chat from accepting what it still cannot
    // enforce. The assertions are unchanged — only this claim about the other lane was.
    const readByCodeWorker = [
      "--spend-max-usd",
      "--spend-max-tokens",
      "--spend-default-ceiling",
      "--spend-input-per-million-usd",
      "--spend-output-per-million-usd",
      "--spend-warn",
    ] as const;

    it.each(readByCodeWorker)("refuses %s in the bare-token form the parser reads", (flag) => {
      expect(unsupportedChatSpendFlags([flag, "5"])).toContain(flag);
    });

    it.each(readByCodeWorker)("refuses %s in the `=` form as well", (flag) => {
      expect(unsupportedChatSpendFlags([`${flag}=5`])).toContain(flag);
    });
  });

  describe("the message", () => {
    it("names the command that DOES honor the flags and chat's own budgets", () => {
      const message = formatUnsupportedChatSpendFlagError(["--spend-max-usd"]);
      expect(message).toContain("--cost-budget-usd");
      expect(message).toContain("--token-budget");
    });

    it("says what chat's own budgets do now: they warn and start no further society route or task-tree member, never stopping the lead's turn (SOC-S2)", () => {
      const message = formatUnsupportedChatSpendFlagError(["--spend-max-usd"]);
      expect(message).toContain("Chat's own session budgets (they warn; past them no further member of a society route or task-tree team starts, never the lead's turn; delegate_to_society, plan_task_tree and wide_research are counted but not stopped):");
      expect(message).not.toContain("they do not block");
      expect(() => assertChatSpendCapsUnset(["--spend-max-usd", "5"]))
        .toThrow("session budgets, which warn and, past them, start no further member of a society route or task-tree team, never stopping the lead's turn (delegate_to_society, plan_task_tree and wide_research are counted but not stopped).");
      expect(() => assertChatSpendCapsUnset(["--spend-max-usd", "5"])).not.toThrow(/advisory session budgets/);
    });

    it("names an invocation that actually parses, not a plausible-looking one", () => {
      // `codeWorkerCommand` routes on args[0]: `chat` (aliases run/ask/prototype) is the subcommand
      // whose `rest` reaches `codeWorkerSpendBudget`. A bare `omega code-worker "<task>"` would be
      // read as an unknown subcommand, so pointing an operator at it would be a redirection to
      // nowhere — the same silent uselessness this defect is about, one level out.
      const message = formatUnsupportedChatSpendFlagError(["--spend-max-usd"]);
      expect(message).toContain('omega code-worker chat --task "<task>" --spend-max-usd 5');
    });

    it("agrees with itself in both counts", () => {
      expect(formatUnsupportedChatSpendFlagError(["--spend-max-usd"]))
        .toContain("The --spend-* flag configures the pre-inference spend ledger");
      expect(formatUnsupportedChatSpendFlagError(["--spend-max-usd", "--spend-max-tokens"]))
        .toContain("The --spend-* flags configure the pre-inference spend ledger");
    });

    it("does not call the whole family a hard cap: --spend-warn and the default ceiling are warn-mode", () => {
      // `codeWorkerSpendBudget` defaults to mode "block" for an explicit --spend-max-*, but
      // --spend-default-ceiling yields `{ mode: "warn" }` and --spend-warn downgrades block->warn.
      // The DEFECTS row calls all three "mode block HARD caps"; one of them is not.
      const message = formatUnsupportedChatSpendFlagError(["--spend-default-ceiling"]);
      expect(message).toContain("blocking by default, advisory with --spend-warn");
    });
  });
});
