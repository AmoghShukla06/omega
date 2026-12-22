import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildTrustCeremony } from "../directory-trust.js";
import { setManagedSettingsSystemPathForTests } from "../managed-settings.js";
import { ChatApp } from "./App.js";
import { TRUST_TYPING_PAUSED } from "./components/TrustPrompt.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import {
  createGitTestWorkspace,
  createPressureController,
  lastUserText,
  registerSettleCleanup,
  runSettleCleanups,
} from "./settle-fixture.test-helper.js";
import { TRUST_ENTER_HOLD_MS, TRUST_ENTER_REPEAT_MS } from "./trust-enter-hold.js";
import type { TuiStatus } from "./types.js";

// The launch menu looks for sign-ins of other command-line tools; the machine running the test must not add its own.
vi.mock("../reusable-login.js", async (original) => ({
  ...(await original<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

const { render, cleanup } = createTrackedInkRenderer();
afterEach(async () => {
  cleanup();
  setManagedSettingsSystemPathForTests(undefined);
  await runSettleCleanups();
});

const STATUS: TuiStatus = {
  model: "fixture",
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
const ENTER = "\r";
const UP = "\x1b[A";
const REPEAT_MS = 33;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The launch card, with `waiting` sent before the session is ready. */
async function openCard(waiting: readonly string[]) {
  const workspaceRoot = await createGitTestWorkspace("omega-trust-held-");
  await writeFile(path.join(workspaceRoot, "AGENTS.md"), "Answer briefly.\n");
  const { controller, provider } = await createPressureController({
    autoFold: false,
    workspaceRoot,
  });
  const managed = path.join(process.env.OMEGA_HOME!, "managed.json");
  await writeFile(managed, JSON.stringify({ modes: { allowedModes: ["default", "plan"] } }));
  setManagedSettingsSystemPathForTests(managed);
  const { lastFrame, stdin } = render(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={120}
      rows={50}
      trustCeremony={buildTrustCeremony({ workspaceRoot, homeDir: "/home/dev" })}
      workspaceRoot={workspaceRoot}
      env={{ OMEGA_HOME: process.env.OMEGA_HOME } as NodeJS.ProcessEnv}
      initialSubmits={waiting.map((text) => ({ text }))}
    />,
  );
  const screen = (): string => (lastFrame() ?? "").replace(/[│╭╮╰╯─]/gu, " ").replace(/\s+/gu, " ");
  await vi.waitFor(() => expect(screen()).toMatch(/trust check/i));
  let holding: ReturnType<typeof setInterval> | undefined;
  const release = (): void => clearInterval(holding);
  registerSettleCleanup(async () => release());
  return {
    screen,
    press: (key: string): void => stdin.write(key),
    /** Type at the card, choose the answer, and keep Enter down. */
    async answerHoldingEnter(typed: string, answer: "trust" | "no"): Promise<void> {
      if (typed !== "") {
        stdin.write(typed);
        await vi.waitFor(() => expect(screen()).toContain(TRUST_TYPING_PAUSED));
        stdin.write(UP); // after typing, the first arrow only wakes the card
        await sleep(50);
      }
      if (answer === "trust") {
        stdin.write(UP);
        await sleep(50);
      }
      stdin.write(ENTER);
      holding = setInterval(() => stdin.write(ENTER), REPEAT_MS);
    },
    release,
    sent: (): string[] => provider.requests.map(lastUserText),
  };
}

const settled = (): Promise<void> => sleep(TRUST_ENTER_HOLD_MS + TRUST_ENTER_REPEAT_MS + 300);

describe("Enter held on the trust card while waiting messages come back to the composer", () => {
  it.each([
    { refused: "/mode full-access", typed: "my draft", answer: "trust" },
    { refused: "/mode full-access", typed: "", answer: "trust" },
    { refused: "/mode full-access", typed: "my draft", answer: "no" },
    { refused: "/mode full-access", typed: "", answer: "no" },
    { refused: "/add-dir --write /", typed: "my draft", answer: "trust" },
    { refused: "/add-dir --write /", typed: "", answer: "no" },
  ] as const)(
    "sends nothing until it is pressed again: $refused refused, “$typed” typed, answer $answer",
    async ({ refused, typed, answer }) => {
      const app = await openCard([refused, "first question", "second question"]);
      await app.answerHoldingEnter(typed, answer);
      const box = `› first question second question${typed === "" ? "" : ` ${typed}`}`;
      await vi.waitFor(() => expect(app.screen()).toContain(box), { timeout: 30_000 });
      await settled();
      expect(app.sent()).toEqual([]);
      expect(app.screen()).toContain(box);

      app.release();
      await settled();
      expect(app.sent()).toEqual([]);
      app.press(ENTER);
      await vi.waitFor(() => expect(app.sent()).toHaveLength(1), { timeout: 20_000 });
      const whole = ["first question", "second question", ...(typed === "" ? [] : [typed])].join(
        "\n",
      );
      expect(app.sent()[0]).toContain(whole);
    },
    90_000,
  );

  it.each([
    { waiting: ["first question", "/stop"], typed: "", box: ["first question"] },
    {
      waiting: ["first question", "/stop"],
      typed: "my draft",
      box: ["first question", "my draft"],
    },
    { waiting: ["/fixx the login bug"], typed: "", box: ["/fixx the login bug"] },
    { waiting: ["/fixx the login bug"], typed: "my draft", box: ["my draft"] },
    {
      waiting: ["/fixx the login bug", "/mode full-access", "first question"],
      typed: "",
      box: ["first question", "/fixx the login bug"],
    },
  ])(
    "sends nothing of $box when $waiting wait and “$typed” is typed",
    async ({ waiting, typed, box }) => {
      const app = await openCard(waiting);
      await app.answerHoldingEnter(typed, "trust");
      const shown = `› ${box.join(" ")}`;
      await vi.waitFor(() => expect(app.screen()).toContain(shown), { timeout: 30_000 });
      await settled();
      expect(app.sent()).toEqual([]);
      expect(app.screen()).toContain(shown);
    },
    90_000,
  );

  it("ends when the person edits the text that came back", async () => {
    const app = await openCard(["/mode full-access", "first question"]);
    await app.answerHoldingEnter("my draft", "trust");
    await vi.waitFor(() => expect(app.screen()).toContain("› first question my draft"), {
      timeout: 30_000,
    });
    app.release();
    app.press("!");
    await vi.waitFor(() => expect(app.screen()).toMatch(/first question ?!|my draft ?!/u));
    app.press(ENTER);
    await vi.waitFor(() => expect(app.sent()).toHaveLength(1), { timeout: 20_000 });
    expect(app.sent()[0]).toContain("!");
  }, 90_000);
});
