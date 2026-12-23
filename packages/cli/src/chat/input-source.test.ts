import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bindEditorKeystroke, createChatBufferedLineQueueController, editLineInEditor, lineSource, raiseInterrupt, splitEditorCommand } from "./input-source.js";
import { EventEmitter } from "node:events";
import { createChatInputCoordinator } from "./terminal-io.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

it("cannot answer a control prompt with a queued chat turn", async () => {
  const queue = createChatBufferedLineQueueController(["queued chat turn"]);
  const io = { stdin: (async function* () { yield "fresh answer"; })() };
  const input = createChatInputCoordinator(io);
  input.setActiveIterator(lineSource(io, undefined, {
    bufferedLineQueue: queue, deferBufferedLines: true,
  })[Symbol.asyncIterator](), queue.dequeue);

  await expect(input.promptIo.withControlPrompt!({}, (session) => session.readLine(() => {}))).resolves.toBe("fresh answer");
  await expect(input.activeLineIterable()[Symbol.asyncIterator]().next()).resolves.toEqual({ done: false, value: "queued chat turn" });
});

it("stamps real readline submissions and retires a cancelled read without carrying its draft", async () => {
  const tty = Object.assign(new PassThrough(), { isTTY: true });
  const output = new PassThrough().resume();
  const stdin = vi.spyOn(process, "stdin", "get").mockReturnValue(tty as unknown as typeof process.stdin);
  const stdout = vi.spyOn(process, "stdout", "get").mockReturnValue(output as unknown as typeof process.stdout);
  const input = createChatInputCoordinator({});
  const stamp = vi.fn(input.stampPhysicalSubmission);
  const signal = new AbortController();
  try {
    input.setActiveIterator(lineSource({}, undefined, {
      multiline: false, deferBufferedLines: true, onPhysicalSubmission: stamp
    })[Symbol.asyncIterator]());
    const retired = input.promptIo.withControlPrompt!({ signal: signal.signal }, (session) => session.readLine(() => {}));
    tty.write("retired draft");
    signal.abort();
    await expect(retired).resolves.toBeUndefined();
    expect(stamp).not.toHaveBeenCalled();

    const rendered = vi.fn();
    const next = input.promptIo.withControlPrompt!({}, (session) => session.readLine(rendered));
    await vi.waitFor(() => expect(rendered).toHaveBeenCalledWith("foreground"));
    tty.write("fresh\r");
    await expect(next).resolves.toBe("fresh");
    expect(stamp.mock.calls).toEqual([[{ value: "fresh", done: false }]]);

    const composer = input.activeLineIterable()[Symbol.asyncIterator]().next();
    const nextRendered = vi.fn();
    const overComposer = input.promptIo.withControlPrompt!({}, (session) => session.readLine(nextRendered));
    tty.write("for the composer\r");
    await vi.waitFor(() => expect(nextRendered).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 150)); // sooner, it would be the rest of the same block
    tty.write("for the question\r");
    await expect(overComposer).resolves.toBe("for the question");
    await expect(composer).resolves.toEqual({ value: "for the composer", done: false });

    const finalRendered = vi.fn();
    const atEof = input.promptIo.withControlPrompt!({}, (session) => session.readLine(finalRendered));
    await vi.waitFor(() => expect(finalRendered).toHaveBeenCalled());
    stamp.mockClear();
    tty.end("unsubmitted draft");
    await expect(atEof).resolves.toBeUndefined();
    expect(stamp).not.toHaveBeenCalled();
  } finally {
    input.close();
    tty.destroy();
    output.destroy();
    stdin.mockRestore();
    stdout.mockRestore();
  }
});

