/**
 * Line-mode chat's `--max-retries`, and a `maxRetries` saved in the config, also set how often a model call of a
 * society is sent again after a rate limit. The planning call here is always refused, so its requests are counted.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  SOCIETY_GOAL_PLANNER_AGENT_ID,
  type ModelProvider,
} from "@omega/core";
import { afterAll, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { CHAT_AGENT_ID } from "../chat/agent-runtime.js";

const scratch = mkdtempSync(path.join(tmpdir(), "omega-line-society-retries-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Runs one chat turn that delegates to a society, and counts the requests each refused planning call sent. */
async function planningRequests(flags: readonly string[], saved?: number): Promise<number[]> {
  // By prompt: a helper team the delegation adds plans too, with a call of its own.
  const planning = new Map<string, number>();
  const provider: ModelProvider = {
    id: "limited-planner",
    supports: ["text"],
    async generate(request) {
      const prompt = request.messages
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
        .join("\n");
      if (request.agent.id === SOCIETY_GOAL_PLANNER_AGENT_ID) {
        planning.set(prompt, (planning.get(prompt) ?? 0) + 1);
        throw Object.assign(new Error("Rate limit reached"), {
          status: 429,
          replaySafe: true,
          retryAfterMs: 1,
        });
      }
      if (/ROLE DESCRIPTION:|fitScore/u.test(prompt))
        return { content: '{"fitScore": 80, "rationale": "fits"}' };
      if (
        request.agent.id === CHAT_AGENT_ID &&
        !request.messages.some((message) => message.role === "tool")
      )
        return {
          content: "",
          toolCalls: [
            {
              id: "call-1",
              name: "delegate_to_society",
              arguments: { task: "Write the release note" },
            },
          ],
        };
      return { content: "The release note is written." };
    },
  };
  const home = mkdtempSync(path.join(scratch, "home-"));
  if (saved !== undefined) {
    mkdirSync(path.join(home, ".omega"), { recursive: true });
    writeFileSync(
      path.join(home, ".omega", "config.json"),
      JSON.stringify({ chat: { maxRetries: saved } }),
    );
  }
  let out = "";
  const code = await chatCommand(
    [
      "--dangerously-allow-all-tools",
      "--model",
      provider.id,
      "--session",
      "society-retries",
      ...flags,
      "Write the release note",
    ],
    {
      stdout: { write: (chunk: string) => ((out += chunk), true) },
      isTty: false,
      color: false,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: home,
        OMEGA_HOME: path.join(home, ".omega"),
        OMEGA_BRAIN_DIR: path.join(home, "brain"),
        OMEGA_NO_UPDATE_CHECK: "1",
      },
      workspace: mkdtempSync(path.join(scratch, "ws-")),
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      provider,
    },
  );
  expect(code, out).toBe(0);
  return [...planning.values()];
}

describe("omega chat line mode: a society's model calls follow the chat's retry count", () => {
  it.each([
    ["--max-retries 0", ["--max-retries", "0"], undefined, 1],
    ["--max-retries 2", ["--max-retries", "2"], undefined, 3],
    ["a saved maxRetries of 0", [], 0, 1],
    ["a saved maxRetries of 1", [], 1, 2],
    ["--max-retries 0 over a saved 3", ["--max-retries", "0"], 3, 1],
  ] as const)(
    "%s",
    async (_name, flags, saved, requests) => {
      const sent = await planningRequests(flags, saved);
      expect(sent.length).toBeGreaterThan(0);
      expect(sent).toEqual(sent.map(() => requests));
    },
    120_000,
  );
});
