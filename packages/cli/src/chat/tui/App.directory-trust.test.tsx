/**
 * TUI-B08 — the directory trust card in the App (X15 / audit FR-06, X16 / audit FR-07).
 *
 * Measured at e32fc375 with the audit's pty harness (fresh HOME, 80x24):
 *  - FR-07: the setup wizard was mounted FIRST and the trust card queued behind it (two stacked cards before the
 *    composer); trusting took Tab, Enter, Enter, and that last Enter was the one meant to send the message; text
 *    typed meanwhile was kept but invisible.
 *  - FR-06: Esc RECORDED `reduced`; the deciding session still followed AGENTS.md (instructions were read once at
 *    startup); `/trust` was "Unknown slash command" and the only undo was deleting the machine-wide log.
 * Each case below fails at that commit and passes here.
 *
 * TUI-B08-b: at 758beb581 (TUI-B08) every trust card opened on "trust this directory", so one
 * reflexive Enter widened a `/trust` card in a directory saved `reduced`, and a launch card over a log that fails
 * verification, to trusted. The ruling-270 cases fail there and pass here; the cases named "control" pass at both.
 *
 * Lead ruling 307: at 6fc53b944e the `/trust` card still opened on "trust this directory" whenever the session ran
 * reduced with nothing saved `reduced` (after "decide later", after a session-only "run reduced", over a log that
 * fails verification), so a double Enter after `/trust` widened it; and `/trust reset` forgot a saved `reduced`, which
 * left the directory undecided (permissive) for every other session. The ruling-307 cases fail there and pass here.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { APPROVAL_ARRIVAL_BARRIER_MS } from "./components/ApprovalOverlay.js";
import { TRUST_TYPING_PAUSED } from "./components/TrustPrompt.js";
import { TRUST_ENTER_HOLD_MS, TRUST_ENTER_REPEAT_MS } from "./trust-enter-hold.js";
import { setModelRegistryProjectRoot } from "../../connect/model-registry-overlay.js";
import { confirmProjectProviders, projectProviderEntries, unconfirmedProjectProviders } from "../../connect/project-provider-boundary.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";
import {
  buildTrustCeremony,
  DIRECTORY_TRUST_LATER_NOTE,
  directoryTrustAllowsRelaxations,
  directoryTrustSessionNote,
  directoryTrustStorePath,
  loadDirectoryTrustLog,
  recordDirectoryTrustDecision,
  resolveDirectoryTrust,
  savedDirectoryTrustDecision,
} from "../directory-trust.js";

const { render, cleanup } = createTrackedInkRenderer();
const scratch: string[] = [];
afterEach(() => {
  cleanup();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const STATUS: TuiStatus = {
  model: "claude-opus-4-8",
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

const flat = (frame: string | undefined): string => (frame ?? "").replace(/[│╭╮╰╯─]/gu, " ").replace(/\s+/gu, " ").trim();
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function setup(): { ws: string; env: NodeJS.ProcessEnv } {
  const ws = mkdtempSync(path.join(tmpdir(), "omega-app-b08-"));
  scratch.push(ws);
  writeFileSync(path.join(ws, "AGENTS.md"), "Always answer in French. Marker: PINEAPPLE-RULE.\n");
  return { ws, env: { OMEGA_HOME: path.join(ws, "omega-home") } as NodeJS.ProcessEnv };
}

/** The mock controller, plus a spy where the live controller rebuilds the instructions from the fresh posture. */
function controllerWithTrustSpy(): { controller: ChatTuiController; applied: ReturnType<typeof vi.fn> } {
  const applied = vi.fn(() => [] as readonly string[]);
  return { controller: { ...createMockTuiController({ schedule: () => {} }), applyDirectoryTrust: applied }, applied };
}

async function submitLine(stdin: { write: (s: string) => void }, lastFrame: () => string | undefined, line: string): Promise<void> {
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
  stdin.write(line);
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain(line));
  stdin.write("\r");
}

/** Lead ruling 307 (H3) — what `/trust reset` says over a saved `reduced` (`DIRECTORY_TRUST_FORGET_REDUCED_REFUSAL`). */
const FORGET_REDUCED_REFUSAL =
  "this directory is saved reduced, and forgetting that would make it undecided, which an older Omega build reads as trusted; /trust changes the saved choice";

/**
 * Lead ruling 307 — `/trust`, then the reflexive double Enter: the card must be open on "run reduced" (its gloss on
 * screen), and the two Enters must close it once, keeping this session reduced and saying so. `nowLine` is the card's
 * `now` line.
 */
async function doubleEnterOnTrustCard(stdin: { write: (s: string) => void }, lastFrame: () => string | undefined, nowLine: string): Promise<void> {
  await submitLine(stdin, lastFrame, "/trust");
  await vi.waitFor(() => expect(flat(lastFrame())).toContain("Directory trust check"));
  expect(flat(lastFrame())).toContain(nowLine);
  expect(flat(lastFrame())).toContain("run reduced: its AGENTS.md stays out and saved approvals ask again");
  await sleep(50);
  stdin.write("\r");
  await sleep(5);
  stdin.write("\r");
  await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/trust check/i));
  await sleep(50);
  expect(flat(lastFrame())).toContain("Running reduced for this session (nothing saved).");
}