describe("pasted input at the terminal", () => {
  const start = (options: Parameters<typeof lineSource>[2] = {}) => {
    const tty = Object.assign(new PassThrough(), { isTTY: true });
    const output = new PassThrough().resume();
    vi.spyOn(process, "stdin", "get").mockReturnValue(tty as unknown as typeof process.stdin);
    vi.spyOn(process, "stdout", "get").mockReturnValue(output as unknown as typeof process.stdout);
    const input = createChatInputCoordinator({});
    const queue = createChatBufferedLineQueueController();
    input.setActiveIterator(lineSource({}, undefined, {
      multiline: false, deferBufferedLines: true, bufferedLineQueue: queue, onPhysicalSubmission: input.stampPhysicalSubmission, ...options
    })[Symbol.asyncIterator](), queue.dequeue);
    const composer = input.activeLineIterable()[Symbol.asyncIterator]();
    const ask = async () => {
      const rendered = vi.fn();
      const answer = input.promptIo.withControlPrompt!({}, (session) => session.readLine(rendered));
      await vi.waitFor(() => expect(rendered).toHaveBeenCalled());
      return answer;
    };
    return { tty, input, queue, composer, ask };
  };
  let live: ReturnType<typeof start> | undefined;
  afterEach(() => {
    live?.input.close();
    live = undefined;
    vi.restoreAllMocks();
  });

  /** Counts the process SIGINTs raised, and keeps them from the test runner. */
  const sigints = (): (() => number) => {
    const emit = process.emit.bind(process) as (...args: unknown[]) => boolean;
    let raised = 0;
    vi.spyOn(process, "listenerCount").mockReturnValue(1);
    vi.spyOn(process, "emit").mockImplementation(((...args: unknown[]) => {
      if (args[0] !== "SIGINT") return emit(...args);
      raised += 1;
      return true;
    }) as typeof process.emit);
    return () => raised;
  };

  it("keeps a paste out of an open question and in the next message", async () => {
    const { tty, composer, ask } = live = start();
    const next = composer.next();
    tty.write("draft ");
    const answer = ask();
    await vi.waitFor(() => expect(tty.listenerCount("data")).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 20));
    tty.write("\u001b[200~o\ry\r\u001b[201~"); // marked
    await new Promise((resolve) => setTimeout(resolve, 150));
    tty.write("o\ry\r"); // unmarked, read in one go
    await new Promise((resolve) => setTimeout(resolve, 200));
    tty.write("d\r");
    await expect(answer).resolves.toBe("d");
    tty.write("\r");
    await expect(next).resolves.toEqual({ done: false, value: "draft o\nyo\ny" });
  });

  it("lets one pasted value answer a question after Enter", async () => {
    const { tty, ask } = live = start();
    const answer = ask();
    await new Promise((resolve) => setTimeout(resolve, 20));
    tty.write("\u001b[200~https://example.com/callback\n\u001b[201~");
    await new Promise((resolve) => setTimeout(resolve, 150));
    tty.write("\r");
    await expect(answer).resolves.toBe("https://example.com/callback");
  });

  it("joins an unmarked block that spans reads, and submits single lines as typed", async () => {
    const { tty, composer } = live = start();
    const first = composer.next();
    tty.write("one\rtwo");
    await new Promise((resolve) => setTimeout(resolve, 20));
    tty.write(" more\rthree\r");
    await expect(first).resolves.toEqual({ done: false, value: "one\ntwo more\nthree" });
    const typed = composer.next();
    tty.write("typed\r");
    await expect(typed).resolves.toEqual({ done: false, value: "typed" });
  });

  it("tags what was pasted, so an interrupt clears it and leaves typed lines", async () => {
    const onInterrupt = vi.fn(() => true);
    const { tty, queue, composer } = live = start({ onInterrupt });
    const turn = composer.next();
    tty.write("start\r");
    await turn;
    tty.write("typed follow-up\r");
    tty.write("\u001b[200~pasted\rlines\u001b[201~\r");
    tty.write("\u001b[200~unsent\rpaste\u001b[201~");
    await vi.waitFor(() => expect(queue.snapshot()).toEqual(["typed follow-up", "pasted\nlines"]));
    expect(queue.clearPasted()).toEqual(["pasted\nlines"]);
    tty.write("\u0003");
    tty.write("typed again\r");
    await vi.waitFor(() => expect(queue.snapshot()).toEqual(["typed follow-up", "typed again"]));
    expect(onInterrupt).toHaveBeenCalledTimes(1);
  });

  it("one Ctrl-C reaches running work once and keeps the input open; while that work stops, the next ends the input", async () => {
    const answers = [true, false];
    const onInterrupt = vi.fn(() => answers.shift() ?? false);
    const raised = sigints();
    const { tty, composer } = live = start({ onInterrupt });
    const next = composer.next();
    tty.write("\u0003");
    tty.write("still here\r");
    await expect(next).resolves.toEqual({ done: false, value: "still here" });
    const last = composer.next();
    tty.write("\u0003");
    await expect(last).resolves.toEqual({ done: true, value: undefined });
    expect(onInterrupt).toHaveBeenCalledTimes(2);
    expect(raised()).toBe(0); // `onInterrupt` raises it for the running work itself
  });

  it.each([
    ["the chat asks for it", (): "raise" => "raise"],
    ["nobody handles Ctrl-C", undefined],
  ])("raises the process SIGINT when %s, unless Ctrl-C dropped an unsent paste", async (_name, onInterrupt) => {
    const raised = sigints();
    const { tty, composer } = live = start(onInterrupt === undefined ? {} : { onInterrupt });
    const next = composer.next();
    tty.write("\u001b[200~a\rb\u001b[201~\u0003");
    tty.write("typed\r");
    await expect(next).resolves.toEqual({ done: false, value: "typed" });
    expect(raised()).toBe(0);
    tty.write("\u0003");
    await vi.waitFor(() => expect(raised()).toBe(1));
  });

  it("ends the input on Ctrl-C when nothing is running, but first drops an unsent paste", async () => {
    const { tty, composer } = live = start({ onInterrupt: () => false });
    const next = composer.next();
    tty.write("\u001b[200~a\rb\u001b[201~\u0003");
    tty.write("typed\r");
    await expect(next).resolves.toEqual({ done: false, value: "typed" });
    const last = composer.next();
    tty.write("\u0003");
    await expect(last).resolves.toEqual({ done: true, value: undefined });
  });
});

