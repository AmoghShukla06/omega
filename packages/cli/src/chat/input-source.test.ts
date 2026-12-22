import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bindEditorKeystroke, createChatBufferedLineQueueController, editLineInEditor, forwardReadlineInterrupt, lineSource, splitEditorCommand } from "./input-source.js";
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

describe("forwardReadlineInterrupt (line-mode Ctrl-C)", () => {
  function fakeRl() {
    const rl = new EventEmitter() as EventEmitter & { close: ReturnType<typeof vi.fn> };
    rl.close = vi.fn();
    return rl;
  }

  it("raises the process SIGINT instead of closing input when the chat listens for it", () => {
    const rl = fakeRl();
    const proc = new EventEmitter();
    const onSigint = vi.fn();
    proc.on("SIGINT", onSigint);
    forwardReadlineInterrupt(rl, proc as never);

    rl.emit("SIGINT");

    expect(onSigint).toHaveBeenCalledWith("SIGINT");
    expect(rl.close).not.toHaveBeenCalled();
  });

  it("keeps readline's own close when nothing listens for SIGINT", () => {
    const rl = fakeRl();
    forwardReadlineInterrupt(rl, new EventEmitter() as never);

    rl.emit("SIGINT");

    expect(rl.close).toHaveBeenCalledTimes(1);
  });
});