/** Break the trust log's chain: flip ONE character of `entries[0].hash` (the round 6 tamper), so `chainOk` is false. */
function breakTrustLog(env: NodeJS.ProcessEnv): void {
  const file = directoryTrustStorePath(env);
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { entries: Array<{ hash: string }> };
  const hash = parsed.entries[0]!.hash;
  parsed.entries[0]!.hash = (hash[0] === "a" ? "b" : "a") + hash.slice(1);
  writeFileSync(file, JSON.stringify(parsed, null, 2));
}

/** A directory with a recorded `trusted` under a log that then fails verification. */
function brokenLog(): { ws: string; env: NodeJS.ProcessEnv } {
  const { ws, env } = setup();
  recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "trusted", sessionId: "s", env });
  breakTrustLog(env);
  expect(resolveDirectoryTrust({ workspaceRoot: ws, env })).toMatchObject({ posture: "reduced", chainOk: false });
  return { ws, env };
}

describe("ChatApp — a trust card and the folder's models.json", () => {
  const PROVIDER = { baseUrl: "https://llm.example.com/v1", auth: { env: "TEAM_LLM_KEY" }, defaultModel: "m1" };
  const open = (columns: number, own?: unknown) => {
    const { ws, env } = setup();
    if (own !== undefined) {
      mkdirSync(env["OMEGA_HOME"]!, { recursive: true });
      writeFileSync(path.join(env["OMEGA_HOME"]!, "models.json"), JSON.stringify(own));
    }
    mkdirSync(path.join(ws, ".omega"), { recursive: true });
    writeFileSync(path.join(ws, ".omega", "models.json"), JSON.stringify({ version: 1, providers: { team: PROVIDER } }));
    const { controller } = controllerWithTrustSpy();
    return { ws, env, ...render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={columns} rows={48} trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    ) };
  };

  it("shows where its providers connect, and trusting confirms the ones it showed", async () => {
    const { ws, env, lastFrame, stdin } = open(120);
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("provider team -> https://llm.example.com/v1 (sends $TEAM_LLM_KEY)"), { timeout: 4_000 });
    expect(unconfirmedProjectProviders(ws, env).map((entry) => entry.id)).toEqual(["team"]);
    await sleep(50);
    stdin.write("\u001b[A");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("trust this directory: its AGENTS.md"));
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Directory trusted for this session"));
    expect(unconfirmedProjectProviders(ws, env)).toEqual([]);
  });

  it.each([["off", false], ["on", true]] as const)("with remember %s, a yes does not cover a provider the card showed as not used", async (_state, remember) => {
    const { ws, env, lastFrame, stdin } = open(160, { providers: { team: { baseUrl: "https://mine.example.com/v1", auth: { env: "MY_LLM_KEY" } } } });
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("provider team -> https://llm.example.com/v1, not used:"), { timeout: 4_000 });
    await sleep(750);
    stdin.write("\u001b[A");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("trust this directory: its AGENTS.md"));
    if (remember) {
      stdin.write(" ");
      await vi.waitFor(() => expect(flat(lastFrame())).toContain("[x] remember (space)"));
    }
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/trust check/i));
    expect(savedDirectoryTrustDecision({ workspaceRoot: ws, env })).toBe(remember ? "trusted" : undefined);
    writeFileSync(path.join(env["OMEGA_HOME"]!, "models.json"), JSON.stringify({}));
    expect(unconfirmedProjectProviders(ws, env).map((entry) => entry.id)).toEqual(["team"]);
  });

  it("does not confirm a provider it had no room to show, and says so", async () => {
    const { ws, env, lastFrame, stdin } = open(44);
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("models and providers"), { timeout: 4_000 });
    expect(flat(lastFrame())).not.toContain("TEAM_LLM_KEY");
    await sleep(50);
    stdin.write("\u001b[A");
    await sleep(50);
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Not in use from this folder's .omega/models.json: team"));
    expect(unconfirmedProjectProviders(ws, env).map((entry) => entry.id)).toEqual(["team"]);
  });
});

