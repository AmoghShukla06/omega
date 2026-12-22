import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { ComputerDesktopError } from "./desktop-error.js";
import { createMachineDesktop } from "./machine-desktop.js";
import { SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";
import { TEST_PNG } from "./test-desktop.test-support.js";

/**
 * Desktop UX round 7: one round trip from input to frame, window chrome that matches the dark desktop, a build that shows
 * progress, and a typed refusal on every createMachineDesktop path. The look against a real desktop is checked in
 * desktop-ux-r7.docker.test.ts.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (relative: string) => readFileSync(path.join(root, relative), "utf8");
const buildScript = path.join(root, "docker", "computer-use", "build.sh");
const scratch = mkdtempSync(path.join(tmpdir(), "omega-cu-r7-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type ExecResult = Awaited<ReturnType<SandboxExec>>;
interface Call { readonly command: string; readonly args: readonly string[] }

function started(onCall: (call: Call) => ExecResult | undefined = () => undefined): { desktop: SandboxComputerDesktop; calls: Call[] } {
  const calls: Call[] = [];
  const exec: SandboxExec = async (command, args) => {
    const call = { command, args: [...args] };
    calls.push(call);
    const answered = onCall(call);
    if (answered !== undefined) return answered;
    if (command === "xdotool" && args[0] === "getdisplaygeometry") return { exitCode: 0, stdout: new TextEncoder().encode("1280 800\n"), stderr: "" };
    if (command === "cat") return { exitCode: 0, stdout: TEST_PNG, stderr: "" };
    return { exitCode: 0, stdout: new Uint8Array(), stderr: "" };
  };
  return { desktop: new SandboxComputerDesktop({ exec }), calls };
}

describe("desktop UX round 7 item 1: performAndCapture is one round trip", () => {
  it("runs the pointer move and the capture in one exec and returns the frame", async () => {
    const run = started(call => (call.command === "sh" ? { exitCode: 0, stdout: TEST_PNG, stderr: "" } : undefined));
    await run.desktop.start();
    run.calls.length = 0;
    const frame = await run.desktop.performAndCapture({ type: "move", x: 10, y: 20 });
    expect(Array.from(frame)).toEqual(Array.from(TEST_PNG));
    // + the one pointer read: the point is unknown at boot.
    expect(run.calls).toHaveLength(2);
    expect(run.calls[0]).toEqual({ command: "xdotool", args: ["getmouselocation", "--shell"] });
    expect(run.calls[1]!.command).toBe("sh");
    expect(run.calls[1]!.args).toContain("mousemove");
    expect(run.calls[1]!.args).toContain("10");
    expect(run.calls[1]!.args).toContain("20");
  });

  it("falls back to the action and then a screenshot for an action with no single command", async () => {
    const run = started();
    await run.desktop.start();
    run.calls.length = 0;
    const frame = await run.desktop.performAndCapture({ type: "wait", ms: 1 });
    expect(Array.from(frame)).toEqual(Array.from(TEST_PNG));
    expect(run.calls.map(call => call.command)).toEqual(["scrot", "cat"]);
  });

  it("keeps the meaning of perform: it still makes no capture", async () => {
    const run = started();
    await run.desktop.start();
    run.calls.length = 0;
    await run.desktop.perform({ type: "move", x: 1, y: 2 });
    // + the one pointer read: the point is unknown at boot.
    expect(run.calls.map(call => call.command)).toEqual(["xdotool", "xdotool"]);
    expect(run.calls[0]!.args).toEqual(["getmouselocation", "--shell"]);
  });

  it("a failed capture after the input does not block later input", async () => {
    let failCapture = true;
    const run = started(call => {
      if (call.command === "sh" && failCapture) { failCapture = false; return { exitCode: 125, stdout: new Uint8Array(), stderr: "scrot: failed" }; }
      return undefined;
    });
    await run.desktop.start();
    await expect(run.desktop.performAndCapture({ type: "move", x: 3, y: 4 })).rejects.toThrow(/capture|screenshot/u);
    await expect(run.desktop.perform({ type: "move", x: 5, y: 6 })).resolves.toBeUndefined();
  });

  it("a failed input blocks later input, as perform does", async () => {
    const run = started(call => (call.command === "sh" ? { exitCode: 1, stdout: new Uint8Array(), stderr: "xdotool: failed" } : undefined));
    await run.desktop.start();
    await expect(run.desktop.performAndCapture({ type: "click", x: 3, y: 4, button: "left", clicks: 1 })).rejects.toThrow(/xdotool/u);
    await expect(run.desktop.perform({ type: "move", x: 5, y: 6 })).rejects.toThrow(/blocked/u);
  });

  it("refuses a frame that is not a PNG", async () => {
    const run = started(call => (call.command === "sh" ? { exitCode: 0, stdout: new Uint8Array([1, 2, 3]), stderr: "" } : undefined));
    await run.desktop.start();
    await expect(run.desktop.performAndCapture({ type: "move", x: 1, y: 1 })).rejects.toThrow(/PNG/u);
  });
});

describe("desktop UX round 7 item 2: window chrome", () => {
  const jwm = read("docker/computer-use/jwmrc.xml");
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16)) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };

  it("the title bar is dark in both states", () => {
    const style = /<WindowStyle[\s\S]*?<\/WindowStyle>/u.exec(jwm)?.[0] ?? "";
    const colours = [...style.matchAll(/<Background>(#[0-9A-Fa-f]{6})<\/Background>/gu)].map(match => match[1]!);
    expect(colours).toHaveLength(2);
    for (const colour of colours) expect(luminance(colour)).toBeLessThan(90);
  });

  it("the terminal opens centred and carries its own icon", () => {
    const group = /<Group>\s*<Class>XTerm<\/Class>[\s\S]*?<\/Group>/u.exec(jwm)?.[0] ?? "";
    expect(group).toMatch(/<Option>centered<\/Option>/u);
    expect(group).toMatch(/<Option>icon:\/usr\/local\/share\/omega\/[a-z-]+\.png<\/Option>/u);
  });

  it("the editor, calculator and clock keep opening tiled from the top left, where the scripted editor walk clicks Save", () => {
    const group = /<Group>(?:\s*<Class>X(?:edit|Calc|Clock)<\/Class>){3}\s*<Option>tiled<\/Option>\s*<\/Group>/u.exec(jwm)?.[0];
    expect(group).toBeDefined();
  });

  it("the wallpaper draws the xterm icon and keeps its hint out of the middle of the screen", () => {
    const wallpaper = read("docker/computer-use/wallpaper.py");
    expect(wallpaper).toMatch(/xterm-icon\.png/u);
    expect(wallpaper).toMatch(/HINT_BOTTOM_MARGIN/u);
    expect(read("docker/computer-use/Dockerfile")).toMatch(/COPY --from=wallpaper \/tmp\/xterm-icon\.png \/usr\/local\/share\/omega\/xterm-icon\.png/u);
  });
});

function fakeDocker(script: string): string {
  const bin = mkdtempSync(path.join(scratch, "bin-"));
  writeFileSync(path.join(bin, "docker"), ["#!/bin/sh", script, ""].join("\n"));
  chmodSync(path.join(bin, "docker"), 0o755);
  return bin;
}
const build = (bin: string) => spawnSync("sh", [buildScript], { cwd: scratch, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` } });

describe("desktop UX round 7 item 3: a slow build shows it is working", () => {
  const slowBuild = ['case "$1" in', '  build) sleep 3; echo sha256:0123456789abcdef ;;', "  image) echo 652MB ;;", "esac"].join("\n");
  const runWith = (bin: string, seconds: string) => spawnSync("sh", [buildScript], { cwd: scratch, encoding: "utf8", env: { ...process.env, OMEGA_BUILD_HEARTBEAT_SECONDS: seconds, PATH: `${bin}:${process.env.PATH ?? ""}` } });

  it("prints a one-line heartbeat while docker builds, and keeps the two result lines last", () => {
    const result = runWith(fakeDocker(slowBuild), "1");
    expect(result.status).toBe(0);
    const lines = result.stderr.trim().split("\n");
    expect(lines[0]).toBe("Building omega-computer-use:local (about a minute on first build)");
    expect(lines.length).toBeGreaterThanOrEqual(3);
    for (const line of lines.slice(1)) expect(line).toMatch(/^Still building omega-computer-use:local \(\d+ s\)$/u);
    expect(result.stdout).toBe("Built omega-computer-use:local (652 MB)\nNext: run the example, npx tsx examples/docs/integrations/tools/computer-use/machine-desktop.ts\n");
  });

  it("prints no heartbeat when the build is quicker than the interval", () => {
    const result = runWith(fakeDocker(['case "$1" in', "  build) echo sha256:0123 ;;", "  image) echo 1MB ;;", "esac"].join("\n")), "10");
    expect(result.stderr).toBe("Building omega-computer-use:local (about a minute on first build)\n");
  });

  it("a failed build exits with docker's status and docker's own error", () => {
    const result = runWith(fakeDocker(['case "$1" in', '  build) echo "E: package missing" >&2; exit 3 ;;', "esac"].join("\n")), "10");
    expect(result.status).toBe(3);
    expect(result.stderr).toContain("E: package missing");
    expect(result.stdout).toBe("");
  });
});

describe("desktop UX round 7 item 4: every refusal is typed", () => {
  it("the root user is refused with a ComputerDesktopError and its reason", async () => {
    for (const user of ["root", "0", "0:0", ""]) {
      const error = await createMachineDesktop({ user }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ComputerDesktopError);
      expect((error as ComputerDesktopError).reason).toBe("root_user_refused");
    }
  });
});

describe("desktop UX round 7 item 5: small words", () => {
  it("the machine-desktop example prints that the desktop closed", () => {
    expect(read("examples/docs/integrations/tools/computer-use/machine-desktop.ts")).toMatch(/Desktop closed: stopped the desktop, removed the workspace and the machine/u);
  });

  it("the transfer docs say where the desktop workspace is", () => {
    expect(read("docs/public-docs/integrations/tools/computer-use-options.md")).toMatch(/The desktop workspace is the folder/u);
  });
});
