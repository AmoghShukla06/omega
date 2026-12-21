import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function manualInput() {
  type Resolve = (result: IteratorResult<string>) => void;
  let requested = deferred<Resolve>();
  let pending: Resolve | undefined;
  let closed = false;
  const eof = { done: true, value: undefined } as const;
  const stdin: AsyncIterable<string> = {
    [Symbol.asyncIterator]: () => ({
      next() {
        if (closed) return Promise.resolve(eof);
        const line = deferred<IteratorResult<string>>();
        pending = line.resolve;
        requested.resolve(line.resolve);
        return line.promise;
      },
    }),
  };
  return {
    stdin,
    async nextSubmission() {
      const accept = await requested.promise;
      requested = deferred<Resolve>();
      return (value: string) => {
        pending = undefined;
        accept({ done: false, value });
      };
    },
    close() {
      closed = true;
      pending?.(eof);
    },
  };
}

async function planGateAnswer(answer: string) {
  const root = await mkdtemp(path.join(tmpdir(), "omega-plan-choice-"));
  const lines = manualInput();
  const output: string[] = [];
  const runStep = vi.fn();
  const provider: ModelProvider = {
    id: "fixture-plan-choice",
    supports: ["text"],
    async generate(request) {
      const userText = String(
        [...request.messages].reverse().find((message) => message.role === "user")?.content,
      );
      if (userText.includes("Execute ONLY this step")) {
        runStep();
        return { content: "Fixture step ran." };
      }
      return {
        content: JSON.stringify({
          steps: [
            {
              title: "Review the plan fixture",
              intent: "Inspect synthetic text",
              preview: "printf plan-fixture",
              risk: "high",
              reversible: true,
              reversibility: "No side effects",
            },
          ],
        }),
      };
    },
  };
  const chat = chatCommand(["--model", provider.id, "--no-tui"], {
    provider,
    workspace: root,
    env: { OMEGA_HOME: path.join(root, "home") },
    isTty: true,
    color: false,
    stdin: lines.stdin,
    stdout: {
      write: (chunk: string) => {
        output.push(chunk);
        return true;
      },
    },
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
  });
  try {
    (await lines.nextSubmission())("/plan inspect the fixture");
    const answerPlan = await lines.nextSubmission();
    expect(output.join("")).toContain("[a]pprove");
    answerPlan(answer);
    (await lines.nextSubmission())("/exit");
    await expect(chat).resolves.toBe(0);
    return { text: output.join(""), ran: runStep.mock.calls.length };
  } finally {
    lines.close();
    await Promise.allSettled([chat]);
    await rm(root, { recursive: true, force: true });
  }
}

for (const answer of ["y", "yes", "ok", "approved"]) {
  it(`the /plan step gate skips the step on the unlisted answer ${JSON.stringify(answer)}`, async () => {
    const result = await planGateAnswer(answer);
    expect(result.ran).toBe(0);
    expect(result.text).toContain("No valid choice entered. The step did not run.");
    expect(result.text).toContain("0 verified · 0 unverified · 0 failed · 1 skipped");
  }, 30_000);
}

it("the /plan step gate still runs the step on its listed answer a", async () => {
  const result = await planGateAnswer("a");
  expect(result.ran).toBe(1);
  expect(result.text).not.toContain("No valid choice entered");
}, 30_000);