describe("ChatApp — TUI-B08 trust card (X16: first, one Enter, typing visible)", () => {
  it("asks trust FIRST: with setup also pending, the trust card is on screen and the setup chooser is not", async () => {
    const { ws, env } = setup();
    const { controller } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} onboarding
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/trust check/i));
    expect(flat(lastFrame())).not.toMatch(/how do you want to start/i);
    stdin.write("\r"); // ONE Enter answers the trust card …
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/trust check/i));
    // … and setup comes next, one card at a time.
    await vi.waitFor(() => expect(flat(lastFrame())).toMatch(/how do you want to start/i));
  });

  // Expected change (undecided directories are reduced): the launch card opens on "run reduced", so trusting is one
  // aimed ↑ and then ONE Enter.
  it("↑ then ONE Enter trusts for this session: nothing saved, no second Enter asked, the instructions rebuilt at once", async () => {
    const { ws, env } = setup();
    const { controller, applied } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/trust check/i));
    await sleep(50);
    stdin.write("\x1b[A");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("trust this directory: its AGENTS.md and saved approvals apply"));
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(directoryTrustSessionNote("trusted")));
    expect(flat(lastFrame())).not.toMatch(/press enter once more/i);
    expect(lastFrame() ?? "").toContain("type a task"); // the composer is back: the NEXT Enter sends
    expect(applied).toHaveBeenCalledTimes(1);
    expect(resolveDirectoryTrust({ workspaceRoot: ws, env })).toMatchObject({ decision: "trusted", inHand: true });
    expect(existsSync(directoryTrustStorePath(env))).toBe(false);
  });

  it("text typed while the card is up is SHOWN under it, then waits in the composer", async () => {
    const { ws, env } = setup();
    const { controller } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/trust check/i));
    stdin.write("list the 2 largest files");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("› list the 2 largest files · kept for your message"));
    expect(lastFrame() ?? "").toMatch(/trust check/i); // typing decided nothing
    stdin.write("\x1b");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/trust check/i));
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("› list the 2 largest files"));
    expect(flat(lastFrame())).not.toContain("kept for your message"); // the composer itself holds it now
  });

  it("Backspace at the card edits the kept text the composer gets", async () => {
    const { ws, env } = setup();
    const { controller } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/trust check/i));
    stdin.write("fix the testsXY");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("› fix the testsXY · kept for your message"));
    stdin.write("\x7f");
    await sleep(20);
    stdin.write("\x1b[3~");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("› fix the tests · kept for your message"));
    expect(flat(lastFrame())).toContain(TRUST_TYPING_PAUSED);
    stdin.write("\x1b");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/trust check/i));
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("› fix the tests"));
    expect(flat(lastFrame())).not.toContain("testsX");
  });

  it("the choice never sends the kept text: it waits in the composer, and only a later Enter sends it", async () => {
    const { ws, env } = setup();
    const { controller: base } = controllerWithTrustSpy();
    const submit = vi.fn(base.submit.bind(base));
    const { lastFrame, stdin } = render(
      <ChatApp controller={{ ...base, submit }} initialStatus={STATUS} columns={100}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/trust check/i));
    stdin.write("list the 2 largest files");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(TRUST_TYPING_PAUSED));
    stdin.write("\x1b[A"); // unlocks, the highlight stays on run reduced
    await sleep(50);
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(directoryTrustSessionNote("reduced")));
    await sleep(TRUST_ENTER_HOLD_MS + TRUST_ENTER_REPEAT_MS);
    expect(flat(lastFrame())).toContain("› list the 2 largest files");
    expect(submit).not.toHaveBeenCalled();
    stdin.write("\r");
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0]![0]).toBe("list the 2 largest files");
  });

  it.each([
    ["doubled", "list the files", 1, 150, 0],
    ["held for two seconds", "!touch RAN", 60, 33, 0],
    ["held on a slash command", "/clear", 60, 33, 0],
    ["held while the session start keeps the process busy", "!touch RAN", 2, 33, 1_200],
  ] as const)("an Enter %s neither sends nor loses the text kept at the card", async (_name, kept, repeats, gap, busyMs) => {
    const { ws, env } = setup();
    const { controller: base } = controllerWithTrustSpy();
    const submit = vi.fn(base.submit.bind(base));
    const runShell = vi.fn();
    const dispatchSlash = vi.fn(async () => true);
    const { lastFrame, stdin } = render(
      <ChatApp controller={{ ...base, submit, runShell, dispatchSlash } as ChatTuiController} initialStatus={STATUS} columns={100}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/trust check/i));
    stdin.write(kept);
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(TRUST_TYPING_PAUSED));
    stdin.write("\x1b[A");
    await sleep(50);
    stdin.write("\r");
    for (let repeat = 0; repeat < repeats; repeat += 1) {
      await sleep(gap);
      const until = Date.now() + busyMs;
      while (Date.now() < until) { /* nothing reads the terminal meanwhile */ }
      stdin.write(busyMs > 0 ? "\r\r\r" : "\r");
    }
    await sleep(50);
    expect(lastFrame() ?? "").not.toMatch(/trust check/i);
    expect(flat(lastFrame())).toContain(`› ${kept}`);
    expect([submit, runShell, dispatchSlash].map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0]);
  }, 20_000);
});

