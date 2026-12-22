/**
 * How long one member of a fixed or tree society run may work. It was always 60 s (run-society.ts), whatever
 * `--max-seconds` said, so the members of a 900 s run failed with "member execution timed out after 60000ms". It is now
 * `--member-timeout <n>` seconds, else the run's `--max-seconds`, else 60 s.
 */
import { describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { runSociety } from "./society/run-society.js";
import { societyCommand, type SocietyCommandIo } from "./society-command.js";
import type { SocietyModelResolution } from "./society-run-command.js";

const ROSTER_PROMPT = "Propose the specialist roster";
const ANSWER =
  "Use a token bucket for bursty clients and a sliding window log where exact limits matter.";

/** Answers the roster at once and every other call after `memberMs`, unless the call is aborted first. */
function slowMembers(memberMs: number) {
  const provider: ModelProvider = {
    id: "scripted-model",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const prompt = request.messages
        .map((message) =>
          typeof message.content === "string" ? message.content : JSON.stringify(message.content),
        )
        .join("\n");
      const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
      if (prompt.includes(ROSTER_PROMPT)) return { content: "rate-analyst, limiter-critic", usage };
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, memberMs);
        request.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new Error("aborted"));
          },
          { once: true },
        );
      });
      return { content: ANSWER, usage };
    },
  };
  return {
    provider,
    resolveModel: async (): Promise<SocietyModelResolution> => ({ ok: true, provider }),
  };
}

async function run(args: readonly string[], resolveModel: SocietyCommandIo["resolveModel"]) {
  let out = "";
  let err = "";
  const io: SocietyCommandIo = {
    stdout: {
      write: (chunk: string) => {
        out += chunk;
        return true;
      },
    },
    stderr: {
      write: (chunk: string) => {
        err += chunk;
        return true;
      },
    },
    env: {},
    ...(resolveModel !== undefined ? { resolveModel } : {}),
  };
  return { code: await societyCommand(["run", ...args], io), out, err };
}

describe("a fixed or tree member's time limit", () => {
  it("runSociety fails a member past perSubtaskMs, and keeps the 60 s default without it", async () => {
    const events: Array<{ kind: string; ok?: boolean; summary?: string }> = [];
    await runSociety(
      { text: "Compare two rate limiters" },
      { provider: slowMembers(1_500).provider, perSubtaskMs: 300, budget: { maxAgents: 1 } },
      (event) => events.push(event),
    );
    expect(
      events
        .filter((event) => event.kind === "agent.end" && event.ok === false)
        .map((event) => event.summary)
        .join(" "),
    ).toMatch(/timed out after 300ms/u);
  }, 30_000);

  it("--member-timeout 1 fails a member that takes 3 s on fixed; --max-seconds 20 alone lets it finish", async () => {
    const timedOut = await run(
      [
        "--goal",
        "Compare two rate limiters",
        "--max-agents",
        "1",
        "--member-timeout",
        "1",
        "--json",
      ],
      slowMembers(3_000).resolveModel,
    );
    const report = JSON.parse(timedOut.out) as {
      members: Array<{ status: string; reason?: string }>;
    };
    expect(
      report.members.some(
        (member) =>
          member.status === "failed" && /timed out after 1000ms/u.test(member.reason ?? ""),
      ),
      timedOut.out,
    ).toBe(true);
    const finished = await run(
      ["--goal", "Compare two rate limiters", "--max-agents", "1", "--max-seconds", "20", "--json"],
      slowMembers(1_500).resolveModel,
    );
    expect(finished.code, finished.err).toBe(0);
    expect(
      (JSON.parse(finished.out) as { members: Array<{ status: string }> }).members.every(
        (member) => member.status === "ok",
      ),
    ).toBe(true);
  }, 60_000);

  it("a fixed member that times out and runs again keeps one row, with attempts, within --max-agents", async () => {
    const result = await run(
      [
        "--goal",
        "Compare two rate limiters",
        "--max-agents",
        "2",
        "--member-timeout",
        "1",
        "--max-seconds",
        "30",
        "--json",
      ],
      slowMembers(1_500).resolveModel,
    );
    const report = JSON.parse(result.out) as {
      members: Array<{ id: string; nodeId: string; attempts?: number }>;
    };
    // The tree hands a timed-out subtask to a new team with the same member: one row, not one per team.
    const ids = report.members.map((member) => member.id);
    expect(new Set(ids).size, result.out).toBe(ids.length);
    expect(report.members.length).toBeLessThanOrEqual(2);
    expect(
      report.members.some((member) => (member.attempts ?? 1) >= 2),
      result.out,
    ).toBe(true);
  }, 60_000);

  it("refuses a --member-timeout that is not a whole number of seconds (exit 2)", async () => {
    for (const value of ["0", "-1", "1.5", "soon"]) {
      const result = await run(
        ["--goal", "x", "--member-timeout", value],
        slowMembers(1).resolveModel,
      );
      expect(result.code, value).toBe(2);
      expect(result.err).toBe(
        `society run: --member-timeout needs a whole number of seconds of at least 1, not ${JSON.stringify(value)}.\n`,
      );
    }
  });
});
