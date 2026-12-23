import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { chatWelcome } from "./welcome-surface.js";

describe("chat welcome surface (restrained premium launcher)", () => {
  it.each([
    { posture: "default", args: [] },
    { posture: "full-access", args: ["--full-access"] }
  ])("makes no sandbox-state claim in the $posture line-mode welcome", async ({ posture, args }) => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-welcome-posture-"));
    const home = path.join(dir, "home");
    const workspace = path.join(dir, "project");
    try {
      mkdirSync(home);
      mkdirSync(workspace);
      const chunks: string[] = [];
      const code = await chatCommand(["--backend", "echo", "--no-tui", ...args], {
        isTty: false,
        workspace,
        env: { OMEGA_HOME: home, HOME: home, PATH: process.env.PATH ?? "", OMEGA_MODELS_DEV_REFRESH: "0", OMEGA_NO_UPDATE_CHECK: "1" } as NodeJS.ProcessEnv,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        sleep: async () => {},
        stdout: { write: (chunk: string) => (chunks.push(String(chunk)), true) } as never,
        stdin: (async function* () { yield "/exit\n"; })() as never
      });
      const text = chunks.join("");
      expect(code).toBe(0);
      expect(text).toContain("▌ omega    echo");
      expect(text.includes("FULL-ACCESS mode:")).toBe(posture === "full-access");
      expect(text).not.toContain("sandbox on");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("renders a minimal, restrained welcome — brand, one-line intro, a few actions; NOT the old dump", () => {
    const text = chatWelcome("omega-chat", "claude-opus-4-8", "/work/project", "project", "session-1");

    // Premium minimal content
    expect(text).toContain("▌ omega");
    expect(text).toContain("opus-4-8"); // compact model label (claude- stripped)
    expect(text).toContain("Your terminal agent for /work/project.");
    expect(text).toContain("What do you want to build?");
    expect(text).toContain("/getstarted");
    expect(text).toContain("/init");
    expect(text).toContain("/tour");
    expect(text).toContain("/help");
    expect(text).toContain("⏎ send");
    // First-run nudge on fresh starts
    expect(text).toContain("first time here?");

    // The old 40-line dump is GONE
    expect(text).not.toContain("Ready path:");
    expect(text).not.toContain("Proof path:");
    expect(text).not.toContain("First-run command center:");
    expect(text).not.toContain("[1] Instructions");
    expect(text).not.toContain("Next commands:");

    // Restraint: the whole welcome is short
    expect(text.split("\n").length).toBeLessThan(20);
  });

  it("offers document starters in a mostly-document folder without a git marker", () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-welcome-documents-"));
    try {
      writeFileSync(path.join(root, "one.pdf"), "fixture");
      writeFileSync(path.join(root, "two.pdf"), "fixture");
      writeFileSync(path.join(root, "sheet.xlsx"), "fixture");
      writeFileSync(path.join(root, "notes.md"), "fixture");
      const text = chatWelcome("omega-chat", "fixture", root, "project", "session-docs");
      expect(text).toContain("What do you want done?");
      expect(text).toContain("2 PDFs → compare them in one table — shows the plan first");
      expect(text).toContain("1 spreadsheet → merge + summary sheet — shows the plan first");
      expect(text).toContain("1 note → turn them into a weekly report — shows the plan first");
      expect(text).not.toContain("What do you want to build?");
      expect(text).not.toContain("/init");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("drops the first-run nudge once setup is configured", () => {
    const text = chatWelcome("omega-chat", "fixture", "/work/project", "project", "session-2", {
      setupConfigured: true
    });
    expect(text).toContain("▌ omega");
    expect(text).toContain("What do you want to build?");
    expect(text).not.toContain("first time here?");
  });

  it("shows 'no model yet — /getstarted' as the model chip only for the implicit keyless echo fallback", () => {
    const keyless = chatWelcome("omega-chat", "echo", "/work/project", "project", "s-keyless", {
      keylessFallback: true
    });
    expect(keyless).toContain("no model yet — /getstarted");
    // The brand line no longer leads with the internal fallback provider id.
    const brandLine = keyless.split("\n").find((line) => line.includes("▌ omega")) ?? "";
    expect(brandLine).not.toContain("echo");

    // Explicit echo (flag/config) keeps its label — the flag defaults safely to off.
    const explicit = chatWelcome("omega-chat", "echo", "/work/project", "project", "s-explicit");
    const explicitBrand = explicit.split("\n").find((line) => line.includes("▌ omega")) ?? "";
    expect(explicitBrand).toContain("echo");
    expect(explicit).not.toContain("no model yet — /getstarted");
  });

  it("emits no ANSI when color is off and wraps content when color is on", () => {
    const plain = chatWelcome("omega-chat", "fixture", "/work/project", "project", "s", { color: false });
    const colored = chatWelcome("omega-chat", "fixture", "/work/project", "project", "s", { color: true });
    expect(plain).not.toContain("\x1b[");
    expect(colored).toContain("\x1b[38;2;212;160;106m"); // copper accent present when color is on
  });

  it("can surface latest workflow cockpit evidence without expanding into the old command dump", () => {
    const text = chatWelcome("omega-chat", "fixture", "/work/project", "project", "session-3", {
      setupConfigured: true,
      workflow: {
        last: {
          protocol: "omega-chat-workflow-route-receipt-inspection/v0",
          command: "/route",
          selector: "last",
          available: true,
          summary: ["route: organism (classifier)"],
          execution: {
            modelTurn: false,
            pendingTurnQueued: false,
            affectsFutureTurns: false
          },
          next: {
            inspectRoute: "/route",
            inspectLastReceipt: "/route last",
            setRoute: "/route elastic|auto|direct|organism|society"
          }
        },
        summary: "needs setup: next action Inspect /home --json before claiming launcher readiness.",
        inspect: "/route last --json",
        control: "/route elastic|auto|direct|organism|society",
        blocker: "needs setup: next action Inspect /home --json before claiming launcher readiness."
      }
    });

    expect(text).toContain("workflow needs setup: next action Inspect /home --json before claiming launcher readiness.");
    expect(text).toContain("inspect=/route last --json");
    expect(text).toContain("control=/route elastic|auto|direct|organism|society");
    expect(text).not.toContain("Ready path:");
    expect(text.split("\n").length).toBeLessThan(20);
  });
});
