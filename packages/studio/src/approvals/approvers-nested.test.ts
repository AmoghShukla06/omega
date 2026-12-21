// Step approvers hold for an approval step inside a subworkflow or a map, at any depth: the gate is lifted onto the parent
// step, and the decision is checked against the embedded step its path names. Studio runs in serve mode, in process, on a
// file-backed dev store, with the headers the authenticated front sets. Scripted workflows (no model).

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  approvalStep,
  createOmega,
  defineWorkflow,
  InMemoryTraceSink,
  inputStep,
  mapStep,
  outputStep,
  subworkflowStep,
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type ApprovalList,
  type ApprovalRecordV1,
  type StudioErrorBody,
} from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { encodeServeAuthUser, type ServeAuthUser } from "../receipts/auth-user.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { stepApproversOf } from "./approvers.js";

const PRESET_DECISION = {
  "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]),
};

const child = defineWorkflow({
  id: "child",
  name: "child",
  steps: [
    inputStep("input"),
    approvalStep("pay", {
      label: "Pay",
      approvalId: "pay",
      reason: "A payment needs a named approver.",
      config: { approvers: ["alice"] },
    }),
    outputStep("done"),
  ],
});
const middle = defineWorkflow({
  id: "middle",
  name: "middle",
  steps: [inputStep("input"), subworkflowStep("inner", child), outputStep("done")],
});
const top = defineWorkflow({
  id: "top",
  name: "top",
  steps: [
    inputStep("input"),
    approvalStep("ship", {
      label: "Ship",
      approvalId: "ship",
      reason: "Shipping needs a named approver.",
      config: { approvers: ["alice"] },
    }),
    outputStep("final"),
  ],
});
const sub = defineWorkflow({
  id: "in-subworkflow",
  name: "in-subworkflow",
  steps: [inputStep("input"), subworkflowStep("sub", child), outputStep("final")],
});
const mapped = defineWorkflow({
  id: "in-map",
  name: "in-map",
  steps: [
    inputStep("input"),
    mapStep("items", child, { inputFrom: "input.items" }),
    outputStep("final"),
  ],
});
const deep = defineWorkflow({
  id: "two-deep",
  name: "two-deep",
  steps: [inputStep("input"), subworkflowStep("outer", middle), outputStep("final")],
});
const app = createOmega({ trace: new InMemoryTraceSink() });
const entry = (definition: typeof top) => ({
  id: definition.workflow.id,
  kind: "workflow" as const,
  label: definition.workflow.id,
  source: { module: `./entries/${definition.workflow.id}.ts`, export: "workflow" },
  body: {
    workflow: definition.workflow,
    agents: [],
    tools: [],
    fixture: { workflow: definition.workflow, app, definition },
  },
});

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

