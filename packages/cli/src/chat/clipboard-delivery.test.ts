import { describe, expect, it } from "vitest";
import {
  clipboardDeliveryLanded,
  CLIPBOARD_WRITE_TIMEOUT_MS,
  deliverClipboardText,
  describeClipboardDelivery,
  isSshSession
} from "./clipboard-delivery.js";
import { handleCopyCommand } from "./copy-surface.js";

const okSpawn = (() => ({ status: 0, error: undefined })) as never;
const failSpawn = (() => ({ status: 1, error: new Error("no bridge") })) as never;

function capture(): { readonly io: { stdout: { write(v: string): boolean }; isTty: boolean }; readonly text: () => string } {
  const chunks: string[] = [];
  return {
    io: { stdout: { write(v: string): boolean { chunks.push(v); return true; } }, isTty: true },
    text: () => chunks.join("")
  };
}

describe("shared clipboard probe (OMEGA-QA-043)", () => {
  it("reports the OS bridge when one accepts the text", () => {
    expect(deliverClipboardText("hi", { spawn: okSpawn, platform: "darwin", env: {} })).toBe("clipboard");
  });

  it("falls back to OSC-52 when no bridge accepts it, and says so", () => {
    const escapes: string[] = [];
    const delivery = deliverClipboardText("hi", {
      spawn: failSpawn,
      platform: "linux",
      env: {},
      writeEscape: (s) => { escapes.push(s); }
    });
    expect(delivery).toBe("osc52");
    expect(escapes).toHaveLength(1);
    expect(describeClipboardDelivery("osc52")).toContain("OSC-52");
  });

  it("bounds bridge processes and does not inherit xclip/xsel output pipes", () => {
    const calls: Array<{ readonly cmd: string; readonly options: { readonly input?: string; readonly stdio?: readonly string[]; readonly timeout?: number } }> = [];
    const spawn = ((cmd: string, _args: readonly string[], options: { readonly input?: string; readonly stdio?: readonly string[]; readonly timeout?: number }) => {
      calls.push({ cmd, options });
      return cmd === "xclip"
        ? { status: 0, error: undefined }
        : { status: 1, error: new Error("no bridge") };
    }) as never;

    expect(deliverClipboardText("hi", { spawn, platform: "linux", env: {} })).toBe("clipboard");
    expect(calls.map(({ cmd }) => cmd)).toEqual(["wl-copy", "xclip"]);
    for (const { options } of calls) {
      expect(options).toMatchObject({
        input: "hi",
        stdio: ["pipe", "ignore", "ignore"],
        timeout: CLIPBOARD_WRITE_TIMEOUT_MS,
      });
    }
  });

  it("reports none — and never success — when neither route is available", () => {
    const delivery = deliverClipboardText("hi", { spawn: failSpawn, platform: "linux", env: {} });
    expect(delivery).toBe("none");
    expect(clipboardDeliveryLanded(delivery)).toBe(false);
  });

  it("uses OSC-52 instead of the remote host clipboard over SSH", () => {
    const escapes: string[] = [];
    const spawn = (() => { throw new Error("remote bridge must not run"); }) as never;
    expect(isSshSession({ SSH_CONNECTION: "client 22 10.0.0.8 22" })).toBe(true);
    expect(deliverClipboardText("hi", {
      spawn,
      platform: "linux",
      env: { SSH_TTY: "/dev/pts/2" },
      writeEscape: (sequence) => { escapes.push(sequence); }
    })).toBe("osc52");
    expect(escapes).toHaveLength(1);
  });

  it("/copy-context claims success exactly when the shared probe says the text landed", async () => {
    // Before the fix this path emitted OSC-52 and then printed "Clipboard bridge unavailable",
    // disagreeing with `/copy` about the same clipboard in the same terminal.
    const out = capture();
    await handleCopyCommand({ io: out.io, json: false, text: "context blob", target: "context" });
    const text = out.text();
    // A real terminal here has at least the OSC-52 route, so the receipt must not deny the copy.
    expect(text).toContain("Copied");
    expect(text).not.toContain("no clipboard bridge (pbcopy/xclip/…) and no OSC-52 route");
  });

  it("still falls back honestly when there is genuinely nothing to copy", async () => {
    const out = capture();
    await handleCopyCommand({ io: out.io, json: false, text: "", target: "context" });
    expect(out.text()).toContain("Nothing to copy yet");
  });
});

import { terminalClipboardCopyText } from "./clipboard-delivery.js";

describe("terminalClipboardCopyText — the TUI's copy route (its stdout is a transcript capture)", () => {
  it("succeeds when a route landed and throws when none did, so no receipt can claim a copy that never happened", () => {
    const escapes: string[] = [];
    expect(() => terminalClipboardCopyText({ spawn: okSpawn, platform: "darwin", env: {} })("x")).not.toThrow();
    expect(() => terminalClipboardCopyText({ spawn: failSpawn, platform: "linux", env: {}, writeEscape: (s) => { escapes.push(s); } })("x")).not.toThrow();
    expect(escapes).toHaveLength(1);
    expect(() => terminalClipboardCopyText({ spawn: failSpawn, platform: "linux", env: {} })("x")).toThrow(/no clipboard route/);
  });

  it("/copy-context with an injected copyText reports the copy that copyText made", async () => {
    const out = capture();
    const copied: string[] = [];
    await handleCopyCommand({
      io: { ...out.io, copyText: (text: string) => { copied.push(text); } },
      json: false,
      text: "context blob",
      target: "context"
    });
    expect(copied).toEqual(["context blob"]);
    expect(out.text()).toContain("Copied");
  });

  it("/copy-context whose copyText finds no route says so and hands over the text", async () => {
    const out = capture();
    await handleCopyCommand({
      io: { ...out.io, copyText: terminalClipboardCopyText({ spawn: failSpawn, platform: "linux", env: {} }) },
      json: false,
      text: "context blob",
      target: "context"
    });
    // The escape may still be written to this (captured) stdout, but it proves nothing: only the
    // copyText route decides the receipt, and it found none.
    expect(out.text()).not.toContain("Copied");
  });
});