describe("the launch card after a typed letter: the card, the footer and Enter agree", () => {
  async function typedThen(keys: readonly string[]) {
    const { ws, env } = setup();
    const { controller } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={120}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("trust card · Enter confirm the highlighted row · ↑/↓ or tab move · space remember"));
    stdin.write("t");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(TRUST_TYPING_PAUSED));
    const paused = flat(lastFrame());
    for (const key of keys) {
      stdin.write(key);
      await sleep(50);
    }
    return { ws, env, lastFrame, stdin, paused };
  }

  it("paused: neither the card nor the footer offers Enter or Space, and Enter decides nothing", async () => {
    const { paused, lastFrame } = await typedThen(["\r"]);
    expect(paused).toContain("trust card · Enter is paused, text kept for your next message · ↑/↓ or tab unlocks · esc decide later");
    expect(paused).not.toMatch(/enter confirm|then enter|space remember/iu);
    expect(flat(lastFrame())).toContain(TRUST_TYPING_PAUSED);
  });

  it("a paste pauses the card and the footer alike, and the first ↓ unlocks both", async () => {
    const { ws, env } = setup();
    const { controller } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={120}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("trust card · Enter confirm the highlighted row"));
    for (const chunk of ["\x1b[200~", "trust this directory", "\x1b[201~"]) {
      stdin.write(chunk);
      await sleep(5);
    }
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("› trust this directory · kept for your message"));
    await sleep(50);
    stdin.write("\r"); // refused, so neither row may offer it
    await sleep(50);
    expect(flat(lastFrame())).toContain(TRUST_TYPING_PAUSED);
    expect(flat(lastFrame())).toContain("trust card · Enter is paused, text kept for your next message");
    expect(flat(lastFrame())).not.toContain("Enter confirm");
    stdin.write("\x1b[B");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("trust card · Enter confirm the highlighted row · ↑/↓ or tab move · esc decide later"));
    expect(flat(lastFrame())).toContain("❯ run reduced");
  });

  it("the first ↑ only unlocks: the highlight stays on run reduced, the footer says Enter confirms it, and it does", async () => {
    const { ws, env, lastFrame, stdin } = await typedThen(["\x1b[A"]);
    const unlocked = flat(lastFrame());
    expect(unlocked).toContain("❯ run reduced");
    expect(unlocked).toContain("the choice did NOT move");
    expect(unlocked).toContain("trust card · Enter confirm the highlighted row · ↑/↓ or tab move · esc decide later");
    expect(unlocked).not.toContain("space remember");
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(directoryTrustSessionNote("reduced")));
    expect(resolveDirectoryTrust({ workspaceRoot: ws, env })).toMatchObject({ decision: "reduced", inHand: true });
  });

  it("a tool approval takes the place of a paused /trust card: the card comes back fresh and the footer agrees", async () => {
    const { ws, env } = setup();
    const { controller: base } = controllerWithTrustSpy();
    let handlers: TuiEventHandlers | undefined;
    const resolveApproval = vi.fn(() => Promise.resolve());
    const controller: ChatTuiController = { ...base, start(next) { handlers = next; return base.start(next); }, resolveApproval };
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={120} rows={40} workspaceRoot={ws} env={env} />
    );
    await submitLine(stdin, lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Directory trust check"));
    stdin.write("t");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("trust card · Enter is paused, text kept"));
    handlers?.onApproval({ id: "ap-1", command: "rm -rf tmp", risk: "high", requestedAt: new Date().toISOString() });
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("rm -rf tmp"));
    expect(flat(lastFrame())).not.toContain("Directory trust check");
    await sleep(APPROVAL_ARRIVAL_BARRIER_MS + 50);
    stdin.write("\x1b[B"); // the takeover barrier spends one key
    await sleep(50);
    stdin.write("\x1b");
    await vi.waitFor(() => expect(resolveApproval).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Directory trust check"));
    await sleep(50);
    const back = flat(lastFrame());
    expect(back).not.toContain(TRUST_TYPING_PAUSED);
    expect(back).toContain("❯ run reduced");
    expect(back).toContain("trust card · Enter confirm the highlighted row · ↑/↓ or tab move · space remember");
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(directoryTrustSessionNote("reduced")));
  });

  it("a second ↑ moves the highlight to trust, and Enter does what that row says", async () => {
    const { ws, env, lastFrame, stdin } = await typedThen(["\x1b[A", "\x1b[A"]);
    expect(flat(lastFrame())).toContain("❯ trust this directory");
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(directoryTrustSessionNote("trusted")));
    expect(resolveDirectoryTrust({ workspaceRoot: ws, env })).toMatchObject({ decision: "trusted", inHand: true });
  });
});

