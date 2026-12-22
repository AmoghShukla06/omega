import { describe, expect, it, vi } from "vitest";
import { CLIPBOARD_READ_TIMEOUT_MS, clipboardTextCommands, readSystemClipboard, type ClipboardCommandRunner } from "./clipboard.js";

/** A runner that answers per command; anything unlisted fails like a missing binary. */
function runner(answers: Readonly<Record<string, { ok: boolean; stdout?: string }>>): ClipboardCommandRunner & ReturnType<typeof vi.fn> {
  return vi.fn(async (command: string) => {
    const answer = answers[command];
    return answer === undefined ? { ok: false, stdout: "" } : { ok: answer.ok, stdout: answer.stdout ?? "" };
  }) as never;
}

describe("readSystemClipboard (I6)", () => {
  it("prefers a clipboard IMAGE (pngpaste succeeds) and returns the temp path", async () => {
    const run = runner({ pngpaste: { ok: true }, pbpaste: { ok: true, stdout: "ignored" } });
    const out = await readSystemClipboard({ run, platform: "darwin", env: {}, imageTargetPath: "/tmp/shot.png" });
    expect(out).toEqual({ kind: "image", path: "/tmp/shot.png" });
    expect(run).toHaveBeenCalledWith("pngpaste", ["/tmp/shot.png"], CLIPBOARD_READ_TIMEOUT_MS);
  });

  it("falls back to text when pngpaste is missing/fails", async () => {
    const run = runner({ pbpaste: { ok: true, stdout: "copied text" } });
    expect(await readSystemClipboard({ run, platform: "darwin", env: {} })).toEqual({ kind: "text", text: "copied text" });
  });

  it("reports an empty clipboard honestly", async () => {
    const run = runner({ pbpaste: { ok: true, stdout: "" } });
    expect(await readSystemClipboard({ run, platform: "darwin", env: {} })).toEqual({ kind: "empty" });
    expect(await readSystemClipboard({ run: runner({}), platform: "darwin", env: {} })).toEqual({ kind: "empty" });
  });

  it("does not read the remote host clipboard over SSH", async () => {
    const run = runner({ pbpaste: { ok: true, stdout: "remote clipboard" } });
    expect(await readSystemClipboard({ run, platform: "darwin", env: { SSH_CONNECTION: "client 22 server 22" } }))
      .toEqual({ kind: "empty", reason: "ssh_remote_clipboard" });
    expect(run).not.toHaveBeenCalled();
  });

  it("reads the Linux clipboard through wl-paste, then xclip, then xsel (it used to be a silent no-op)", async () => {
    const wayland = runner({ "wl-paste": { ok: true, stdout: "from wayland" } });
    expect(await readSystemClipboard({ run: wayland, platform: "linux", env: { WAYLAND_DISPLAY: "wayland-0" } }))
      .toEqual({ kind: "text", text: "from wayland" });
    const x11 = runner({ xsel: { ok: true, stdout: "from xsel" } });
    expect(await readSystemClipboard({ run: x11, platform: "linux", env: {} })).toEqual({ kind: "text", text: "from xsel" });
    // No image probe off darwin, and no wl-paste without a Wayland display.
    expect(x11.mock.calls.map((call) => call[0])).toEqual(["xclip", "xsel"]);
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
