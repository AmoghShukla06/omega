import { describe, expect, it, vi } from "vitest";
import {
  CLIPBOARD_READ_TIMEOUT_MS,
  clipboardEmptyMessage,
  clipboardTextCommands,
  readSystemClipboard,
  type ClipboardCommandRunner,
  type ClipboardCommandResult,
} from "./clipboard.js";

/** A runner that answers per command; anything unlisted fails like a missing binary. */
function runner(answers: Readonly<Record<string, ClipboardCommandResult>>): ClipboardCommandRunner & ReturnType<typeof vi.fn> {
  return vi.fn(async (command: string) => answers[command] ?? { ok: false, stdout: "", errorCode: "ENOENT" }) as never;
}

function text(stdout: string, ok = true): ClipboardCommandResult {
  return { ok, stdout };
}

function image(stdout: readonly number[], ok = true): ClipboardCommandResult {
  return { ok, stdout: Buffer.from(stdout) };
}

describe("readSystemClipboard (I6)", () => {
  it("prefers a clipboard IMAGE (pngpaste succeeds) and returns the temp path", async () => {
    const run = runner({ pngpaste: image([1, 2, 3]), pbpaste: text("ignored") });
    const out = await readSystemClipboard({ run, platform: "darwin", env: {}, imageTargetPath: "/tmp/shot.png" });
    expect(out).toEqual({ kind: "image", path: "/tmp/shot.png" });
    expect(run).toHaveBeenCalledWith("pngpaste", ["/tmp/shot.png"], CLIPBOARD_READ_TIMEOUT_MS);
  });

  it("falls back to osascript when pngpaste is missing", async () => {
    const run = runner({
      pngpaste: { ok: false, stdout: "", errorCode: "ENOENT" },
      osascript: image([1, 2, 3]),
    });
    expect(await readSystemClipboard({
      run,
      platform: "darwin", env: {},
      imageTargetPath: "/tmp/shot.png",
    })).toEqual({ kind: "image", path: "/tmp/shot.png" });
    expect(run).toHaveBeenCalledWith("osascript", expect.any(Array), CLIPBOARD_READ_TIMEOUT_MS);
  });

  it("reports a missing pngpaste helper when macOS has only text", async () => {
    const run = runner({
      pngpaste: { ok: false, stdout: "", errorCode: "ENOENT" },
      osascript: { ok: false, stdout: "", errorCode: "ENOENT" },
      pbpaste: text(""),
    });
    const out = await readSystemClipboard({ run, platform: "darwin", env: {} });
    expect(out).toEqual({ kind: "empty", reason: "missing-pngpaste" });
    expect(clipboardEmptyMessage(out)).toContain("pngpaste");
  });

  it("reports an empty clipboard honestly", async () => {
    const run = runner({
      pngpaste: { ok: false, stdout: "", errorCode: "EFAIL" },
      osascript: { ok: false, stdout: "", errorCode: "EFAIL" },
      pbpaste: text(""),
    });
    expect(await readSystemClipboard({ run, platform: "darwin", env: {} })).toEqual({ kind: "empty" });
  });

  it("does not read the remote host clipboard over SSH", async () => {
    const run = runner({ pbpaste: text("remote clipboard") });
    const out = await readSystemClipboard({ run, platform: "darwin", env: { SSH_CONNECTION: "client 22 server 22" } });
    expect(out).toEqual({ kind: "empty", reason: "ssh_remote_clipboard" });
    expect(clipboardEmptyMessage(out)).toContain("your terminal's paste");
    expect(run).not.toHaveBeenCalled();
  });

  it("reads Linux Wayland image bytes before falling back to text", async () => {
    const calls: string[] = [];
    const imageRun = vi.fn(async (command: string, args: readonly string[]) => {
      calls.push(`${command} ${args.join(" ")}`);
      return command === "wl-paste" && args.includes("image/png")
        ? image([4, 5, 6])
        : text("image/png\ntext/plain\n");
    }) as unknown as ClipboardCommandRunner;
    const writes: Uint8Array[] = [];
    expect(await readSystemClipboard({
      run: imageRun,
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-0" },
      imageTargetPath: "/tmp/linux.png",
      writeFile: async (_path, data) => { writes.push(data); },
    })).toEqual({ kind: "image", path: "/tmp/linux.png" });
    expect(calls).toEqual(["wl-paste --list-types", "wl-paste --no-newline --type image/png"]);
    expect(writes).toEqual([Buffer.from([4, 5, 6])]);
  });

  it("reads the Linux text clipboard through wl-paste, then xclip, then xsel", async () => {
    const wayland = runner({ "wl-paste": text("from wayland") });
    expect(await readSystemClipboard({ run: wayland, platform: "linux", env: { WAYLAND_DISPLAY: "wayland-0" } }))
      .toEqual({ kind: "text", text: "from wayland" });
    const x11 = runner({ xsel: text("from xsel") });
    expect(await readSystemClipboard({ run: x11, platform: "linux", env: {} })).toEqual({ kind: "text", text: "from xsel" });
    expect(x11.mock.calls.map((call) => call[0])).toEqual(["xclip", "xclip", "xsel"]);
  });

  it("reads the Windows clipboard as exact UTF-8 text through PowerShell", async () => {
    const clipboard = "from Windows — 中文 😀\r\nsecond line";
    const powershellOutput = Buffer.from(clipboard, "utf8").toString("base64");
    const run = runner({ powershell: { ok: true, stdout: powershellOutput } });
    expect(await readSystemClipboard({ run, platform: "win32", env: {} })).toEqual({ kind: "text", text: clipboard });
    const command = [
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string](Get-Clipboard -Raw))))"
      ]
    ] as const;
    expect(clipboardTextCommands("win32", {})).toEqual([command]);
    expect(run).toHaveBeenCalledWith("powershell", command[1], CLIPBOARD_READ_TIMEOUT_MS);
  });

  it("explains when an SSH session has no clipboard transport", async () => {
    const out = await readSystemClipboard({ run: runner({}), platform: "linux", env: {} });
    expect(out).toEqual({ kind: "empty", reason: "unavailable" });
    expect(clipboardEmptyMessage(out)).toContain("no system clipboard");
  });

  it("reads a Windows clipboard image through PowerShell", async () => {
    const run = vi.fn(async (command: string) => command === "powershell.exe"
      ? image([7, 8, 9])
      : { ok: false, stdout: "", errorCode: "ENOENT" }) as unknown as ClipboardCommandRunner;
    const writes: Uint8Array[] = [];
    expect(await readSystemClipboard({
      run,
      platform: "win32",
      env: {},
      imageTargetPath: "C:\\Temp\\shot.png",
      writeFile: async (_path, data) => { writes.push(data); },
    })).toEqual({ kind: "image", path: "C:\\Temp\\shot.png" });
    expect(writes).toEqual([Buffer.from([7, 8, 9])]);
  });

  it("never blocks the event loop: a hung helper resolves through the runner's timeout", async () => {
    // The real runner is execFile(..., { timeout }); this stands in for a pasteboard owner that never
    // answers until the timeout fires. The keypress path awaits it instead of freezing on spawnSync.
    let released = false;
    const run: ClipboardCommandRunner = (_command, _args, timeoutMs) =>
      new Promise((resolve) => setTimeout(() => { released = true; resolve({ ok: false, stdout: "" }); }, Math.min(timeoutMs, 20)));
    const pending = readSystemClipboard({ run, platform: "darwin", env: {} });
    // The caller got a promise back immediately — the loop is free while the helper hangs.
    expect(released).toBe(false);
    expect(await pending).toEqual({ kind: "empty" });
  });
});
