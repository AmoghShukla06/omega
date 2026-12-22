// FilePermissionStore across real OS processes (cap:124).
//
// permissions.test.ts covers the controller and both stores inside one process. These tests start
// several node processes (tsx, against this source) that hold at a barrier and then queue requests on
// one permissions file at the same moment: no write may be lost, identical calls must share one
// request, and approving that request must cover every process's call.

import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { FilePermissionStore, PermissionController } from "./permissions.js";
import type { AgentSpec, RuntimeContext, ToolApprovalRequest, ToolPermissionRequirement } from "./types.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(HERE, "..");
const PERMISSIONS_SOURCE = pathToFileURL(path.join(HERE, "permissions.ts")).href;
const WORKERS = 4;

const agent: AgentSpec = { id: "cross-process-agent", name: "Cross-process agent", instructions: "", model: "permission-test" };

/** A session-scoped permission: an approval grants each asking session. */
const NOTIFY: ToolPermissionRequirement = {
  id: "notify",
  label: "Send notification",
  surface: "notification",
  grants: ["send"],
  scope: "os-user",
  reason: "Notify the user.",
  risk: "medium",
  duration: "session"
};

function contextFor(worker: number, call = 0): RuntimeContext {
  return {
    runId: `run_${worker}_${call}`,
    traceId: `trace_${worker}_${call}`,
    agent,
    sessionId: `session_${worker}`,
    userId: "user_1",
    workspaceId: "workspace_1"
  };
}

function approvalFor(callId: string, args: Record<string, string>): ToolApprovalRequest {
  return {
    id: `approval_${callId}`,
    toolName: "notification_send",
    callId,
    arguments: args,
    reason: "Notification send requires permission.",
    risk: "medium",
    annotations: { permissions: [NOTIFY] }
  };
}

/**
 * Runs WORKERS processes that each queue `calls` requests on `filePath` once released from the barrier.
 * `distinct` gives every call its own arguments (nothing to dedupe); otherwise all calls are identical.
 */
