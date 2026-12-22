import { PassThrough, Writable } from "node:stream";
import type { RuntimeContext, ToolApprovalRequest } from "@omega/core";
import { expect, it, vi } from "vitest";
import { createCodeWorkerForgedToolApprover } from "./code-worker-forged-tool-approval.js";

const context = { runId: "fixture", traceId: "fixture", sessionId: "fixture", agent: { id: "fixture" } } as RuntimeContext;
function request(toolName: string): ToolApprovalRequest {
  return {
    id: `approval-${toolName}`, toolName, callId: `call-${toolName}`, arguments: {}, reason: "Review a fixture call.",
    annotations: { metadata: { forged: true, codeSha256: "0".repeat(64) } }
  };
}

it.each([["CR", "\r"], ["LF", "\n"]])("accepts a fresh operator answer after each card is displayed (%s)", async (_label, ending) => {
  const stdin = Object.assign(new PassThrough(), { isTTY: true });
  let screen = "";
  const stdout = Object.assign(new Writable({
    write(chunk, _encoding, done) { screen += String(chunk); done(); }
  }), { isTTY: true });
  const { approveTool } = createCodeWorkerForgedToolApprover({ policy: "ask", terminal: { stdin, stdout, answerTimeoutMs: 1_500 } });
  const bodies = vi.fn<(name: string) => void>();
  async function runFixture(name: string) {
    const decision = await approveTool(request(name), context);
    if (decision.approved) bodies(name);
    return decision;
  }
  try {
    for (const name of ["first_fixture", "second_fixture"]) {
      const mark = screen.length;
      const pending = runFixture(name);
      await expect.poll(() => screen.slice(mark)).toContain("Choice: ");
      expect(screen.slice(mark)).toContain(name);
      await new Promise((resolve) => setTimeout(resolve, 200)); // A card takes an answer once the terminal has been quiet.
      stdin.write(`o${ending}`);
      await expect(pending).resolves.toMatchObject({ approved: true });
    }
    expect(bodies.mock.calls).toEqual([["first_fixture"], ["second_fixture"]]);
  } finally {
    stdin.destroy();
    stdout.destroy();
  }
});

it.each([["CR", "\r"], ["LF", "\n"]])("a line written before the second card is displayed does not answer it (%s)", async (_label, ending) => {
  const stdin = Object.assign(new PassThrough(), { isTTY: true });
  let screen = "";
  const stdout = Object.assign(new Writable({
    write(chunk, _encoding, done) { screen += String(chunk); done(); }
  }), { isTTY: true });
  const { approveTool } = createCodeWorkerForgedToolApprover({ policy: "ask", terminal: { stdin, stdout, answerTimeoutMs: 1_000 } });
  const bodies = vi.fn<(name: string) => void>();
  async function runFixture(name: string) {
    const decision = await approveTool(request(name), context);
    if (decision.approved) bodies(name);
    return decision;
  }
  try {
    const first = runFixture("first_fixture");
    await expect.poll(() => screen).toContain("Choice: ");
    await new Promise((resolve) => setTimeout(resolve, 200)); // A card takes an answer once the terminal has been quiet.
    stdin.write(`o${ending}`);
    await expect(first).resolves.toMatchObject({ approved: true });
    // Typed while the first tool runs: the second card has not been displayed yet.
    stdin.write(`o${ending}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const mark = screen.length;
    const second = await runFixture("second_fixture");
    expect(screen.slice(mark)).toContain("second_fixture");
    expect(second.approved).toBe(false);
    expect(bodies.mock.calls).toEqual([["first_fixture"]]);
  } finally {
    stdin.destroy();
    stdout.destroy();
  }
});