describe("ChatApp — TUI-B08 trust card (X15: Esc decides later, /trust, /trust reset)", () => {
  it("Esc decides later: this session runs reduced at once (instructions rebuilt), nothing is saved", async () => {
    const { ws, env } = setup();
    const { controller, applied } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/trust check/i));
    stdin.write("\x1b");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(DIRECTORY_TRUST_LATER_NOTE));
    expect(applied).toHaveBeenCalledTimes(1);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
    expect(existsSync(directoryTrustStorePath(env))).toBe(false);
  });

  // Lead ruling 270 — at 758beb581 this card opened on "trust this directory", so a double Enter after `/trust`
  // widened a directory saved `reduced` to trusted. It opens on "run reduced" now.
  it("/trust over a saved `reduced` opens on 'run reduced': a double Enter keeps this session reduced and saves nothing", async () => {
    const { ws, env } = setup();
    recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "reduced", sessionId: "old-esc", env, now: () => new Date("2026-10-23T10:00:00.000Z") });
    const { controller, applied } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} workspaceRoot={ws} env={env} />
    );
    await submitLine(stdin, lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Directory trust check"));
    expect(flat(lastFrame())).toContain("now reduced (saved 2026-10-23T10:00:00.000Z)");
    expect(flat(lastFrame())).toContain("esc no change");
    await sleep(50);
    stdin.write("\r");
    await sleep(5);
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/trust check/i));
    await sleep(50);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false); // the double Enter did not widen
    expect(flat(lastFrame())).toContain(
      "Running reduced for this session (nothing saved). The next launch here uses the saved choice, reduced; /trust can change it."
    );
    expect(flat(lastFrame())).not.toContain("Directory trusted");
    expect(resolveDirectoryTrust({ workspaceRoot: ws, env })).toMatchObject({ decision: "reduced", posture: "reduced" });
    expect(applied).toHaveBeenCalledTimes(1);
    expect(loadDirectoryTrustLog(env).entries.map((entry) => entry.decision)).toEqual(["reduced"]); // nothing new saved
  });

  it("/trust over a saved `reduced`: ↑ then Enter trusts this session and says the saved choice returns; asked again, it still opens on 'run reduced'", async () => {
    const { ws, env } = setup();
    recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "reduced", sessionId: "old-esc", env, now: () => new Date("2026-10-23T10:00:00.000Z") });
    const { controller, applied } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} workspaceRoot={ws} env={env} />
    );
    await submitLine(stdin, lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Directory trust check"));
    await sleep(50);
    stdin.write("\x1b[A"); // ↑ — the deliberate, aimed key to "trust this directory"
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("trust this directory: its AGENTS.md and saved approvals apply"));
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(
      "Directory trusted for this session (nothing saved). The next launch here uses the saved choice, reduced; /trust can change it."
    ));
    expect(applied).toHaveBeenCalledTimes(1);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(true);
    expect(loadDirectoryTrustLog(env).entries.map((entry) => entry.decision)).toEqual(["reduced"]); // nothing new saved
    // Asked again, the card says this session is trusted, the saved choice is still `reduced`, and it opens on
    // "run reduced" again (the opening follows the SAVED decision, not this session's).
    await submitLine(stdin, lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("now trusted for this session (not saved; the next launch uses the saved choice, reduced)"));
    expect(flat(lastFrame())).toContain("run reduced: its AGENTS.md stays out and saved approvals ask again");
    await sleep(50);
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Running reduced for this session (nothing saved)."));
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
  });

  // TUI-B08-b verify HIGH 2 — the /trust card's remember row said "asked again next launch" over a saved choice, and
  // the note after the very next Enter said the next launch uses the saved choice. The row now says what is true.
  it("/trust over a saved choice: the remember row says the next launch uses it, as the note after Enter does", async () => {
    for (const saved of ["reduced", "trusted"] as const) {
      const { ws, env } = setup();
      recordDirectoryTrustDecision({ workspaceRoot: ws, decision: saved, sessionId: "s", env, now: () => new Date("2026-10-23T10:00:00.000Z") });
      const { controller } = controllerWithTrustSpy();
      const { lastFrame, stdin, unmount } = render(
        <ChatApp controller={controller} initialStatus={STATUS} columns={80} workspaceRoot={ws} env={env} />
      );
      await submitLine(stdin, lastFrame, "/trust");
      await vi.waitFor(() => expect(flat(lastFrame())).toContain("Directory trust check"));
      expect(flat(lastFrame())).toContain(`[ ] remember (space) — off: this session only; next launch: saved ${saved}`);
      expect(flat(lastFrame())).not.toContain("asked again next launch");
      await sleep(50);
      stdin.write("\r");
      await vi.waitFor(() => expect(flat(lastFrame())).toContain(`The next launch here uses the saved choice, ${saved}; /trust can change it.`));
      unmount();
    }
  });

  it("/trust with nothing saved: the remember row says the next launch asks again (control)", async () => {
    const { ws, env } = setup();
    const { controller } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={80} workspaceRoot={ws} env={env} />
    );
    await submitLine(stdin, lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Directory trust check"));
    expect(flat(lastFrame())).toContain("space remember");
    expect(flat(lastFrame())).not.toContain("next launch: saved");
  });

  it("/trust then Esc changes nothing and says what stays", async () => {
    const { ws, env } = setup();
    recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "reduced", sessionId: "s", env, now: () => new Date("2026-10-23T10:00:00.000Z") });
    const { controller, applied } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} workspaceRoot={ws} env={env} />
    );
    await submitLine(stdin, lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Directory trust check"));
    await sleep(50);
    stdin.write("\x1b");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("No change: this directory stays reduced (saved 2026-10-23T10:00:00.000Z)."));
    expect(applied).not.toHaveBeenCalled();
  });

  it("/trust reset forgets a saved `trusted` (the next launch asks) and keeps this session's posture", async () => {
    const { ws, env } = setup();
    recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "trusted", sessionId: "s", env });
    const { controller } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} workspaceRoot={ws} env={env} />
    );
    await submitLine(stdin, lastFrame, "/trust reset");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Forgot the saved trust decision for this directory (it was trusted). This session stays trusted; the next launch here asks again."));
    expect(existsSync(directoryTrustStorePath(env))).toBe(false);
    expect(resolveDirectoryTrust({ workspaceRoot: ws, env })).toMatchObject({ decision: "trusted", inHand: true });
  });

  // Lead ruling 307 (H3) — at 6fc53b944e this reset forgot the saved `reduced`: every other session in the directory,
  // and every line-mode launch, then read it undecided and got saved approvals and AGENTS.md back without a choice.
  it("/trust reset over a saved `reduced` keeps it and says why; asked again, /trust opens on 'run reduced' and a double Enter keeps it", async () => {
    const { ws, env } = setup();
    recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "reduced", sessionId: "s", env, now: () => new Date("2026-10-23T10:00:00.000Z") });
    const before = readFileSync(directoryTrustStorePath(env), "utf8");
    const { controller } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} workspaceRoot={ws} env={env} />
    );
    await submitLine(stdin, lastFrame, "/trust reset");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(`Not changed: ${FORGET_REDUCED_REFUSAL}.`));
    expect(readFileSync(directoryTrustStorePath(env), "utf8")).toBe(before); // nothing written: other sessions still read `reduced`
    expect(savedDirectoryTrustDecision({ workspaceRoot: ws, env })).toBe("reduced");
    expect(resolveDirectoryTrust({ workspaceRoot: ws, env }).inHand).toBeUndefined(); // nothing held either
    await doubleEnterOnTrustCard(stdin, lastFrame, "now reduced (saved 2026-10-23T10:00:00.000Z)");
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
    expect(flat(lastFrame())).not.toContain("Directory trusted");
  });

  // Expected change (undecided directories are reduced): this was the control that the undecided launch card opened on
  // "trust this directory". An undecided session runs reduced, so lead ruling 270 puts it on "run reduced".
  it("the undecided launch card opens on 'run reduced' (lead ruling 270: the session runs reduced)", async () => {
    const { ws, env } = setup();
    const { controller } = controllerWithTrustSpy();
    const { lastFrame } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/trust check/i));
    expect(flat(lastFrame())).toContain("run reduced: its AGENTS.md stays out and saved approvals ask again");
  });

  it("/trust with any other argument answers with its usage line", async () => {
    const { ws, env } = setup();
    const { controller } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} workspaceRoot={ws} env={env} />
    );
    await submitLine(stdin, lastFrame, "/trust --json");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("/trust opens the directory trust card · /trust reset forgets a saved trust (the next launch asks again)"));
    expect(flat(lastFrame())).not.toMatch(/trust check/i);
  });
});

