import { PassThrough } from "node:stream";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { requestChatConfirmation } from "./approval-gate.js";
import { createChatBufferedLineQueueController, lineSource } from "./input-source.js";
import { createChatInputCoordinator, withControlPrompt } from "./terminal-io.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup
    .splice(0)
    .reverse()
    .forEach((dispose) => dispose());
});

function readline() {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
  const output = new PassThrough();
  output.resume();
  const restoreIn = vi
    .spyOn(process, "stdin", "get")
    .mockReturnValue(input as unknown as typeof process.stdin);
  const restoreOut = vi
    .spyOn(process, "stdout", "get")
    .mockReturnValue(output as unknown as typeof process.stdout);
  const writes: string[] = [];
  const coordinator = createChatInputCoordinator({
    isTty: true,
    color: false,
    stdout: {
      write: (value) => {
        writes.push(String(value));
        return true;
      },
    },
  });
  const queue = createChatBufferedLineQueueController();
  try {
    const source = lineSource(coordinator.promptIo, [], {
      multiline: false,
      bufferedLineQueue: queue,
      deferBufferedLines: true,
      onPhysicalSubmission: coordinator.stampPhysicalSubmission,
    });
    coordinator.setActiveIterator(source[Symbol.asyncIterator](), queue.dequeue);
  } finally {
    restoreOut.mockRestore();
    restoreIn.mockRestore();
  }
  cleanup.push(() => {
    coordinator.close();
    input.destroy();
    output.destroy();
  });
  const ask = (origin: string, signal?: AbortSignal) =>
    withControlPrompt(coordinator.promptIo, { origin, signal }, (session) =>
      session.readLine((label) => {
        writes.push(label);
      }),
    );
  return {
    input,
    coordinator,
    ask,
    writes,
    composer: coordinator.activeLineIterable()[Symbol.asyncIterator](),
  };
}

it("keeps a composer draft typed before the question from becoming its answer", async () => {
  // Node's readline ignores cursor keys when created with TERM=dumb.
  const term = process.env.TERM;
  cleanup.push(() => {
    if (term === undefined) delete process.env.TERM;
    else process.env.TERM = term;
  });
  process.env.TERM = "xterm-256color";
  const { input, coordinator, composer, writes } = readline();
  const receiveTurn = vi.fn();
  const chatTurn = composer.next().then((turn) => {
    receiveTurn(turn);
    return turn;
  });
  input.write("once\x1b[D"); // Leave the composer cursor before the final 'e'.
  const question = requestChatConfirmation(coordinator.promptIo, true, {
    command: "inert label",
    risk: "high",
  });
  await setImmediate();
  expect(writes.join("")).toContain("inert label");
  input.write("\r");
  await expect(question).resolves.toBe(false);
  await setImmediate();
  expect(receiveTurn).not.toHaveBeenCalled();
  input.write("!\r");
  await expect(chatTurn).resolves.toMatchObject({ value: "onc!e" });
});

it("restores the composer draft without the partial answer when a question is canceled", async () => {
  const { input, ask, writes, composer } = readline();
  const turn = composer.next();
  input.write("saved composer draft");
  const signal = new AbortController();
  const question = ask("outgoing", signal.signal);
  await setImmediate();
  expect(writes).toEqual(["outgoing"]);
  input.write("partial answer");
  signal.abort();
  await expect(question).resolves.toBeUndefined();
  await setImmediate();
  input.write("\r");
  await expect(turn).resolves.toMatchObject({ value: "saved composer draft" });
});

it("does not take lines that arrive in one read as the answer to a question", async () => {
  const { input, ask, writes } = readline();
  const answered = vi.fn();
  const a = ask("outgoing");
  const b = ask("incoming");
  void a.then(answered);
  input.write("yes\rsecond line\rthird line\r");
  await new Promise((settle) => setTimeout(settle, 200));
  expect(answered).not.toHaveBeenCalled();
  expect(writes).toEqual(["outgoing"]);
  input.write("typed answer\r");
  await expect(a).resolves.toBe("typed answer");
  await setImmediate();
  input.write("next answer\r");
  await expect(b).resolves.toBe("next answer");
});

it("does not reuse a second Enter submitted under the outgoing question as a chat turn", async () => {
  const { input, ask, writes, composer } = readline();
  const a = ask("outgoing");
  const b = ask("incoming");
  const chatTurn = composer.next();
  for (const read of ["first answer\r", "\r"]) input.write(read);
  expect(writes).toEqual(["outgoing"]);
  await expect(a).resolves.toBe("first answer");
  await setImmediate();
  expect(writes).toEqual(["outgoing", "incoming"]);
  // Input within 100 ms of the last Enter counts as the rest of a paste, and the timer can end just short of that.
  await delay(10);
  input.write("fresh answer\r");
  await expect(b).resolves.toBe("fresh answer");
  await setImmediate();
  input.write("fresh chat message\r");
  await expect(chatTurn).resolves.toMatchObject({ value: "fresh chat message" });
});
