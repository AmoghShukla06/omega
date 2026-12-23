/**
 * The opt-in turn-timing receipt on the real live controller: a settled turn adds one timing sample to the
 * local diagnostics ledger, never the prompt or the answer, `/doctor perf --json` reads it back for this
 * session, and with diagnostics off nothing is written at all.
 */
import { existsSync, readFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import {
  loadLocalDiagnostics,
  localDiagnosticsPath,
  setLocalDiagnosticsConsent,
} from "../local-diagnostics.js";
import { createLiveTuiController } from "./live-controller.js";
import {
  ContextPressureProvider,
  collector,
  createGitTestWorkspace,
  registerSettleCleanup,
  runSettleCleanups,
  settleTurn,
} from "./settle-fixture.test-helper.js";

afterEach(runSettleCleanups);

const PROMPT = "perf receipt prompt words 4f1c";
const ANSWER = "perf receipt answer words 9b2e";

async function startController(diagnostics: boolean) {
  const workspaceRoot = await createGitTestWorkspace("omega-tui-perf-");
  const omegaHome = await mkdtemp(path.join(tmpdir(), "omega-tui-perf-home-"));
  vi.stubEnv("OMEGA_HOME", omegaHome);
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(omegaHome, "brain"));
  if (diagnostics) setLocalDiagnosticsConsent({ workspaceRoot, enabled: true, env: process.env });
  const provider = new ContextPressureProvider();
  provider.replyText = ANSWER;
  const controller = createLiveTuiController({
    io: {
      provider,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      workspace: workspaceRoot,
    },
    args: [
      "--no-auto-compact",
      "--model",
      "gemini-3.5-flash",
      "--no-society-auto",
      "--max-retries",
      "0",
      "--dangerously-allow-all-tools",
    ],
    workspaceRoot,
  });
  registerSettleCleanup(async () => {
    if (controller.shutdown !== undefined) await controller.shutdown();
    else controller.stop();
    await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    await rm(omegaHome, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });
  const c = collector();
  await controller.start(c.handlers);
  controller.setWorkflowMode?.("direct");
  return { controller, c, provider, workspaceRoot };
}

describe("TUI turn-timing receipt in the opt-in local diagnostics ledger", () => {
  it("records one content-free sample per settled turn and /doctor perf --json reads it for this session", async () => {
    const { controller, c, workspaceRoot } = await startController(true);
    await settleTurn(controller, c, PROMPT);
    expect(c.streamed.join("")).toContain(ANSWER);

    await vi.waitFor(
      () => {
        expect(
          loadLocalDiagnostics(workspaceRoot).entries.filter((entry) => entry.perf !== undefined),
        ).toHaveLength(1);
      },
      { timeout: 5_000 },
    );
    const snapshot = loadLocalDiagnostics(workspaceRoot);
    expect(snapshot.chainOk).toBe(true);
    const [entry] = snapshot.entries;
    expect(entry).toMatchObject({ kind: "latency", summary: "TUI turn settled" });
    expect(["context", "durationMs", "toolCount", "toolTimeMs", "ttftMs", "version"]).toEqual(
      expect.arrayContaining(Object.keys(entry!.perf!)),
    );
    expect(entry!.perf!.ttftMs).toBeLessThanOrEqual(entry!.perf!.durationMs);
    const raw = readFileSync(localDiagnosticsPath(workspaceRoot), "utf8");
    expect(raw).not.toContain("4f1c");
    expect(raw).not.toContain("9b2e");
    expect(raw).not.toContain("gemini");

    const before = c.messages.length;
    controller.dispatchSlash!("/doctor perf --json");
    let line = "";
    await vi.waitFor(
      () => {
        line =
          c.messages
            .slice(before)
            .map((message) => message.text)
            .join("\n")
            .split("\n")
            .find((item) => item.includes("omega-chat-perf/v1")) ?? "";
        expect(line).not.toBe("");
      },
      { timeout: 10_000 },
    );
    expect(JSON.parse(line)).toMatchObject({
      perf: { enabled: true, chainOk: true, currentSession: { count: 1 }, baseline: { count: 0 } },
    });
  }, 60_000);

  it("counts and times the turn's settled tools and never stores a tool name or its arguments", async () => {
    const { controller, c, provider, workspaceRoot } = await startController(true);
    const fixture = provider as unknown as { reply: () => Promise<unknown> };
    const answer = fixture.reply.bind(provider);
    let calls = 0;
    fixture.reply = async () => {
      calls += 1;
      return calls === 1
        ? {
            content: "",
            toolCalls: [
              { id: "t1", name: "shell", arguments: { command: "sleep 0.3; echo 7d3a" } },
            ],
          }
        : answer();
    };
    await settleTurn(controller, c, PROMPT);

    await vi.waitFor(
      () => {
        expect(loadLocalDiagnostics(workspaceRoot).entries).toHaveLength(1);
      },
      { timeout: 5_000 },
    );
    expect(loadLocalDiagnostics(workspaceRoot).entries[0]!.perf).toMatchObject({ toolCount: 1 });
    const { toolTimeMs, durationMs } = loadLocalDiagnostics(workspaceRoot).entries[0]!.perf!;
    expect(toolTimeMs).toBeGreaterThanOrEqual(250);
    expect(toolTimeMs).toBeLessThanOrEqual(durationMs);
    const raw = readFileSync(localDiagnosticsPath(workspaceRoot), "utf8");
    expect(raw).not.toContain("shell");
    expect(raw).not.toContain("7d3a");
  }, 60_000);

  it("writes no ledger and no key when diagnostics are off", async () => {
    const { controller, c, workspaceRoot } = await startController(false);
    await settleTurn(controller, c, PROMPT);
    expect(existsSync(localDiagnosticsPath(workspaceRoot))).toBe(false);
    expect(existsSync(path.join(process.env.OMEGA_HOME!, "local-diagnostics.key"))).toBe(false);
  }, 60_000);

  it.skipIf(process.platform === "win32")(
    "records nothing when the project's ledger is a link to an opted-in project's",
    async () => {
      const { controller, c, workspaceRoot } = await startController(false);
      const optedIn = await mkdtemp(path.join(tmpdir(), "omega-tui-perf-opted-in-"));
      registerSettleCleanup(() => rm(optedIn, { recursive: true, force: true }));
      setLocalDiagnosticsConsent({ workspaceRoot: optedIn, enabled: true });
      const ledger = readFileSync(localDiagnosticsPath(optedIn), "utf8");
      const link = localDiagnosticsPath(workspaceRoot);
      await mkdir(path.dirname(link), { recursive: true });
      await symlink(path.relative(path.dirname(link), localDiagnosticsPath(optedIn)), link);

      await settleTurn(controller, c, PROMPT);
      expect((await lstat(link)).isSymbolicLink()).toBe(true);
      expect(readFileSync(link, "utf8")).toBe(ledger);
    },
    60_000,
  );
});
