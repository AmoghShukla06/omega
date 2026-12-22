import { afterEach, describe, expect, it, vi } from "vitest";
import { Box, renderToString } from "ink";
import { Terminal } from "@xterm/headless";
import { installTuiLifecycleCleanup, shouldOnboard } from "./entry.js";
import { MessageLine } from "./components/MessageLine.js";
import { ProcessPanel } from "./components/ProcessPanel.js";
import { TodoPanel } from "./components/TodoPanel.js";
import { defaultTuiTheme, plainTuiTheme } from "./theme.js";
import { aggregateProcesses } from "../process-registry.js";
import { taskTreeResultPresentation } from "./task-tree-result-presentation.js";

afterEach(() => vi.unstubAllEnvs());

const configuredLaunch = shouldOnboard as unknown as (
  args: readonly string[], env: NodeJS.ProcessEnv, demo: boolean, completed: boolean,
  dismissed: boolean, remote: boolean, globalCredential: boolean,
  saved?: { readonly backend?: string; readonly model?: string },
) => boolean;

describe("G3 CT-03 completed local setup", () => {
  const env = { OMEGA_HOME: "/tmp/omega-g3-no-credentials" };
  it.each(["ollama", "lmstudio"])("CT-03: completed %s setup bypasses the first-run chooser", (backend) => {
    expect(configuredLaunch([], env, false, true, false, false, false, { backend, model: "fixture-local" })).toBe(false);
  });
  it("CT-03: explicit onboarding and incomplete saved routes still recover", () => {
    expect(configuredLaunch(["--onboarding"], env, false, true, false, false, false, { backend: "ollama", model: "fixture-local" })).toBe(true);
    expect(configuredLaunch([], env, false, false, false, false, false, { backend: "ollama", model: "fixture-local" })).toBe(true);
    expect(configuredLaunch([], env, false, true, false, false, false, { backend: "ollama" })).toBe(true);
    expect(configuredLaunch([], env, false, true, false, false, false, { backend: "openai", model: "fixture" })).toBe(true);
  });
});

for (const columns of [50, 60, 80]) {
  for (const color of [true, false]) {
    const label = `${columns} columns ${color ? "colour" : "NO_COLOR"}`;
    const theme = color ? defaultTuiTheme : plainTuiTheme;
    describe(`G3 visual ${label}`, () => {
      it("CT-11: compact file preview counts all 120 retained lines", () => {
        if (color) vi.stubEnv("FORCE_COLOR", "1"); else vi.stubEnv("NO_COLOR", "1");
        const output = Array.from({ length: 120 }, (_, i) => `row ${String(i + 1).padStart(3, "0")} ${"retained fixture ".repeat(5)}`).join("\n");
        const frame = renderToString(<MessageLine theme={theme} columns={columns} message={{ id: "read", role: "tool", text: "", tool: { name: "file_read", state: "ok", output } }} />, { columns });
        expect(frame).toContain("+112 more lines");
        expect(frame).not.toContain("row 120");
      });
      it("CT-06: live checklist running and completed receipts remain visible", () => {
        if (color) vi.stubEnv("FORCE_COLOR", "1"); else vi.stubEnv("NO_COLOR", "1");
        const steps = [{ id: "inspect", title: "Inspect context", state: "running" as const }, { id: "integrate", title: "Integrate", state: "pending" as const }];
        const running = renderToString(<Box width={columns}><TodoPanel theme={theme} model={{ source: "live", steps, totalCount: 2, doneCount: 0 }} /></Box>, { columns });
        const done = renderToString(<Box width={columns}><TodoPanel theme={theme} model={{ source: "live", steps: [{ ...steps[0]!, state: "done" }, steps[1]!], totalCount: 2, doneCount: 1 }} /></Box>, { columns });
        expect(running).toContain("plan 0/2"); expect(done).toContain("plan 1/2");
      });
      it("CT-17: a multiline task occupies exactly one process row", () => {
        if (color) vi.stubEnv("FORCE_COLOR", "1"); else vi.stubEnv("NO_COLOR", "1");
        const processes = aggregateProcesses({ backgroundTasks: [{ id: "bg-1", state: "running", label: "Root task: inspect project\nNode inspect: Inspect context\nSuccess criteria:\n- evidence retained", detail: "researcher\nfixture" }] });
        const frame = renderToString(<Box width={columns}><ProcessPanel theme={theme} processes={processes} /></Box>, { columns });
        const single = renderToString(<Box width={columns}><ProcessPanel theme={theme} processes={aggregateProcesses({ backgroundTasks: [{ id: "bg-1", state: "running", label: "Root task: inspect project Node inspect: Inspect context Success criteria: - evidence retained", detail: "researcher fixture" }] })} /></Box>, { columns });
        expect(frame.split("\n")).toHaveLength(single.split("\n").length);
        expect(frame).toBe(single);
        expect(processes[0]?.label).toContain("\nSuccess criteria:");
      });
      it("CT-01: lifecycle stops rendering before main-screen restoration", async () => {
        const terminal = new Terminal({ cols: columns, rows: 24, scrollback: 100, allowProposedApi: true });
        const bytes: string[] = [];
        let rendererActive = true;
        const options = {
          controller: { stop: () => { if (rendererActive) bytes.push("\x1b[2J\x1b[3J\x1b[Hstale frame"); } },
          output: { write: (text: string) => { bytes.push(text); return true; } },
          input: {}, alternateScreen: true,
          freezeRenderer: () => { rendererActive = false; bytes.push("renderer stopped\r\n"); },
          process: { on: () => {}, once: () => {}, removeListener: () => {} },
          terminate: () => {},
        };
        const lifecycle = installTuiLifecycleCleanup(options);
        try {
          bytes.push("shell history\r\n\x1b[?1049hchat frame");
          lifecycle.cleanup();
          bytes.push("session saved — resume: omega chat --continue\r\n");
          lifecycle.cleanup();
          const output = bytes.join("");
          expect(output.indexOf("renderer stopped")).toBeGreaterThanOrEqual(0);
          expect(output.indexOf("renderer stopped")).toBeLessThan(output.indexOf("\x1b[?1049l"));
          expect(output.slice(output.indexOf("\x1b[?1049l"))).not.toContain("\x1b[3J");
          await new Promise<void>((resolve) => terminal.write(output, resolve));
          const screen = Array.from({ length: terminal.buffer.active.length }, (_, i) => terminal.buffer.active.getLine(i)?.translateToString(true)).join("\n");
          expect(screen).toContain("shell history");
          expect(screen).toContain("session saved");
        } finally { lifecycle.dispose(); terminal.dispose(); }
      });
    });
  }
}

describe("G3 CT-16 receipt status agrees with execution", () => {
  it.each([
    ["dispatch_background_started", false, { running: [{ nodeId: "inspect" }] }, "background work started"],
    ["merge_pending", false, { mergePending: [{ nodeId: "inspect" }] }, "merge review pending"],
    ["complete", true, { complete: true, running: [], blocked: [], waiting: [] }, "task-tree evidence complete"],
  ] as const)("CT-16: %s is not confused with another terminal outcome", (stopReason, complete, finalStatus, summary) => {
    const result = taskTreeResultPresentation("run_task_tree", { protocol: "omega-chat-task-tree-run/v0", ok: true, drive: { protocol: "omega-chat-task-tree-drive/v0", ok: true, stopReason, complete, finalStatus } });
    expect(result?.summary).toBe(summary);
  });
});