async function serve(): Promise<StudioServerHandle> {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-nested-approvers-"));
  const project: StudioProject = {
    name: "nested-approvers",
    root: dir,
    source: "manifest",
    secretValues: [],
    entries: [top, sub, mapped, deep].map(entry),
  };
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({
    devStore,
    project,
    identity: { mode: "serve", deployment: null, authHandlers: false },
  });
  cleanups.push(async () => {
    await server.close();
    devStore.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return server;
}

function as(actor: string, user: ServeAuthUser): Record<string, string> {
  const encoded = encodeServeAuthUser(user);
  if (!("value" in encoded)) throw new Error(`unencodable user: ${encoded.refused}`);
  return { "x-omega-actor": actor, "x-omega-auth-user": encoded.value };
}
const alice = as("user:alice", { identity: "alice", permissions: [], display: { name: "Alice" } });
const bob = as("user:bob", { identity: "bob", permissions: [], display: { name: "Bob" } });

async function call<T = any>(
  server: StudioServerHandle,
  method: string,
  route: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const response = await fetch(server.url + route, {
    method,
    headers: {
      authorization: `Bearer ${server.token}`,
      ...PRESET_DECISION,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json()) as T };
}

async function waiting(server: StudioServerHandle, entryId: string): Promise<ApprovalRecordV1> {
  const run = await call(
    server,
    "POST",
    "/studio/v1/runs",
    { entry: entryId, input: { items: [{ amount: 5 }], amount: 5 } },
    alice,
  );
  expect(run.status).toBe(200);
  expect(run.body.status).toBe("waiting");
  const list = await call<ApprovalList>(
    server,
    "GET",
    `/studio/v1/approvals?runId=${encodeURIComponent(run.body.id)}`,
    undefined,
    alice,
  );
  expect(list.body.approvals).toHaveLength(1);
  return list.body.approvals[0]!;
}

const notAllowed = (answer: { status: number; body: StudioErrorBody }) => {
  expect(answer.status).toBe(403);
  expect(answer.body.error).toMatchObject({ code: "approval_not_allowed" });
};

describe("step approvers on a gate inside a subworkflow or map (scripted: no model)", () => {
  it.each([["top"], ["in-subworkflow"], ["in-map"], ["two-deep"]])(
    "%s: refuses an unlisted caller on every decision route and admits a listed one",
    async (entryId) => {
      const server = await serve();
      const approval = await waiting(server, entryId);
      expect(approval.whoMayDecide.approvers).toEqual(["alice"]);
      const id = encodeURIComponent(approval.id);
      notAllowed(
        await call(
          server,
          "POST",
          `/studio/v1/approvals/${id}/decide`,
          { decision: "approve" },
          bob,
        ),
      );
      notAllowed(
        await call(
          server,
          "POST",
          `/studio/v1/interrupts/${id}/resolve`,
          { decision: "approve" },
          bob,
        ),
      );
      notAllowed(
        await call(
          server,
          "POST",
          "/studio/v1/interrupts/resolve",
          { resolutions: [{ interruptId: approval.id, decision: "approve" }] },
          bob,
        ),
      );
      expect(
        (
          await call<ApprovalRecordV1>(
            server,
            "GET",
            `/studio/v1/approvals/${id}`,
            undefined,
            alice,
          )
        ).body.status,
      ).toBe("pending");
      const decided = await call(
        server,
        "POST",
        `/studio/v1/approvals/${id}/decide`,
        { decision: "approve" },
        alice,
      );
      expect(decided.status).toBe(200);
    },
    30_000,
  );
});

describe("stepApproversOf with a lifted path", () => {
  it("follows the path to the embedded step, refuses everyone when it leads nowhere, and leaves other gates to the roles check", () => {
    expect(stepApproversOf(mapped.workflow, "items", ["items[0]", "pay"])).toEqual(["alice"]);
    expect(stepApproversOf(deep.workflow, "outer", ["outer", "inner", "pay"])).toEqual(["alice"]);
    expect(stepApproversOf(mapped.workflow, "items")).toBe("invalid");
    expect(stepApproversOf(mapped.workflow, "items", ["items[0]", "missing"])).toBe("invalid");
    expect(stepApproversOf(deep.workflow, "outer", ["other", "inner", "pay"])).toBe("invalid");
    expect(stepApproversOf(undefined, "ship")).toBe("invalid");
    expect(stepApproversOf(mapped.workflow, "items", ["items[0]", "done"])).toBeUndefined();
    expect(stepApproversOf(top.workflow, "ship")).toEqual(["alice"]);
    // A gate outside the declared graph has nothing to check only when no step anywhere names approvers.
    expect(stepApproversOf(top.workflow, "dynamic-instance")).toBe("invalid");
    const plainChild = defineWorkflow({
      id: "plain-child",
      name: "plain-child",
      steps: [inputStep("input"), approvalStep("ok", { approvalId: "ok" }), outputStep("done")],
    });
    const plainParent = defineWorkflow({
      id: "plain",
      name: "plain",
      steps: [inputStep("input"), mapStep("each", plainChild), outputStep("final")],
    });
    expect(stepApproversOf(plainParent.workflow, "dynamic-instance")).toBeUndefined();
    expect(stepApproversOf(plainParent.workflow, "each")).toBeUndefined();
  });
});

describe("step approvers on the run's resume route (scripted: no model)", () => {
  it.each([["top"], ["in-subworkflow"], ["in-map"], ["two-deep"]])(
    "%s: refuses an unlisted caller in every body shape, leaves the run waiting, then admits a listed one",
    async (entryId) => {
      const server = await serve();
      const approval = await waiting(server, entryId);
      const route = `/studio/v1/runs/${encodeURIComponent(approval.runId)}/resume`;
      const view = await call(
        server,
        "GET",
        `/studio/v1/runs/${encodeURIComponent(approval.runId)}`,
        undefined,
        alice,
      );
      const checkpointId: string = view.body.lastCheckpointId;
      const gate = view.body.approvals[0] as { nodeId: string; approvalId: string };
      for (const body of [
        { checkpointId, metadata: { workflowApprovals: { [approval.id]: true } } },
        { checkpointId, approval: { nodeId: gate.nodeId, approved: true } },
        { checkpointId, metadata: { workflowApprovals: { [gate.approvalId]: true } } },
      ]) {
        const answer = await call(server, "POST", route, body, bob);
        expect(answer.status, JSON.stringify(body)).not.toBe(200);
        expect([403, 409, 422], JSON.stringify(answer.body)).toContain(answer.status);
        if (answer.status === 403) notAllowed(answer);
        const still = await call(
          server,
          "GET",
          `/studio/v1/runs/${encodeURIComponent(approval.runId)}`,
          undefined,
          alice,
        );
        expect(still.body.status).toBe("waiting");
        expect(still.body.lastCheckpointId).toBe(checkpointId);
      }
      // The binding spelling is the one every gate takes: it is refused for the approvers, not for its shape.
      notAllowed(
        await call(
          server,
          "POST",
          route,
          { checkpointId, metadata: { workflowApprovals: { [approval.id]: true } } },
          bob,
        ),
      );
      const decided = await call(
        server,
        "POST",
        route,
        { checkpointId, metadata: { workflowApprovals: { [approval.id]: true } } },
        alice,
      );
      expect(decided.status).toBe(200);
      expect(decided.body.status).toBe("succeeded");
    },
    30_000,
  );
});