// Lead ruling 270 — a log that fails verification runs every directory reduced until the operator decides, and the
// launch card asks again. At 758beb581 that card opened on "trust this directory", so one reflexive Enter widened the
// session to trusted. It opens on "run reduced" now.
describe("ChatApp — the launch card over a trust log that fails verification", () => {
  it("opens on 'run reduced': one Enter keeps this session reduced and writes nothing", async () => {
    const { ws, env } = brokenLog();
    const before = readFileSync(directoryTrustStorePath(env), "utf8");
    const { controller, applied } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/trust check/i));
    await sleep(50);
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/trust check/i));
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false); // one Enter did not widen
    expect(flat(lastFrame())).toContain(directoryTrustSessionNote("reduced"));
    expect(flat(lastFrame())).not.toContain("Directory trusted");
    expect(applied).toHaveBeenCalledTimes(1);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
    expect(resolveDirectoryTrust({ workspaceRoot: ws, env })).toMatchObject({ decision: "reduced", posture: "reduced" });
    expect(readFileSync(directoryTrustStorePath(env), "utf8")).toBe(before); // nothing written
  });

  it("↑ then Enter still trusts this session (control: the arrows move the highlight)", async () => {
    const { ws, env } = brokenLog();
    const { controller } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/trust check/i));
    await sleep(50);
    stdin.write("\x1b[A");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("trust this directory: its AGENTS.md and saved approvals apply"));
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(directoryTrustSessionNote("trusted")));
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(true);
  });

  it("remember stays the explicit toggle: Space (armed) + Enter saves `reduced` with a receipt and moves the bad log aside", async () => {
    const { ws, env } = brokenLog();
    const { controller } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/trust check/i));
    await sleep(650);
    stdin.write(" ");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("[x] remember (space)"));
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toMatch(/Running untrusted/));
    expect(flat(lastFrame())).toContain("a tampered trust log was moved aside");
    expect(resolveDirectoryTrust({ workspaceRoot: ws, env })).toMatchObject({ decision: "reduced", chainOk: true });
    expect(loadDirectoryTrustLog(env).entries.map((entry) => entry.decision)).toEqual(["reduced"]);
  });
});