async function queueFromProcesses(filePath: string, calls: number, distinct: boolean): Promise<void> {
  const gate = `${filePath}.gate`;
  const script = [
    `import { existsSync } from "node:fs";`,
    `import { FilePermissionStore, PermissionController } from ${JSON.stringify(PERMISSIONS_SOURCE)};`,
    `const worker = Number(process.env.OMEGA_WORKER);`,
    `const calls = Number(process.env.OMEGA_CALLS);`,
    `const distinct = process.env.OMEGA_DISTINCT === "1";`,
    `const agent = ${JSON.stringify(agent)};`,
    `const controller = new PermissionController(new FilePermissionStore(process.env.OMEGA_FILE));`,
    `console.log("READY");`,
    `while (!existsSync(process.env.OMEGA_GATE)) await new Promise((resolve) => setTimeout(resolve, 2));`,
    `await Promise.all(Array.from({ length: calls }, (_, call) => controller.requestFromToolApproval(`,
    `  { id: "a", toolName: "notification_send", callId: "call_" + worker + "_" + call,`,
    `    arguments: distinct ? { title: "w" + worker + "c" + call } : { title: "same" },`,
    `    reason: "Notification send requires permission.", risk: "medium",`,
    `    annotations: { permissions: [${JSON.stringify(NOTIFY)}] } },`,
    `  { runId: "run_" + worker + "_" + call, traceId: "trace_" + worker + "_" + call, agent,`,
    `    sessionId: "session_" + worker, userId: "user_1", workspaceId: "workspace_1" })));`,
    `console.log("DONE");`
  ].join("\n");
  const children = Array.from({ length: WORKERS }, (_, worker) =>
    spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: PACKAGE_ROOT,
      env: {
        ...process.env,
        OMEGA_WORKER: String(worker),
        OMEGA_CALLS: String(calls),
        OMEGA_DISTINCT: distinct ? "1" : "0",
        OMEGA_FILE: filePath,
        OMEGA_GATE: gate
      },
      stdio: ["ignore", "pipe", "pipe"]
    })
  );
  const outs = children.map(() => "");
  const errs = children.map(() => "");
  children.forEach((child, index) => {
    child.stdout.on("data", (chunk) => (outs[index] += String(chunk)));
    child.stderr.on("data", (chunk) => (errs[index] += String(chunk)));
  });
  const exits = children.map((child) => new Promise<number>((resolve) => child.on("close", (code) => resolve(code ?? -1))));
  const deadline = Date.now() + 90_000;
  while (!outs.every((out) => out.includes("READY"))) {
    if (Date.now() > deadline) {
      children.forEach((child) => child.kill("SIGKILL"));
      throw new Error(`children never reached the barrier. stderr: ${JSON.stringify(errs)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  writeFileSync(gate, "go\n");
  const codes = await Promise.all(exits);
  expect(codes, `stderr: ${JSON.stringify(errs)}`).toEqual(codes.map(() => 0));
  expect(outs.every((out) => out.includes("DONE"))).toBe(true);
}

describe("FilePermissionStore shared by several processes", () => {
  it(
    "loses no request when processes queue distinct calls on one file at once",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-permissions-processes-"));
      try {
        const filePath = path.join(dir, "permissions.json");
        await queueFromProcesses(filePath, 6, true);
        expect(await new FilePermissionStore(filePath).listRequests()).toHaveLength(WORKERS * 6);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    180_000
  );

  it(
    "folds identical calls from every process into one request, whose approval covers each caller",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-permissions-processes-"));
      try {
        const filePath = path.join(dir, "permissions.json");
        await queueFromProcesses(filePath, 2, false);
        const requests = await new FilePermissionStore(filePath).listRequests();
        expect(requests).toHaveLength(1);
        const request = requests[0]!;
        // The request's own call plus every other call, each once.
        expect(1 + (request.callers?.length ?? 0)).toBe(WORKERS * 2);

        const controller = new PermissionController(new FilePermissionStore(filePath));
        const { grants } = await controller.approve(request.id);
        // Session-scoped permission: one grant per process's session.
        expect(new Set(grants.map((grant) => grant.sessionId)).size).toBe(WORKERS);
        for (let worker = 0; worker < WORKERS; worker += 1) {
          const grant = await controller.activeGrantForToolApproval(approvalFor(`call_${worker}_1`, { title: "same" }), contextFor(worker, 1));
          expect(grant, `worker ${worker}`).toBeDefined();
        }
        // A session that never asked is not covered.
        expect(
          await controller.activeGrantForToolApproval(approvalFor("call_x", { title: "same" }), { ...contextFor(99), sessionId: "session_other" })
        ).toBeUndefined();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    180_000
  );

  it(
    "allows exactly one process to consume a per-call grant when several processes race on it",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-permissions-consume-"));
      try {
        const filePath = path.join(dir, "permissions.json");
        const gate = `${filePath}.gate`;
        const store = new FilePermissionStore(filePath);
        const controller = new PermissionController(store);
        const oneShot: ToolPermissionRequirement = { ...NOTIFY, duration: "per-call" };
        const req = await controller.requestFromToolApproval(
          {
            id: "approval_once",
            toolName: "notification_send",
            callId: "call_once",
            arguments: { title: "once" },
            reason: "One-shot send requires permission.",
            risk: "high",
            annotations: { permissions: [oneShot] }
          },
          contextFor(0, 0),
          { omegaRunMcpReview: true }
        );
        const { grants } = await controller.approve(req.id, { reviewerId: "reviewer" });
        expect(grants).toHaveLength(1);
        expect(grants[0]?.duration).toBe("per-call");

        const script = [
          `import { existsSync } from "node:fs";`,
          `import { FilePermissionStore } from ${JSON.stringify(PERMISSIONS_SOURCE)};`,
          `const store = new FilePermissionStore(process.env.OMEGA_FILE);`,
          `console.log("READY");`,
          `while (!existsSync(process.env.OMEGA_GATE)) await new Promise((resolve) => setTimeout(resolve, 2));`,
          `const consumed = await store.consumePerCallGrant({`,
          `  toolName: "notification_send",`,
          `  agentId: "cross-process-agent",`,
          `  arguments: { title: "once" },`,
          `  userId: "user_1",`,
          `  workspaceId: "workspace_1",`,
          `  reason: "Consumed in race test.",`,
          `  match: (_grant, request) => request?.metadata?.omegaRunMcpReview === true`,
          `});`,
          `console.log(consumed ? "CONSUMED:" + consumed.id : "DENIED");`
        ].join("\n");

        const children = Array.from({ length: WORKERS }, () =>
          spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
            cwd: PACKAGE_ROOT,
            env: { ...process.env, OMEGA_FILE: filePath, OMEGA_GATE: gate },
            stdio: ["ignore", "pipe", "pipe"]
          })
        );
        const outs = children.map(() => "");
        const errs = children.map(() => "");
        children.forEach((child, index) => {
          child.stdout.on("data", (chunk) => (outs[index] += String(chunk)));
          child.stderr.on("data", (chunk) => (errs[index] += String(chunk)));
        });
        const exits = children.map((child) => new Promise<number>((resolve) => child.on("close", (code) => resolve(code ?? -1))));
        const deadline = Date.now() + 90_000;
        while (!outs.every((out) => out.includes("READY"))) {
          if (Date.now() > deadline) {
            children.forEach((child) => child.kill("SIGKILL"));
            throw new Error(`children never reached the barrier. stderr: ${JSON.stringify(errs)}`);
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        writeFileSync(gate, "go\n");
        const codes = await Promise.all(exits);
        expect(codes, `stderr: ${JSON.stringify(errs)}`).toEqual(codes.map(() => 0));
        const consumedLines = outs.filter((out) => out.includes(`CONSUMED:${grants[0]!.id}`));
        const deniedLines = outs.filter((out) => out.includes("DENIED"));
        expect(consumedLines).toHaveLength(1);
        expect(deniedLines).toHaveLength(WORKERS - 1);

        const storedGrants = await new FilePermissionStore(filePath).listGrants();
        expect(storedGrants).toHaveLength(1);
        expect(storedGrants[0]?.status).toBe("revoked");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    180_000
  );
});