describe("editLineInEditor ($EDITOR round-trip seam)", () => {
  it("replaces the buffer with the stub-edited content", async () => {
    const openInEditor = vi.fn((_current: string) => "edited in editor");

    await expect(
      editLineInEditor("original input", { editorCommand: "vi", openInEditor })
    ).resolves.toBe("edited in editor");
    expect(openInEditor).toHaveBeenCalledWith("original input", "vi");
  });

  it("trims a single trailing newline from the edited content", async () => {
    await expect(
      editLineInEditor("x", { editorCommand: "vi", openInEditor: () => "two lines\nkept\n" })
    ).resolves.toBe("two lines\nkept");
  });

  it("is a fail-soft no-op when no editor is configured", async () => {
    // Neither VISUAL nor EDITOR set, and no explicit command: the buffer is kept as-is and the
    // editor is never opened. Env is stubbed so the assertion holds regardless of the host env.
    vi.stubEnv("VISUAL", "");
    vi.stubEnv("EDITOR", "");
    const openInEditor = vi.fn((_current: string) => "should never run");

    await expect(editLineInEditor("keep me", { openInEditor })).resolves.toBe("keep me");
    expect(openInEditor).not.toHaveBeenCalled();

    // An explicit blank command is also treated as "no editor".
    await expect(
      editLineInEditor("keep me too", { editorCommand: "   ", openInEditor })
    ).resolves.toBe("keep me too");
    expect(openInEditor).not.toHaveBeenCalled();
  });

  it("falls back to $VISUAL then $EDITOR when no command is passed", async () => {
    vi.stubEnv("VISUAL", "");
    vi.stubEnv("EDITOR", "nano");
    const fromEditor = vi.fn((_current: string, command: string) => `edited via ${command}`);
    await expect(editLineInEditor("x", { openInEditor: fromEditor })).resolves.toBe("edited via nano");

    vi.stubEnv("VISUAL", "code -w");
    const fromVisual = vi.fn((_current: string, command: string) => `edited via ${command}`);
    await expect(editLineInEditor("x", { openInEditor: fromVisual })).resolves.toBe("edited via code -w");
  });

  it("keeps the original line when the editor spawn/read fails", async () => {
    await expect(
      editLineInEditor("survives the crash", {
        editorCommand: "vi",
        openInEditor: () => {
          throw new Error("spawn ENOENT");
        }
      })
    ).resolves.toBe("survives the crash");
  });
});

