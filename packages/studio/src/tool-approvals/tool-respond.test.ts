// a tool call waiting for approval takes `respond` over POST /studio/v1/interrupts/{id}/resolve. The call does
// not run, the model reads the instruction as the call's result, and Core is told who decided (the receipt
// actor). An approve with edits also records the actor; a plain approve or reject keeps Core's reviewer `local`.
// Function model (support-tools fixture), file-backed dev store, real routes; no network.

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolApprovalDecision, ToolApprovalHandler } from "@omega/core";
import { withStudioToken, type StudioErrorBody, type StudioInterrupt, type StudioInterruptResolved } from "@omega/studio-protocol";
import { app as supportApp, OUTBOX_ENV, workflow as supportTools, WRITES_LOG } from "../../fixtures/studio-fixture/entries/support-tools.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioApproveTool } from "./attempt-scope.js";

const TOKEN = "studio_unit_test_token_00000000000000000000";
const ACTOR = "user:ana";
const NOTE = { note: "Customer asked for a refund.", file: "ticket-42.txt" };
const RESPONSE = "Do not write the file; tell the desk a manager reviews refunds.";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

interface Started { server: StudioServerHandle; outbox: string; decisions: ToolApprovalDecision[]; fetch: typeof globalThis.fetch }

/** `actor`: a serve-mode server that reads the front proxy's actor header (as omega serve does); else omega dev's `local`. */
async function start(actor?: string, allowedDecisions?: readonly string[]): Promise<Started> {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-respond-"));
  const outbox = path.join(dir, "outbox");
  const previous = process.env[OUTBOX_ENV];
  process.env[OUTBOX_ENV] = outbox;
  // What Core is handed: Studio's own approveTool, recorded.
  const decisions: ToolApprovalDecision[] = [];
  const approveTool: ToolApprovalHandler = async (request, context) => {
    // a tool approval policy that lists allowedDecisions, as Studio's approveTool reads it off the request.
    const asked = allowedDecisions === undefined ? request
      : { ...request, annotations: { ...request.annotations, approval: { mode: "always" as const, allowedDecisions: allowedDecisions as never } } };
    const decision = await studioApproveTool(asked, context);
    decisions.push(decision);
    return decision;
  };
  const app = supportApp({ approveTool });
  const project: StudioProject = {
    name: "respond-unit", root: process.cwd(), source: "manifest", secretValues: [],
    entries: [{
      id: "support-tools", kind: "workflow", label: "Support tools", source: { module: "./entries/support-tools.ts", export: "workflow" },
      body: { workflow: supportTools.workflow, agents: [], tools: [], fixture: { workflow: supportTools.workflow, app, definition: supportTools } }
    }]
  };
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = actor === undefined ? await startStudioServer({ token: TOKEN, project, devStore })
    : await startStudioServer({ project, devStore, identity: { mode: "serve", deployment: { name: "dep-a", revision: 1 }, authHandlers: false } });
  cleanups.push(async () => {
    await server.close(); devStore.close(); rmSync(dir, { recursive: true, force: true });
    if (previous === undefined) delete process.env[OUTBOX_ENV]; else process.env[OUTBOX_ENV] = previous;
  });
  const token = actor === undefined ? TOKEN : server.token!;
  const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(token, {
    ...init, headers: { ...(init?.headers as Record<string, string> | undefined), ...(actor === undefined ? {} : { "x-omega-actor": actor, "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) }) }
  }));
  return { server, outbox, decisions, fetch };
}

async function call<T = any>({ server, fetch }: Started, method: string, route: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(server.url + route, {
    method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { status: response.status, body: await response.json() as T };
}

async function poll<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}: ${JSON.stringify(value).slice(0, 400)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function waitingCall(server: Started): Promise<{ runId: string; interrupt: StudioInterrupt }> {
  const started = await call(server, "POST", "/studio/v1/runs", { entry: "support-tools", input: NOTE }, { prefer: "respond-async" });
  expect(started.status).toBe(202);
  const runId = started.body.id as string;
  const list = await poll(() => call(server, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`),
    (answer) => answer.body.interrupts.length > 0, "the write_file approval");
  return { runId, interrupt: list.body.interrupts[0] };
}

const resolve = <T = StudioInterruptResolved>(server: Started, id: string, body: unknown) =>
  call<T>(server, "POST", `/studio/v1/interrupts/${encodeURIComponent(id)}/resolve`, body);

const writes = (outbox: string) => existsSync(path.join(outbox, WRITES_LOG))
  ? readFileSync(path.join(outbox, WRITES_LOG), "utf8").split("\n").filter(Boolean) : [];


const assistOutput = (decided: { body: StudioInterruptResolved }) =>
  JSON.stringify(decided.body.run.steps.find((step: { nodeId: string }) => step.nodeId === "assist"));

describe("tool call respond over the interrupts route (function model)", () => {
  it("respond: 200, nothing is written, Core gets the instruction from the deciding actor, the model reads it as the call's result", async () => {
    const studio = await start(ACTOR);
    const { interrupt } = await waitingCall(studio);
    expect(interrupt.decisions).toEqual(["approve", "edit", "reject", "respond"]);
    const decided = await resolve(studio, interrupt.id, { decision: "respond", response: `  ${RESPONSE}  ` });
    expect(decided.status).toBe(200);
    expect(decided.body.run.status).toBe("succeeded");
    expect(existsSync(path.join(studio.outbox, NOTE.file))).toBe(false);
    expect(writes(studio.outbox)).toEqual([]);
    expect(decided.body.receipt).toMatchObject({ actor: ACTOR, action: "interrupt.resolve", summary: "Declined write_file with an instruction" });
    expect(decided.body.receipt.detail).toMatchObject({ kind: "tool", decision: "respond", response: RESPONSE, deliveredAs: "tool_result" });
    expect(decided.body.interrupt).toMatchObject({ status: "resolved", resolution: { decision: "respond", response: RESPONSE, reason: null, actor: ACTOR } });
    expect(studio.decisions).toEqual([{ approved: false, response: RESPONSE, reviewerId: ACTOR }]);
    // The fixture's model echoes the tool message it was given: Core's responded tool result.
    const output = assistOutput(decided);
    expect(output).toContain("responded");
    expect(output).toContain("a manager reviews refunds");
    // The trace and the call rows name the decline; the reviewer's text reaches the model only.
    const runId = decided.body.run.id;
    for (const route of [`/studio/v1/runs/${runId}/trace`, `/studio/v1/runs/${runId}/trace-tree`]) {
      const traced = await call(studio, "GET", route);
      expect(traced.status).toBe(200);
      expect(errorTexts(traced.body).filter((error) => error.includes("a manager reviews refunds"))).toEqual([]);
    }
  });

  it("refuses a blank response, a response on approve, and respond with edits (422); the call still waits", async () => {
    const studio = await start();
    const { interrupt } = await waitingCall(studio);
    for (const body of [
      { decision: "respond" }, { decision: "respond", response: "  " },
      { decision: "approve", response: RESPONSE },
      { decision: "respond", response: RESPONSE, edits: { path: NOTE.file, content: "x" } }
    ]) {
      const refused = await resolve<StudioErrorBody>(studio, interrupt.id, body);
      expect(refused.status).toBe(422);
      expect(refused.body.error.code).toBe("invalid_decision");
    }
    expect(writes(studio.outbox)).toEqual([]);
    expect((await call(studio, "GET", "/studio/v1/interrupts")).body.pending).toBe(1);
    expect((await resolve(studio, interrupt.id, { decision: "reject", reason: "No" })).status).toBe(200);
  });

  it("approve with edits hands Core the deciding actor as its reviewer", async () => {
    const studio = await start(ACTOR);
    const { interrupt } = await waitingCall(studio);
    const edited = { path: NOTE.file, content: "Edited by a person." };
    const decided = await resolve(studio, interrupt.id, { decision: "approve", edits: edited });
    expect(decided.status).toBe(200);
    expect(writes(studio.outbox)).toEqual([NOTE.file]);
    expect(studio.decisions).toEqual([{ approved: true, reviewerId: ACTOR, arguments: edited }]);
  });

  it("regression: a plain approve and a reject keep Core's reviewer local (with any actor) and their receipt detail", async () => {
    for (const [body, decision] of [
      [{ decision: "approve" }, { approved: true, reviewerId: "local" }],
      [{ decision: "reject", reason: "Refunds need a manager" }, { approved: false, reason: "Refunds need a manager", reviewerId: "local" }]
    ] as const) {
      for (const actor of [undefined, ACTOR]) {
        const studio = await start(actor);
        const { interrupt } = await waitingCall(studio);
        const decided = await resolve(studio, interrupt.id, body);
        expect(decided.status).toBe(200);
        expect(studio.decisions).toEqual([decision]);
        const reason = decision.approved ? null : "Refunds need a manager";
        expect(decided.body.receipt.detail).toEqual({
          kind: "tool", nodeId: "assist", key: interrupt.key, decision: body.decision, reason, answer: null, checkpointId: interrupt.checkpointId
        });
        expect(decided.body.interrupt.resolution).toEqual({
          decision: body.decision, reason, answer: null, actor: actor ?? "local", resolvedAt: decided.body.receipt.at, receiptId: decided.body.receipt.id
        });
      }
    }
  }, 60_000);

  it("publishes only the tool policy's explicit decisions", async () => {
    const listed = ["reject", "edit", "approve"] as const;
    const studio = await start(undefined, listed);
    const { interrupt } = await waitingCall(studio);
    expect(interrupt.allowedDecisions).toEqual(listed);
    expect(interrupt.decisions).toEqual(listed);
  });

  it("refuses a disallowed edit before validating the tool schema and a disallowed respond before checking its instruction", async () => {
    const studio = await start(undefined, ["approve", "reject"]);
    const { interrupt } = await waitingCall(studio);
    for (const [body, kind] of [
      [{ decision: "approve", edits: { path: 1, content: "Edited." } }, "edit"],
      [{ decision: "respond", response: "  " }, "respond"]
    ] as const) {
      const refused = await resolve<StudioErrorBody>(studio, interrupt.id, body);
      expect(refused.status).toBe(422);
      expect(refused.body.error).toMatchObject({
        code: "invalid_decision", message: expect.stringContaining(`The ${kind} decision is not allowed`),
        details: { allowed: ["approve", "reject"] }
      });
    }
    expect(studio.decisions).toEqual([]);
  });

  it("a tool whose allowedDecisions lacks reject lists no respond and refuses one (422) before anything is recorded", async () => {
    const studio = await start(undefined, ["approve"]);
    const { runId, interrupt } = await waitingCall(studio);
    expect(interrupt.decisions).toEqual(["approve"]);
    const respond = await resolve<StudioErrorBody>(studio, interrupt.id, { decision: "respond", response: RESPONSE });
    expect(respond.status).toBe(422);
    expect(respond.body.error).toMatchObject({ code: "invalid_decision", details: { field: "decision", allowed: ["approve"] } });
    const edit = await resolve<StudioErrorBody>(studio, interrupt.id, { decision: "approve", edits: { path: NOTE.file, content: "Edited." } });
    expect(edit.status).toBe(422);
    expect(edit.body.error).toMatchObject({ code: "invalid_decision", details: { field: "edits", allowed: ["approve"] } });
    expect(writes(studio.outbox)).toEqual([]);
    expect(studio.decisions).toEqual([]);
    expect((await call(studio, "GET", "/studio/v1/interrupts")).body.pending).toBe(1);
    const receipts = await call<{ receipts: Array<{ action: string }> }>(studio, "GET", `/studio/v1/receipts?runId=${encodeURIComponent(runId)}`);
    expect(receipts.body.receipts.filter((item) => item.action === "interrupt.resolve")).toEqual([]);
    const approved = await resolve(studio, interrupt.id, { decision: "approve" });
    expect(approved.status).toBe(200);
    expect(approved.body.run.status).toBe("succeeded");
  });
});

/** Every string an `error` field holds anywhere in `value`, and every span `detail` string. */
function errorTexts(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) { for (const item of value) errorTexts(item, out); return out; }
  if (value === null || typeof value !== "object") return out;
  for (const [key, item] of Object.entries(value)) {
    if ((key === "error" || key === "detail") && typeof item === "string") out.push(item);
    else errorTexts(item, out);
  }
  return out;
}
