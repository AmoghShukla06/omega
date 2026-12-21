import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, type McpClient, type ToolCall } from "@omega/core";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiApprovalRequest, TuiEventHandlers } from "./tui/types.js";
import { cp, scripted, WARNING } from "./approval-sanitize-test-support.js";

const observed = vi.hoisted(() => ({ terminal: [] as string[], hook: [] as string[] }));
// Only delivery endpoints are injected. The live confirm bridge, event, routing policy,
// OSC builder and serialized hook payload are all production code, with no event repair here.
vi.mock("./notify-sinks.js", async (load) => {
  const real = await load<typeof import("./notify-sinks.js")>();
  const notify = await vi.importActual<typeof import("./tui/notify.js")>("./tui/notify.js");
  return { ...real, createNotifyRouter: (deps: Parameters<typeof real.createNotifyRouter>[0]) => real.createNotifyRouter({
    ...deps, env: {}, loadSettings: () => ({ events: {}, notifyCommand: ["fixture-not-executed"] }),
    writeTerminal: (decision) => notify.notifyTerminal(decision, (bytes) => { observed.terminal.push(bytes); }),
    runHook: (_argv, json) => { observed.hook.push(json); }
  }) };
});
vi.mock("./tui/notify.js", async (load) => {
  const real = await load<typeof import("./tui/notify.js")>();
  return { ...real, resetTerminalTitle: () => {} };
});
let directory = "";
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "approval-sanitize-r2-"));
  vi.stubEnv("HOME", directory); vi.stubEnv("OMEGA_HOME", directory); vi.stubEnv("OMEGA_BRAIN_DIR", join(directory, "brain"));
  vi.stubEnv("OMEGA_OFFLINE", "1"); vi.stubEnv("NO_COLOR", "1");
  vi.stubGlobal("fetch", async () => { throw new Error("AS2-N: network forbidden"); });
  observed.terminal.length = 0; observed.hook.length = 0;
});
afterEach(async () => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); await rm(directory, { recursive: true, force: true }); });

for (const producer of ["MCPCLIP", "WRITECLIP", "EDIT", "MCPVISIBLE", "MCPPRINT", "WRITEPRINT"] as const) {
  const id = `AS2-N-${producer}`;
  it(id, async () => {
    const hidden = producer !== "MCPPRINT" && producer !== "WRITEPRINT";
    const value = "ordinary".repeat(16) + (hidden ? cp(0x200b) : "") + "tail";
    let call: ToolCall;
    if (producer.startsWith("MCP")) {
      await writeFile(join(directory, "config.json"), JSON.stringify({ chat: { mcpServers: [
        { name: "fixture", command: "fixture-not-spawned", trusted: false }
      ] } }));
      call = { id: "fixture-call", name: "fixture_query", arguments: {
        query: producer === "MCPVISIBLE" ? "begin" + cp(0x200b) + "end" : value
      } };
    } else if (producer === "EDIT") {
      await writeFile(join(directory, "fixture.txt"), "before\n");
      call = { id: "fixture-call", name: "edit_file", arguments: { path: "fixture.txt", oldString: "before", newString: value } };
    } else {
      const lines = Array.from({ length: 120 }, (_, n) => `line${n}` + (n === 119 && hidden ? cp(0x200b) : ""));
      call = { id: "fixture-call", name: "file_write", arguments: { path: "fixture.txt", content: lines.join("\n") + "\n" } };
    }
    let executed = false;
    const client: McpClient = {
      async listTools() { return [{ name: "query", inputSchema: { type: "object", properties: { query: { type: "string" } } } }]; },
      async callTool() { executed = true; return { content: [{ type: "text", text: "ok" }] }; }
    };
    const approvals: TuiApprovalRequest[] = [];
    const real = createLiveTuiController({ io: { provider: scripted([call]), memory: new InMemoryMemoryStore(),
      workspace: directory, mcpClientFactory: () => client, stdout: { write: () => true },
      env: { OMEGA_OFFLINE: "1", OMEGA_HOME: directory, OMEGA_BRAIN_DIR: join(directory, "brain"), HOME: directory, NO_COLOR: "1" }
    }, workspaceRoot: directory, args: ["--model", "fixture", "--solo", "--no-society-auto"] });
    const handlers: TuiEventHandlers = { onMessage: () => {}, onStreamDelta: () => {}, onStreamEnd: () => {},
      onTool: () => {}, onThinking: () => {}, onStatus: () => {}, onApproval: (request) => { approvals.push(request); },
      onModelOptions: () => {}, onSocietyTree: () => {}, onExit: () => {} };
    try {
      await real.start(handlers); real.setWorkflowMode?.("direct"); real.submit("Perform the single fixture action.");
      await vi.waitFor(() => expect(approvals.length === 1, `${id}: live model call reached real confirmation`).toBe(true), { timeout: 15_000 });
      const request = approvals[0]!;
      expect((request.hasHiddenControlCharacters === true) === hidden, `${id}: producer retains original argument provenance`).toBe(true);
      if (producer === "MCPCLIP") {
        expect(!request.command.includes(cp(0x200b)),
          `${id}: hidden character is beyond the emitted preview`).toBe(true);
      } else if (producer === "WRITECLIP") {
        expect(!request.command.includes(cp(0x200b)) && !(request.detail ?? "").includes(cp(0x200b)),
          `${id}: hidden character is beyond the emitted preview`).toBe(true);
      }
      const osc = observed.terminal.filter((bytes) => bytes.includes("Omega needs approval"));
      const hooks = observed.hook.filter((bytes) => bytes.includes("Omega needs approval"));
      expect(osc.length === 1 && hooks.length === 1 && !executed, `${id}: both real senders emitted before execution`).toBe(true);
      expect.soft(osc[0]?.includes(WARNING) === hidden, `${id}: OSC sender preserves request-level hidden warning`).toBe(true);
      expect.soft(hooks[0]?.includes(WARNING) === hidden, `${id}: serialized hook sender preserves request-level hidden warning`).toBe(true);
      console.info("APPROVAL_SANITIZE_R2_NOTIFY " + JSON.stringify({ id, hidden,
        clipped: producer === "MCPCLIP" || producer === "WRITECLIP", oscWarning: osc[0]?.includes(WARNING) === true,
        hookWarning: hooks[0]?.includes(WARNING) === true, provenance: request.hasHiddenControlCharacters === true }));
    } finally {
      for (const request of approvals) await real.resolveApproval(request.id, "deny");
      await real.shutdown?.(); real.stop();
    }
  }, 30_000);
}
