/**
 * sandbox journey, step 1: the trust card says what each key does on the card itself, keeps "run reduced" as the
 * highlighted row (trust is a deliberate choice), and the footer row under it shows the card's keys instead of the
 * model name.
 */
import { rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import {
  TrustPrompt,
  trustCardFooterKeys,
  trustKeysLine,
  type TrustPromptChoice,
} from "./components/TrustPrompt.js";
import { buildTrustCeremony } from "../directory-trust.js";
import { defaultTuiTheme } from "./theme.js";
import type { TuiStatus } from "./types.js";

const tracked = createTrackedInkRenderer();
const scratch: string[] = [];
afterEach(() => {
  tracked.cleanup();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const flat = (frame: string | undefined): string =>
  (frame ?? "")
    .replace(/[│╭╮╰╯─]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const UP = "\u001b[A";
const STATUS: TuiStatus = {
  model: "echo",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};
const CEREMONY = buildTrustCeremony({ workspaceRoot: "/work/standalone", homeDir: "/home/dev" });

// The highlighted row (❯) says what Enter takes; the hint row names the keys.
const KEYS_LINE = "Enter confirm · ↑↓ move · p preview · space remember · esc decide later";

describe("the trust card names what each key does", () => {
  it("on the default row Enter takes the highlighted run reduced, and the hint names the keys", async () => {
    const { lastFrame, unmount } = render(
      <TrustPrompt
        theme={defaultTuiTheme}
        ceremony={CEREMONY}
        columns={100}
        opensOn="reduced"
        onDecide={() => undefined}
      />,
    );
    await sleep(50);
    expect(flat(lastFrame())).toContain("❯ run reduced");
    expect(flat(lastFrame())).toContain(KEYS_LINE);
    unmount();
  });

  it("the highlight follows the arrow", async () => {
    const { lastFrame, stdin, unmount } = render(
      <TrustPrompt
        theme={defaultTuiTheme}
        ceremony={CEREMONY}
        columns={100}
        opensOn="reduced"
        onDecide={() => undefined}
      />,
    );
    await sleep(50);
    stdin.write(UP);
    await vi.waitFor(() =>
      expect(flat(lastFrame())).toContain("❯ trust this directory"),
    );
    unmount();
  });

  it("a compact card keeps the key text within its width", async () => {
    const { lastFrame, unmount } = render(
      <TrustPrompt
        theme={defaultTuiTheme}
        ceremony={CEREMONY}
        columns={56}
        opensOn="reduced"
        onDecide={() => undefined}
      />,
    );
    await sleep(50);
    expect(flat(lastFrame())).toContain("❯ run reduced");
    expect(flat(lastFrame())).toContain("p preview");
    for (const line of (lastFrame() ?? "").split("\n")) expect(line.length).toBeLessThanOrEqual(56);
    unmount();
  });

  it("the highlight stays on run reduced and a plain Enter runs reduced", async () => {
    const choices: TrustPromptChoice[] = [];
    const { stdin, unmount } = render(
      <TrustPrompt
        theme={defaultTuiTheme}
        ceremony={CEREMONY}
        columns={100}
        opensOn="reduced"
        onDecide={(c) => choices.push(c)}
      />,
    );
    await sleep(50);
    stdin.write("\r");
    await vi.waitFor(() =>
      expect(choices).toEqual([{ kind: "decide", decision: "reduced", remember: false }]),
    );
    unmount();
  });

  it("the footer pieces name the keys, not a model", () => {
    expect(trustKeysLine("reduced")).toBe(
      "Enter: run reduced · ↑ then Enter: trust this directory",
    );
    expect(trustCardFooterKeys({})).toBe(
      "trust card · Enter confirm the highlighted row · ↑/↓ or tab move · space remember · esc decide later",
    );
    expect(trustCardFooterKeys({ current: "trusted" })).toContain("esc no change");
  });
});

describe("the footer row under the launch card", () => {
  it("shows the card's keys instead of the model name, and the model returns after the answer", async () => {
    const ws = mkdtempSync(path.join(tmpdir(), "omega-sbqc-s1-"));
    scratch.push(ws);
    const env = { OMEGA_HOME: path.join(ws, "omega-home") } as NodeJS.ProcessEnv;
    const controller = {
      ...createMockTuiController({ schedule: () => {} }),
      applyDirectoryTrust: () => [] as readonly string[],
    };
    const { lastFrame, stdin } = tracked.render(
      <ChatApp
        controller={controller}
        initialStatus={STATUS}
        columns={120}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })}
        workspaceRoot={ws}
        env={env}
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/trust check/i));
    const frame = lastFrame() ?? "";
    const footer =
      frame
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .at(-1) ?? "";
    expect(footer).toContain("trust card · Enter confirm the highlighted row");
    expect(footer).not.toMatch(/\becho\b/u);
    await sleep(50);
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/trust check/i));
    expect(lastFrame() ?? "").toMatch(/\becho\b/u);
  });
});