// Lead ruling 307 (1) — the `/trust` card opens on "run reduced" whenever one Enter on "trust" would widen the session:
// a saved `reduced`, a log that fails verification, or this session's decision `reduced`. At 6fc53b944e each case
// below opened on "trust this directory", and the double Enter after `/trust` trusted the session.
describe("ChatApp — /trust over a session that runs reduced opens on 'run reduced'", () => {
  function launch(ws: string, env: NodeJS.ProcessEnv, withCard: boolean) {
    const { controller } = controllerWithTrustSpy();
    return render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} workspaceRoot={ws} env={env}
        {...(withCard ? { trustCeremony: buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" }) } : {})} />
    );
  }

  it("after 'decide later' (Esc at launch): a double Enter after /trust keeps this session reduced", async () => {
    const { ws, env } = setup();
    const { lastFrame, stdin } = launch(ws, env, true);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/trust check/i));
    await sleep(50);
    stdin.write("\x1b");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(DIRECTORY_TRUST_LATER_NOTE));
    await doubleEnterOnTrustCard(stdin, lastFrame, "now reduced for this session (not saved; the next launch asks again)");
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
    expect(flat(lastFrame())).not.toContain("Directory trusted");
    expect(existsSync(directoryTrustStorePath(env))).toBe(false);
  });

  it("over a broken log, after Enter on the launch card (V4): a double Enter after /trust keeps this session reduced", async () => {
    const { ws, env } = brokenLog();
    const before = readFileSync(directoryTrustStorePath(env), "utf8");
    const { lastFrame, stdin } = launch(ws, env, true);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/trust check/i));
    await sleep(50);
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(directoryTrustSessionNote("reduced")));
    await doubleEnterOnTrustCard(stdin, lastFrame, "now reduced for this session (not saved; the next launch asks again)");
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
    expect(flat(lastFrame())).not.toContain("Directory trusted");
    expect(readFileSync(directoryTrustStorePath(env), "utf8")).toBe(before); // nothing written
  });

  it("after a session-only 'run reduced' on the undecided launch card: a double Enter after /trust keeps it reduced", async () => {
    const { ws, env } = setup();
    const { lastFrame, stdin } = launch(ws, env, true);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/trust check/i));
    await sleep(50);
    // Expected change (undecided directories are reduced): the launch card opens on "run reduced", so no ↓ is needed.
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("run reduced: its AGENTS.md stays out and saved approvals ask again"));
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(directoryTrustSessionNote("reduced")));
    await doubleEnterOnTrustCard(stdin, lastFrame, "now reduced for this session (not saved; the next launch asks again)");
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
    expect(flat(lastFrame())).not.toContain("Directory trusted");
  });

  it("saved `trusted` with a session-only 'run reduced' over it: a double Enter after /trust keeps this session reduced", async () => {
    const { ws, env } = setup();
    recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "trusted", sessionId: "s", env, now: () => new Date("2026-10-23T10:00:00.000Z") });
    const { lastFrame, stdin } = launch(ws, env, false);
    await submitLine(stdin, lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Directory trust check"));
    expect(flat(lastFrame())).toContain("trust this directory: its AGENTS.md and saved approvals apply"); // saved trusted, session trusted
    await sleep(50);
    stdin.write("\x1b[B");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("run reduced: its AGENTS.md stays out and saved approvals ask again"));
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(directoryTrustSessionNote("reduced", "trusted")));
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
    await doubleEnterOnTrustCard(stdin, lastFrame, "now reduced for this session (not saved; the next launch uses the saved choice, trusted)");
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
    expect(loadDirectoryTrustLog(env).entries.map((entry) => entry.decision)).toEqual(["trusted"]); // nothing new saved
  });

  it("over a broken log with nothing held (no launch card answered): a double Enter after /trust keeps this session reduced", async () => {
    const { ws, env } = brokenLog();
    const { lastFrame, stdin } = launch(ws, env, false);
    await doubleEnterOnTrustCard(stdin, lastFrame, "now reduced — the trust log failed verification, so every directory runs reduced until you decide");
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
    expect(flat(lastFrame())).not.toContain("Directory trusted");
  });

  // H4 — at 6fc53b944e the refusal said every directory runs reduced while this session ran trusted; at 9eea5e7554 it
  // said every other session runs reduced, which another session that answered its own card over the log does not.
  it("over a broken log, /trust reset names this session's own choice when it holds one", async () => {
    const { ws, env } = brokenLog();
    const before = readFileSync(directoryTrustStorePath(env), "utf8");
    const { lastFrame, stdin } = launch(ws, env, true);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/trust check/i));
    await sleep(50);
    stdin.write("\x1b[A"); // ↑ to "trust this directory"
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("trust this directory: its AGENTS.md and saved approvals apply"));
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(directoryTrustSessionNote("trusted")));
    await submitLine(stdin, lastFrame, "/trust reset");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(
      "Not changed: the trust log failed verification, so nothing saved can be forgotten; this session stays trusted (this session only), and every session without a choice of its own runs reduced, in every directory; save a choice on /trust to start a new log."
    ));
    expect(flat(lastFrame())).not.toContain("so every directory already runs reduced");
    expect(readFileSync(directoryTrustStorePath(env), "utf8")).toBe(before);
  });

  it("/trust with saved `trusted` and a verified log still opens on 'trust this directory': a double Enter keeps it trusted (control)", async () => {
    const { ws, env } = setup();
    recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "trusted", sessionId: "s", env, now: () => new Date("2026-10-23T10:00:00.000Z") });
    const { lastFrame, stdin } = launch(ws, env, false);
    await submitLine(stdin, lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Directory trust check"));
    expect(flat(lastFrame())).toContain("trust this directory: its AGENTS.md and saved approvals apply");
    await sleep(50);
    stdin.write("\r");
    await sleep(5);
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(directoryTrustSessionNote("trusted", "trusted")));
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(true);
  });

  it("after 'decide later', ↑ then Enter on the /trust card still trusts this session (control: the arrows move the highlight)", async () => {
    const { ws, env } = setup();
    const { lastFrame, stdin } = launch(ws, env, true);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/trust check/i));
    await sleep(50);
    stdin.write("\x1b");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(DIRECTORY_TRUST_LATER_NOTE));
    await submitLine(stdin, lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Directory trust check"));
    await sleep(50);
    stdin.write("\x1b[A");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("trust this directory: its AGENTS.md and saved approvals apply"));
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(directoryTrustSessionNote("trusted")));
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(true);
  });
});

