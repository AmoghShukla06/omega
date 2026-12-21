/**
 * sbqc2 fix 1: full access skips the approval prompt, not a policy refusal. A script with a known network use
 * is "Not run" in full-access mode too: refused, journaled refused/network_disabled, nothing launched.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileOmegaDurableTaskJournalStore,
  type JsonObject,
  type ToolApprovalRequest,
  type ToolExecutionContext,
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import type { OrchestrationInterpreterHost } from "./orchestration-script-host.js";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import { orchestrationJournalPath } from "./orchestration-script-journal.js";
import { createOrchestrationScriptSlashCommands } from "./orchestration-script-slash.js";
import { createOrchestrationScriptTool } from "./orchestration-script-tool.js";
import { FakeLaneLauncher, TEST_ROSTER } from "./orchestration-script.test-helper.js";
import {
  GATE_CHAT,
  fixtureSandbox,
  scriptApprovalRequest,
} from "./orchestration-script-sbux2.test-helper.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

const NOT_RUN =
  "Not run: this script uses the network and the network is off for scripts. Edit it or ask for a version without network.";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function journey() {
  const root = mkdtempSync(path.join(tmpdir(), "omega-sbqc2-f1-"));
  roots.push(root);
  const asked: ChatConfirmRequest[] = [];
  const io = {
    env: {},
    confirm: async (request: ChatConfirmRequest) => {
      asked.push(request);
      return false;
    },
  } as unknown as ChatCommandIo;
  const approve = makeChatApproveTool(
    io,
    true,
    fixtureSandbox(root),
    false,
    () => [],
    undefined,
    undefined,
    () => "full-access",
    undefined,
    undefined,
    undefined,
    undefined,
    () => TEST_ROSTER,
  );
  const inline = createInlineInterpreterHost();
  const open = vi.fn<OrchestrationInterpreterHost["open"]>((input, options) =>
    inline.open(input, options),
  );
  const getLauncher = vi.fn(() => new FakeLaneLauncher());
  const tool = createOrchestrationScriptTool({
    permissionMode: () => "full-access",
    getLauncher,
    getSubagents: () => TEST_ROSTER,
    openJournal: (runId: string) =>
      new FileOmegaDurableTaskJournalStore(orchestrationJournalPath(root, runId)),
    journalPath: (runId) => orchestrationJournalPath(root, runId),
    host: { kind: "inline", open },
    env: {},
  });
  async function submit(args: JsonObject) {
    const request: ToolApprovalRequest = scriptApprovalRequest(tool, "sbqc2-f1", args);
    const decision = await approve(request, GATE_CHAT);
    const result = decision.approved
      ? ((await tool.execute(args, {
          ...GATE_CHAT,
          toolCallId: "sbqc2-f1",
          sandbox: fixtureSandbox(root),
        } as unknown as ToolExecutionContext)) as JsonObject)
      : undefined;
    return { decision, result };
  }
  return { root, asked, submit, open, getLauncher };
}

async function scripts(root: string, line: string): Promise<string> {
  let text = "";
  const io = {
    stdout: {
      write: (chunk: string) => {
        text += chunk;
        return true;
      },
    },
  } as never;
  const [command] = createOrchestrationScriptSlashCommands<Record<string, never>>({
    io,
    json: false,
    workspaceRoot: root,
    getRuns: () => undefined,
  });
  await command!.run(line, {});
  return text;
}

describe("sbqc2 f1: full access still refuses a known network use", () => {
  it("RED f1-refused: refused, journaled refused/network_disabled, zero launches", async () => {
    const j = journey();
    const { decision, result } = await j.submit({ script: 'return fetch("https://example.com");' });
    expect(decision.approved).toBe(false);
    expect(decision.reason).toMatch(/^network_disabled: Not run: /u);
    expect(decision.metadata).toMatchObject({ refusal: "network_disabled" });
    expect(j.asked).toHaveLength(1);
    expect(j.asked[0]!.refusalReason).toContain(NOT_RUN);
    expect(result).toBeUndefined();
    expect(j.open).not.toHaveBeenCalled();
    expect(j.getLauncher).not.toHaveBeenCalled();
    const list = await scripts(j.root, "/scripts list");
    const row = list.split("\n").find((line) => line.includes("osr-")) ?? "";
    expect(row).toMatch(/\brefused\b/u);
    expect(row).toContain("not run: network_disabled");
  });

  it("GUARD f1-clean: a clean script in full access is auto-approved with no card", async () => {
    const j = journey();
    const { decision, result } = await j.submit({
      script: 'const label = "fetch the totals";\nreturn label.length;',
    });
    expect(j.asked).toHaveLength(0);
    expect(decision.approved).toBe(true);
    expect(result).toMatchObject({ status: "done", result: 16 });
  });
});
