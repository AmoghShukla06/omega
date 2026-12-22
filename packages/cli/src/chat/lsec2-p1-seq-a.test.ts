import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { requestChatConfirmation } from "./approval-gate.js";
import { laneApprovalChannel } from "./background-runtime.js";
import { askingAsLane } from "./lane-approval-origin.js";
import * as terminalIo from "./terminal-io.js";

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

it("shows a lane card only after the live /plan step gate has taken its answer", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "omega-control-plan-"));
  const lines = manualInput();
  const output: string[] = [];
  const origin = "background lane bg-7 · Reader";
  const command = "printf lane-plan-fixture";
  const runStep = vi.fn();
  const provider: ModelProvider = {
    id: "fixture-plan",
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
  const create = vi.spyOn(terminalIo, "createChatInputCoordinator");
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
  let lane: Promise<boolean> | undefined;
  try {
    (await lines.nextSubmission())("/plan inspect the fixture");
    const answerPlan = await lines.nextSubmission();
    expect(output.join("")).toContain("step gate");
    const promptIo = create.mock.results[0]!.value.promptIo;
    lane = askingAsLane(
      (confirm) => laneApprovalChannel({ confirm }, origin).io.confirm!,
      () => requestChatConfirmation(promptIo, true, { command, risk: "high" }),
    );
    await setImmediate();
    expect(output.join(""), "a queued lane card must not render over the plan gate").not.toContain(
      command,
    );
    expect(output.find((chunk) => chunk.includes("step gate"))).toMatch(/foreground/i);
    answerPlan("skip");

    const answerLane = await lines.nextSubmission();
    expect(output.join("")).toContain(command);
    expect(output.join("")).toContain(origin);
    answerLane("o");
    await expect(lane).resolves.toBe(true);
    (await lines.nextSubmission())("/exit");
    await expect(chat).resolves.toBe(0);
    expect(output.join("")).toContain("0 verified · 0 unverified · 0 failed · 1 skipped");
    expect(runStep).not.toHaveBeenCalled();
  } finally {
    lines.close();
    await Promise.allSettled([chat, lane]);
    create.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
