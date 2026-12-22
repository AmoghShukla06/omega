import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runAskedLines } from "./run-trace-words.js";
import { traceRemoteCommand } from "./trace-remote.js";

const ASK_ID = "ask_collect_123";
const ASK = { status: "timed_out", code: "ask_timeout", open: true, runId: "run-travel", agentId: "travel-desk", agentName: "Travel Desk" };
const STOPPED = "stopped waiting; answer can be collected later";
const COLLECT = `${STOPPED} · collect it: ask_agent_result {"askId":"${ASK_ID}"} in the same thread`;

describe("S5 CLI collect hint", () => {
  it("run-trace words include the ask id when the stopped ask has one", () => {
    const expected = `asked run run-travel  Travel Desk  ${COLLECT}  ask call send-1`;
    expect(runAskedLines({ askCalls: [{ callId: "send-1", toolName: "ask_agent", ask: ASK, result: { askId: ASK_ID } }] })).toEqual([expected]);
  });

  it("keeps the old stopped-waiting words when no ask id is available", () => {
    expect(runAskedLines({ askCalls: [{ callId: "send-2", toolName: "ask_agent", ask: ASK }] })).toEqual([
      `asked run run-travel  Travel Desk  ${STOPPED}  ask call send-2`
    ]);
  });

  it.each([["includes the collect hint with a recorded askId", ASK_ID, COLLECT], ["keeps the old words without an askId", null, STOPPED]] as const)("trace-remote tree %s", async (_name, askId, words) => {
    const runId = "run-remote";
    const tree = {
      runId, status: "succeeded", live: false, wallMs: 10, modelCalls: 0, toolCalls: 1,
      tokens: { input: 0, output: 0, total: 0 }, cost: { usd: null },
      nodes: [{ id: "tool:1", nodeId: "agent", parentId: null, kind: "tool", status: "succeeded", startedAt: "2026-11-20T00:00:00.000Z", durationMs: 10,
        call: { callId: "send-remote", toolName: "ask_agent", durationMs: 10, ask: ASK, ...(askId === null ? {} : { askId }) } }]
    };
    const omegaDir = fileURLToPath(new URL("../../../.omega/", import.meta.url));
    await mkdir(omegaDir, { recursive: true });
    const dir = await mkdtemp(join(omegaDir, "trace-s45-collect-"));
    const tokenFile = join(dir, "token"); await writeFile(tokenFile, "s45-fixture-bearer-token-0123456789\n");
    const server = createServer((_request, response) => { response.setHeader("content-type", "application/json"); response.end(JSON.stringify(tree)); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      let stdout = "", stderr = "";
      const code = await traceRemoteCommand(["get", "--run", runId, "--tree", "--server", url, "--token-file", tokenFile], {
        stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; }
      });
      expect(code, stderr).toBe(0);
      expect(stdout.split("\n").find((line) => line.startsWith("tool ask_agent")))
        .toBe(`tool ask_agent → travel-desk  ${words} (ask_timeout)  10ms`);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });
});
