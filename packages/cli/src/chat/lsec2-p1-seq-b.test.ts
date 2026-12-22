import { existsSync } from "node:fs";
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

it("holds a competing lane card through the setup interview and its write decision", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "omega-control-setup-"));
  const lines = manualInput();
  const output: string[] = [];
  const origin = "background lane bg-9 · Reader";
  const command = "printf lane-setup-fixture";
  const provider: ModelProvider = {
    id: "fixture-setup",
    supports: ["text"],
    generate: vi.fn(async () => ({ content: "No model turn is needed for setup." })),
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
    const answerComposer = await lines.nextSubmission();
    let promptStart = output.length;
    answerComposer("/setup wizard");
    const answerBackend = await lines.nextSubmission();
    expect(output.slice(promptStart).join("")).toMatch(/Provider\/backend[^\n]*›/);
    const promptIo = create.mock.results[0]!.value.promptIo;
    lane = askingAsLane(
      (confirm) => laneApprovalChannel({ confirm }, origin).io.confirm!,
      () => requestChatConfirmation(promptIo, true, { command, risk: "high" }),
    );
    await setImmediate();
    expect(
      output.join(""),
      "a queued lane card must not render over the setup wizard",
    ).not.toContain(command);
    expect(output.slice(promptStart).join("")).toMatch(/foreground/i);
    promptStart = output.length;
    answerBackend("");

    let offeredYes = false;
    let sawWriteDecision = false;
    for (let index = 0; index < 40; index += 1) {
      const answer = await lines.nextSubmission();
      const prompt = output.slice(promptStart).join("");
      expect(prompt).toMatch(/›\s*$/);
      expect(output.join(""), "setup keeps the slot between questions").not.toContain(command);
      promptStart = output.length;
      if (/Write this config[^\n]*›/.test(prompt)) {
        sawWriteDecision = true;
        answer("no");
        break;
      }
      if (/Run setup verification receipts[^\n]*›/.test(prompt)) {
        offeredYes = true;
        answer("yes");
      } else {
        answer("");
      }
    }
    expect(offeredYes).toBe(true);
    expect(sawWriteDecision).toBe(true);

    const answerLane = await lines.nextSubmission();
    expect(output.join("")).toContain(command);
    expect(output.join("")).toContain(origin);
    answerLane("deny");
    await expect(lane).resolves.toBe(false);
    (await lines.nextSubmission())("/exit");
    await expect(chat).resolves.toBe(0);
    expect(output.join("")).toContain("setup wizard: not written (declined)");
    expect(existsSync(path.join(root, ".omega", "chat.config.json"))).toBe(false);
    expect(provider.generate).not.toHaveBeenCalled();
  } finally {
    lines.close();
    await Promise.allSettled([chat, lane]);
    create.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