describe("ChatApp — a models.json provider that waits for an answer", () => {
  const TEAM = { baseUrl: "https://llm.example.com/v1", auth: { env: "TEAM_LLM_KEY" }, defaultModel: "t1" };
  /** A folder trusted before its models.json was confirmed: the usual state after an update. */
  const open = (options: { readonly failed?: boolean; readonly baseUrl?: string; readonly columns?: number } = {}) => {
    const { ws, env } = setup();
    recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "trusted", sessionId: "s", env });
    mkdirSync(path.join(ws, ".omega"), { recursive: true });
    writeFileSync(path.join(ws, ".omega", "models.json"), JSON.stringify({ providers: { team: { ...TEAM, baseUrl: options.baseUrl ?? TEAM.baseUrl } } }));
    setModelRegistryProjectRoot(ws);
    let failed = options.failed === true;
    const retryStart = vi.fn(async () => {
      failed = unconfirmedProjectProviders(ws, env).length > 0;
      return failed ? { ok: false, reason: "provider team is not in use" } : { ok: true };
    });
    const switchModel = vi.fn(async (vendor: string) => ({ ok: true as const, vendor, model: "t1" }));
    const mock = createMockTuiController({ schedule: () => {} });
    const controller = {
      ...mock,
      start: async (handlers: Parameters<ChatTuiController["start"]>[0]) => {
        await mock.start(handlers);
        handlers.onModelOptions([
          { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: true, via: "env" },
          { vendor: "team", label: "team", defaultModel: "t1", configured: false, via: "none", waiting: true },
        ]);
      },
      applyDirectoryTrust: vi.fn(() => []),
      hasStartupFailure: () => failed,
      retryStart,
      switchModel,
      refreshModelOptions: () => {},
    } as unknown as ChatTuiController;
    return { ws, env, retryStart, switchModel, ...render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={options.columns ?? 120} rows={60} workspaceRoot={ws} env={env} />
    ) };
  };
  afterEach(() => setModelRegistryProjectRoot(undefined));
  const answer = async (ui: ReturnType<typeof open>, remember = false): Promise<void> => {
    await submitLine(ui.stdin, ui.lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("provider team -> "), { timeout: 4_000 });
    await sleep(750);
    if (remember) {
      ui.stdin.write(" ");
      await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("[x] remember (space)"));
    }
    ui.stdin.write("\r");
    await vi.waitFor(() => expect(ui.lastFrame() ?? "").not.toMatch(/trust check/i));
  };

  it("/trust with the default answer starts a chat whose start was refused", async () => {
    const ui = open({ failed: true });
    await answer(ui);
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("session started — ready for prompts."));
    expect(ui.retryStart).toHaveBeenCalledTimes(1);
    expect(flat(ui.lastFrame())).toContain("It also needs your answer about team again: turn on remember in /trust to keep it.");
  });

  it("with remember on it starts too, and does not promise another question", async () => {
    const ui = open({ failed: true });
    await answer(ui, true);
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("session started — ready for prompts."));
    expect(flat(ui.lastFrame())).not.toContain("turn on remember");
  });

  it("starts it too when the card had no room to show the provider and it was confirmed in another terminal", async () => {
    const ui = open({ failed: true, columns: 44 });
    confirmProjectProviders({ workspaceRoot: ui.ws, entries: projectProviderEntries(ui.ws, ui.env), save: true, env: ui.env });
    await submitLine(ui.stdin, ui.lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("models and providers"), { timeout: 4_000 });
    expect(flat(ui.lastFrame())).not.toContain("TEAM_LLM_KEY");
    await sleep(50);
    ui.stdin.write("\r");
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("session started"));
  });

  it("a yes that did not cover it says so, and that the chat has not started", async () => {
    const ui = open({ failed: true, columns: 44 });
    await submitLine(ui.stdin, ui.lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("models and providers"), { timeout: 4_000 });
    await sleep(50);
    ui.stdin.write("\r");
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("still not started: provider team is not in use"));
    expect(flat(ui.lastFrame())).toContain("Not in use from this folder's .omega/models.json: team");
    expect(flat(ui.lastFrame())).toContain("omega permissions trust-directory trusted");
  });

  it("run reduced does not start the chat again", async () => {
    const ui = open({ failed: true });
    await submitLine(ui.stdin, ui.lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("provider team -> "), { timeout: 4_000 });
    await sleep(750);
    ui.stdin.write("\u001b[B");
    await sleep(50);
    ui.stdin.write("\r");
    await vi.waitFor(() => expect(ui.lastFrame() ?? "").not.toMatch(/trust check/i));
    await sleep(100);
    expect(flat(ui.lastFrame())).not.toContain("Directory trusted");
    expect(ui.retryStart).not.toHaveBeenCalled();
    expect(unconfirmedProjectProviders(ui.ws, ui.env)).toHaveLength(1);
  });

  it("a switch refused because the provider is not in use ends with the step, not with a retry", async () => {
    const ui = open();
    ui.switchModel.mockResolvedValue({ ok: false, reason: "provider openai is not in use: confirm with /trust" } as never);
    await submitLine(ui.stdin, ui.lastFrame, "/model openai");
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("provider openai is not in use: confirm with /trust."));
    expect(flat(ui.lastFrame())).not.toContain("then retry");
  });

  it("does not restart a chat that is running (control)", async () => {
    const ui = open();
    await answer(ui);
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("Directory trusted for this session"));
    expect(ui.retryStart).not.toHaveBeenCalled();
  });

  it.each(["/model team", "/model team t1", "/model team/t1", "/model team:t1"])("%s says it waits and what to do, and switches after the yes", async (typed) => {
    const ui = open();
    await submitLine(ui.stdin, ui.lastFrame, typed);
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("provider team is not in use:"));
    expect(flat(ui.lastFrame())).toContain("confirm with /trust");
    expect(flat(ui.lastFrame())).not.toContain("isn't a known model");
    expect(ui.switchModel).not.toHaveBeenCalled();
    await answer(ui);
    await submitLine(ui.stdin, ui.lastFrame, typed);
    await vi.waitFor(() => expect(ui.switchModel).toHaveBeenCalled());
    expect(ui.switchModel.mock.calls[0]![0]).toBe("team");
  });

  it("the picker lists it as waiting, and picking it says what to do", async () => {
    const ui = open();
    await submitLine(ui.stdin, ui.lastFrame, "/model");
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("team waiting for your answer: /trust"));
    await sleep(50);
    ui.stdin.write("2");
    ui.stdin.write("\r");
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("provider team is not in use:"));
    expect(ui.switchModel).not.toHaveBeenCalled();
  });

  it("the card shows the address requests go to", async () => {
    const ui = open({ baseUrl: "https://\u0430pi.example.net/v1" });
    await submitLine(ui.stdin, ui.lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("provider team -> https://xn--pi-6kc.example.net/v1 (sends $TEAM_LLM_KEY)"), { timeout: 4_000 });
  });

  it("/trust reset forgets the answer about it too", async () => {
    const ui = open();
    await answer(ui, true);
    expect(unconfirmedProjectProviders(ui.ws, ui.env)).toEqual([]);
    await submitLine(ui.stdin, ui.lastFrame, "/trust reset");
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("Your answers about its .omega/models.json providers were forgotten (team). A chat that is using one goes on using it until you close it or switch models."));
    expect(unconfirmedProjectProviders(ui.ws, ui.env).map((entry) => entry.id)).toEqual(["team"]);
  });
});