describe("splitEditorCommand ($EDITOR with arguments)", () => {
  it("splits an editor command line into argv — `code --wait` used to spawn as one missing binary", () => {
    expect(splitEditorCommand("code --wait")).toEqual(["code", "--wait"]);
    expect(splitEditorCommand("  subl   -w ")).toEqual(["subl", "-w"]);
    expect(splitEditorCommand("emacsclient -t -a ''")).toEqual(["emacsclient", "-t", "-a", ""]);
  });
  it("honours quotes and escaped spaces, and keeps Windows separators", () => {
    expect(splitEditorCommand('"/Applications/My Editor.app/bin/ed" --wait')).toEqual(["/Applications/My Editor.app/bin/ed", "--wait"]);
    expect(splitEditorCommand("/opt/my\\ editor/bin/ed -n")).toEqual(["/opt/my editor/bin/ed", "-n"]);
    expect(splitEditorCommand("C:\\tools\\ed.exe /w")).toEqual(["C:\\tools\\ed.exe", "/w"]);
  });
});

describe("editLineInEditor notices", () => {
  it("reports a missing editor and a failed spawn instead of failing silently", async () => {
    vi.stubEnv("VISUAL", "");
    vi.stubEnv("EDITOR", "");
    const onNoEditor = vi.fn();
    await expect(editLineInEditor("kept", { onNoEditor })).resolves.toBe("kept");
    expect(onNoEditor).toHaveBeenCalledTimes(1);

    const onError = vi.fn();
    await expect(editLineInEditor("kept too", {
      editorCommand: "code --wait",
      onError,
      openInEditor: () => { throw new Error("spawn code ENOENT"); }
    })).resolves.toBe("kept too");
    expect(onError).toHaveBeenCalledWith("code --wait: spawn code ENOENT");
  });
});

describe("bindEditorKeystroke (Ctrl-X Ctrl-E chord interception)", () => {
  const CTRL_X = Buffer.from([0x18]);
  const CTRL_E = Buffer.from([0x05]);

  function fakeReadline() {
    const input = new PassThrough() as PassThrough & { isTTY?: boolean };
    return {
      rl: {
        input,
        line: "hello",
        cursor: 5,
        pause: vi.fn(),
        resume: vi.fn(),
        prompt: vi.fn(),
        write: vi.fn()
      },
      input
    };
  }

  const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

  it("submits multi-line edited content as one buffered value", async () => {
    const { rl, input } = fakeReadline();
    const submit = vi.fn();
    bindEditorKeystroke(rl, submit, () => "multi\nline");

    input.write(CTRL_X);
    input.write(CTRL_E);
    await tick();

    expect(submit).toHaveBeenCalledWith("multi\nline");
  });

  it("restores single-line edited content into the readline buffer instead of submitting", async () => {
    const { rl, input } = fakeReadline();
    const submit = vi.fn();
    bindEditorKeystroke(rl, submit, () => "single");

    input.write(CTRL_X);
    input.write(CTRL_E);
    await tick();

    expect(submit).not.toHaveBeenCalled();
    expect(rl.write).toHaveBeenCalledWith("single");
  });

  it("ignores Ctrl-E that is not preceded by Ctrl-X (preserves readline end-of-line)", async () => {
    const { rl, input } = fakeReadline();
    const submit = vi.fn();
    const edit = vi.fn(() => "should not run");
    bindEditorKeystroke(rl, submit, edit);

    input.write(CTRL_E);
    await tick();

    expect(edit).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it("detaches the keypress listener so the chord stops firing after close", async () => {
    const { rl, input } = fakeReadline();
    const submit = vi.fn();
    const detach = bindEditorKeystroke(rl, submit, () => "edited");
    detach();

    input.write(CTRL_X);
    input.write(CTRL_E);
    await tick();

    expect(submit).not.toHaveBeenCalled();
    expect(rl.write).not.toHaveBeenCalled();
  });
});

describe("raiseInterrupt (line-mode Ctrl-C)", () => {
  const fakeRl = () => ({ close: vi.fn() });

  it("raises the process SIGINT instead of closing input when the chat listens for it", () => {
    const rl = fakeRl();
    const proc = new EventEmitter();
    const onSigint = vi.fn();
    proc.on("SIGINT", onSigint);
    raiseInterrupt(rl, proc as never);

    expect(onSigint).toHaveBeenCalledWith("SIGINT");
    expect(rl.close).not.toHaveBeenCalled();
  });

  it("keeps readline's own close when nothing listens for SIGINT", () => {
    const rl = fakeRl();
    raiseInterrupt(rl, new EventEmitter() as never);

    expect(rl.close).toHaveBeenCalledTimes(1);
  });
});
