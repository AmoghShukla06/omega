import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { detectTerminalImageProtocol, renderTerminalImage } from "./terminal-images.js";

const dir = mkdtempSync(path.join(tmpdir(), "omega-terminal-images-"));
const png = path.join(dir, "pixel.png");
// A valid 1x1 transparent PNG; the renderer only needs to preserve bytes for the terminal.
writeFileSync(
  png,
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  ),
);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("terminal image output", () => {
  it("detects supported terminals while keeping tmux and SSH text-only by default", () => {
    expect(detectTerminalImageProtocol({ TERM_PROGRAM: "WezTerm" })).toBe("kitty");
    expect(detectTerminalImageProtocol({ TERM_PROGRAM: "iTerm.app" })).toBe("iterm2");
    expect(
      detectTerminalImageProtocol({ TERM_PROGRAM: "WezTerm", TMUX: "/tmp/tmux" }),
    ).toBeUndefined();
    expect(
      detectTerminalImageProtocol({ TERM_PROGRAM: "WezTerm", SSH_CONNECTION: "remote" }),
    ).toBeUndefined();
    expect(
      detectTerminalImageProtocol({
        TERM_PROGRAM: "WezTerm",
        TMUX: "/tmp/tmux",
        OMEGA_TUI_IMAGES: "on",
      }),
    ).toBe("kitty");
    expect(
      detectTerminalImageProtocol({ TERM_PROGRAM: "WezTerm", OMEGA_TUI_IMAGES: "off" }),
    ).toBeUndefined();
  });

  it("emits Kitty and iTerm2 graphics escapes for supported local images", () => {
    const kitty = renderTerminalImage(png, { TERM_PROGRAM: "WezTerm" });
    expect(kitty).toMatch(/^\u001b_Ga=T,f=100,c=64,r=16,m=0;/u);
    expect(kitty).toMatch(/\u001b\\$/u);

    const iterm = renderTerminalImage(png, { TERM_PROGRAM: "iTerm.app" });
    expect(iterm).toMatch(/^\u001b\]1337;File=inline=1;/u);
    expect(iterm).toMatch(/\u0007$/u);
  });

  it("falls back for missing, remote, and detected-but-not-encoded Sixel images", () => {
    expect(
      renderTerminalImage("https://example.com/chart.png", { TERM_PROGRAM: "WezTerm" }),
    ).toBeUndefined();
    expect(renderTerminalImage(png, { TERM: "xterm-sixel" })).toBeUndefined();
    expect(
      renderTerminalImage(path.join(dir, "missing.png"), { TERM_PROGRAM: "WezTerm" }),
    ).toBeUndefined();
  });
});
