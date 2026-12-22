import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FilePermissionStore,
  InMemoryPermissionStore,
  OmegaRuntime,
  PermissionController,
  ProviderRegistry,
  ToolRegistry,
  createCorePersonalTools,
  createPermissionApprovalHandler,
  createPermissionGuardedTool,
  defineTool,
  summarizePermissionRequest,
  type AgentSpec,
  type ModelProvider,
  type RuntimeContext,
  type ToolApprovalRequest,
  type ToolExecutionContext,
  type ToolPermissionRequirement
} from "./index.js";

const agent: AgentSpec = {
  id: "permissioned-agent",
  name: "Permissioned Agent",
  instructions: "Use tools only after permission.",
  model: "permission-test",
  tools: ["terminal_exec"],
  sandbox: {
    mode: "local",
    root: "."
  }
};

const sessionPermission: ToolPermissionRequirement = {
  id: "notification.send",
  label: "Send notification",
  surface: "notification",
  grants: ["send"],
  scope: "os-user",
  reason: "Notify the user.",
  risk: "medium",
  duration: "session"
};

const perCallPermission: ToolPermissionRequirement = {
  id: "desktop.control",
  label: "Control desktop",
  surface: "desktop",
  grants: ["control"],
  scope: "os-user",
  reason: "Click inside the approved desktop surface.",
  risk: "critical",
  duration: "per-call"
};

const context: RuntimeContext = {
  runId: "run_1",
  traceId: "trace_1",
  agent,
  sessionId: "session_1",
  userId: "user_1",
  workspaceId: "workspace_1"
};

function approvalRequest(callId = "call_1"): ToolApprovalRequest {
  return {
    id: `approval_${callId}`,
    toolName: "notification_send",
    callId,
    arguments: { title: "Omega", body: "Need attention" },
    reason: "Notification send requires permission.",
    risk: "medium",
    annotations: {
      title: "Send notification",
      risk: "medium",
      permissions: [sessionPermission],
      evidence: { required: true, kinds: ["argument_keys", "permission_decision"] },
      approval: { mode: "always" }
    }
  };
}

/** The same call, gated by one permission of this duration (its own id, so durations never share a grant). */
function withPermission(approval: ToolApprovalRequest, duration: ToolPermissionRequirement["duration"]): ToolApprovalRequest {
  return {
    ...approval,
    annotations: { ...approval.annotations, permissions: [{ ...sessionPermission, id: `notification.${duration}`, duration }] }
  };
}

describe("permission runtime", () => {
  it("queues approval-required personal tool calls and fails closed with request evidence", async () => {
    const store = new InMemoryPermissionStore();
    const controller = new PermissionController(store);
    const provider: ModelProvider = {
      id: "permission-test",
      supports: ["text"],
      async generate(request) {
        const toolSeen = request.messages.some((message) => message.role === "tool");
        return toolSeen
          ? { content: "done" }
          : {
              content: "I need a terminal command.",
              toolCalls: [{ id: "terminal_call", name: "terminal_exec", arguments: { command: "echo", args: ["omega"] } }]
            };
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: createCorePersonalTools().reduce((registry, tool) => registry.register(tool), new ToolRegistry()),
      approveTool: createPermissionApprovalHandler(controller),
      maxTurns: 2
    });

    const output = await runtime.run(agent, { input: "run echo", sessionId: "session_1", userId: "user_1", workspaceId: "workspace_1" });
    const queued = await store.listRequests({ status: "pending" });

    expect(output.toolResults).toHaveLength(1);
    expect(output.toolResults[0]).toMatchObject({
      name: "terminal_exec",
      ok: false,
      metadata: {
        approval: {
          required: true,
          approved: false
        }
      }
    });
    expect(output.toolResults[0]!.metadata?.approval).toMatchObject({
      metadata: expect.objectContaining({ permissionRequestId: queued[0]!.id })
    });
    expect(queued[0]).toMatchObject({
      toolName: "terminal_exec",
      callId: "terminal_call",
      runId: output.id,
      sessionId: "session_1",
      userId: "user_1",
      workspaceId: "workspace_1",
      permissions: [expect.objectContaining({ id: "terminal.execute", duration: "per-call" })],
      argumentKeys: ["command", "args"]
    });
  });

  it("turns approved session permission requests into reusable scoped grants", async () => {
    const store = new InMemoryPermissionStore();
    const controller = new PermissionController(store);
    const request = await controller.requestFromToolApproval(approvalRequest(), context, { source: "test" });
    const decision = await controller.approve(request.id, { reviewerId: "tomasz", reason: "Looks safe for this session." });
    const grant = decision.grants[0]!;

    const sameSession = await controller.activeGrantForToolApproval(approvalRequest("call_2"), context);
    const differentSession = await controller.activeGrantForToolApproval(approvalRequest("call_3"), { ...context, sessionId: "session_2" });

    expect(decision.request).toMatchObject({ status: "approved", reviewerId: "tomasz" });
    expect(grant).toMatchObject({ status: "active", duration: "session", sessionId: "session_1" });
    expect(sameSession?.id).toBe(grant.id);
    expect(differentSession).toBeUndefined();
  });

  it("refuses an expiresAt that is not a readable date and leaves the request pending", async () => {
    const store = new InMemoryPermissionStore();
    const controller = new PermissionController(store);
    const request = await controller.requestFromToolApproval(approvalRequest(), context, { source: "test" });

    await expect(controller.approve(request.id, { expiresAt: "tomorrow" })).rejects.toThrow(/not a readable date/);
    expect((await store.listRequests({}))[0]).toMatchObject({ id: request.id, status: "pending" });
    expect(await store.listGrants({})).toEqual([]);

    const decision = await controller.approve(request.id, { expiresAt: "2999-01-01T00:00:00Z" });
    expect(decision.grants[0]).toMatchObject({ status: "active", expiresAt: "2999-01-01T00:00:00Z" });
  });

  it("persists permission requests and grants for local personal gateways", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-permissions-"));
    const storePath = path.join(dir, "permissions.json");
    try {
      const first = new PermissionController(new FilePermissionStore(storePath));
      const request = await first.requestFromToolApproval(approvalRequest(), context);
      await first.approve(request.id, { reviewerId: "operator" });

      const second = new PermissionController(new FilePermissionStore(storePath));
      const requests = await second.store.listRequests();
      const grants = await second.store.listGrants({ status: "active" });
      const active = await second.activeGrantForToolApproval(approvalRequest("call_4"), context);

      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ id: request.id, status: "approved" });
      expect(grants).toHaveLength(1);
      expect(active?.id).toBe(grants[0]!.id);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces permission grants inside direct adapter tool execution", async () => {
    const store = new InMemoryPermissionStore();
    const controller = new PermissionController(store);
    let executed = 0;
    const guarded = createPermissionGuardedTool(
      defineTool({
        name: "notification_send",
        description: "Send a local notification.",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string" },
            body: { type: "string" },
            callId: { type: "string" }
          },
          required: ["title", "body"],
          additionalProperties: false
        },
        annotations: approvalRequest().annotations,
        execute(input) {
          executed += 1;
          return {
            sent: true,
            title: String(input.title)
          };
        }
      }),
      controller,
      {
        mode: "all-permissions",
        metadata: { source: "adapter-test" }
      }
    );
    const input = { title: "Omega", body: "Need attention", callId: "adapter_call_1" };

    await expect(guarded.execute(input, toolExecutionContext())).rejects.toMatchObject({
      name: "ToolPermissionRequiredError"
    });
    const queued = await store.listRequests({ status: "pending" });
    expect(executed).toBe(0);
    expect(queued[0]).toMatchObject({
      toolName: "notification_send",
      callId: "adapter_call_1",
      argumentKeys: ["title", "body"],
      permissions: [expect.objectContaining({ id: "notification.send" })],
      metadata: {
        source: "adapter-test",
        permissionGuard: true
      }
    });

    await controller.approve(queued[0]!.id, { reviewerId: "operator", reason: "Allow session notifications." });
    await expect(guarded.execute(input, toolExecutionContext())).resolves.toMatchObject({
      sent: true,
      title: "Omega"
    });
    expect(executed).toBe(1);
  });

  it("derives stable adapter call ids so per-call grants can be retried after approval", async () => {
    const store = new InMemoryPermissionStore();
    const controller = new PermissionController(store);
    let executed = 0;
    const guarded = createPermissionGuardedTool(
      defineTool({
        name: "desktop_click",
        description: "Click the desktop.",
        inputSchema: {
          type: "object",
          properties: {
            x: { type: "number" },
            y: { type: "number" }
          },
          required: ["x", "y"],
          additionalProperties: false
        },
        annotations: {
          title: "Desktop click",
          risk: "critical",
          permissions: [perCallPermission],
          approval: { mode: "always", reason: "Desktop control requires user approval." }
        },
        execute(input) {
          executed += 1;
          return { clicked: true, x: input.x, y: input.y };
        }
      }),
      controller,
      { mode: "all-permissions" }
    );

    await expect(guarded.execute({ x: 10, y: 20 }, toolExecutionContext())).rejects.toMatchObject({
      name: "ToolPermissionRequiredError"
    });
    const queued = await store.listRequests({ status: "pending", toolName: "desktop_click" });
    expect(queued[0]?.callId).toMatch(/^perm_call_/);

    await controller.approve(queued[0]!.id, { reviewerId: "operator" });
    await expect(guarded.execute({ x: 10, y: 20 }, toolExecutionContext())).resolves.toMatchObject({ clicked: true });
    await expect(guarded.execute({ x: 11, y: 20 }, toolExecutionContext())).rejects.toMatchObject({
      name: "ToolPermissionRequiredError"
    });

    expect(executed).toBe(1);
  });
});

describe("permission request queue (doc:447, doc:448, doc:450)", () => {
  it("reuses one pending request when another run in the same session hits the same session-scoped call", async () => {
    const store = new InMemoryPermissionStore();
    const controller = new PermissionController(store);
    const first = await controller.requestFromToolApproval(approvalRequest("call_1"), context);
    const second = await controller.requestFromToolApproval(approvalRequest("call_9"), { ...context, runId: "run_2" });
    const reordered = await controller.requestFromToolApproval(
      { ...approvalRequest("call_8"), arguments: { body: "Need attention", title: "Omega" } },
      { ...context, runId: "run_3" }
    );
    expect(second.id).toBe(first.id);
    expect(reordered.id).toBe(first.id);
    expect(await store.listRequests({ status: "pending" })).toHaveLength(1);
  });

  it("approving a request shared by two runs lets both runs' retries through", async () => {
    for (const duration of ["until-revoked", "session"] as const) {
      const controller = new PermissionController(new InMemoryPermissionStore());
      const tool = defineTool({
        name: "deploy",
        description: "Deploy a release.",
        inputSchema: { type: "object" },
        annotations: { risk: "high", permissions: [{ ...perCallPermission, id: "deploy", duration }] },
        execute: async () => "deployed"
      });
      const guarded = createPermissionGuardedTool(tool, controller);
      const runOne = { ...toolExecutionContext(), runId: "run_1" };
      const runTwo = { ...toolExecutionContext(), runId: "run_2", ...(duration === "until-revoked" ? { sessionId: "session_2" } : {}) };
      const first = await guarded.execute({ env: "prod" }, runOne).catch((error: { request: { id: string } }) => error.request.id);
      const second = await guarded.execute({ env: "prod" }, runTwo).catch((error: { request: { id: string } }) => error.request.id);
      expect(second, duration).toBe(first);

      await controller.approve(String(second), { reviewerId: "reviewer" });
      await expect(guarded.execute({ env: "prod" }, runTwo), duration).resolves.toBe("deployed");
      await expect(guarded.execute({ env: "prod" }, runOne), duration).resolves.toBe("deployed");
    }
  });

  it("keeps separate requests for different arguments, agents, users or workspaces", async () => {
    const store = new InMemoryPermissionStore();
    const controller = new PermissionController(store);
    await controller.requestFromToolApproval(approvalRequest(), context);
    await controller.requestFromToolApproval({ ...approvalRequest(), arguments: { title: "Other", body: "x" } }, { ...context, runId: "run_2" });
    await controller.requestFromToolApproval(approvalRequest(), { ...context, runId: "run_3", agent: { ...agent, id: "other-agent" } });
    await controller.requestFromToolApproval(approvalRequest(), { ...context, runId: "run_4", userId: "user_2" });
    await controller.requestFromToolApproval(approvalRequest(), { ...context, runId: "run_5", workspaceId: "workspace_2" });
    expect(await store.listRequests({ status: "pending" })).toHaveLength(5);
  });

  it("does not stamp an expiresAt on a queued request: expiry counts from requestedAt", async () => {
    const controller = new PermissionController(new InMemoryPermissionStore());
    const request = await controller.requestFromToolApproval(approvalRequest(), context);
    expect(request.expiresAt).toBeUndefined();
  });

  it("deciding a request that waited past the default expiry says it expired, not that it was resolved", async () => {
    const store = new InMemoryPermissionStore();
    const controller = new PermissionController(store);
    const request = await controller.requestFromToolApproval(approvalRequest(), context);
    const old = new Date(Date.now() - 8 * 86_400_000).toISOString();
    await store.updateRequest(request.id, { requestedAt: old } as never);
    await expect(controller.approve(request.id)).rejects.toThrow(/expired/);
    await expect(controller.reject(request.id)).rejects.toThrow(/expired.*queue the call again/);
    expect((await store.listRequests({ status: "expired" })).map((item) => item.id)).toEqual([request.id]);
  });

  it("a call asked again after its request expired queues a new request, and the old id cannot be approved", async () => {
    const store = new InMemoryPermissionStore();
    const controller = new PermissionController(store);
    const first = await controller.requestFromToolApproval(approvalRequest(), context);
    await store.updateRequest(first.id, { requestedAt: new Date(Date.now() - 8 * 86_400_000).toISOString() } as never);
    const again = await controller.requestFromToolApproval(approvalRequest(), context);
    expect(again.id).not.toBe(first.id);
    expect(again.status).toBe("pending");
    await expect(controller.approve(first.id)).rejects.toThrow(/expired/);
    await expect(controller.approve(again.id)).resolves.toMatchObject({ request: { status: "approved" } });
  });

  it("requestTtlMs: Infinity keeps a request pending however long it waited", async () => {
    const store = new InMemoryPermissionStore();
    const controller = new PermissionController(store, { requestTtlMs: Number.POSITIVE_INFINITY });
    const request = await controller.requestFromToolApproval(approvalRequest(), context);
    await store.updateRequest(request.id, { requestedAt: new Date(Date.now() - 400 * 86_400_000).toISOString() } as never);
    await expect(controller.approve(request.id)).resolves.toMatchObject({ request: { status: "approved" } });
  });

  it("FilePermissionStore: two stores on one file do not lose each other's writes", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-permissions-race-"));
    const storePath = path.join(dir, "permissions.json");
    try {
      const stores = Array.from({ length: 6 }, () => new PermissionController(new FilePermissionStore(storePath)));
      await Promise.all(stores.map((controller, index) =>
        controller.requestFromToolApproval({ ...approvalRequest(`call_${index}`), arguments: { title: `t${index}`, body: "b" } }, context)
      ));
      expect(await new FilePermissionStore(storePath).listRequests()).toHaveLength(6);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

});

function toolExecutionContext(): ToolExecutionContext {
  return {
    ...context,
    sandbox: {
      mode: "local",
      async run() {
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
      async readFile() {
        return "";
      },
      async writeFile() {
        return undefined;
      },
      async listFiles() {
        return [];
      }
    },
    remember: async (record) => ({
      id: "memory_permission_test",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...record
    }),
    learn: async () => undefined
  };
}

describe("permission store gaps (cap:124)", () => {
  it.each(["per-call", "workflow", "session", "until-revoked"] as const)("approves every deduplicated caller within its %s scope", async (duration) => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-permissions-callers-"));
    try {
      const filePath = path.join(dir, "permissions.json");
      const controller = new PermissionController(new FilePermissionStore(filePath));
      const approval = { ...approvalRequest("first"), annotations: { permissions: [{ ...sessionPermission, duration }] } };
      const later = { ...context, runId: "run_2", sessionId: "session_2", traceId: "trace_2" };
      const request = await controller.requestFromToolApproval(approval, context);
      expect((await controller.requestFromToolApproval({ ...approval, callId: "later" }, later)).id).toBe(request.id);
      const reopened = new PermissionController(new FilePermissionStore(filePath));
      await reopened.approve(request.id);
      expect(await reopened.activeGrantForToolApproval({ ...approval, callId: "later" }, later)).toBeDefined();
      expect(await reopened.activeGrantForToolApproval(approval, context)).toBeDefined();
      if (duration !== "until-revoked") {
        expect(await reopened.activeGrantForToolApproval({ ...approval, callId: "stranger" }, { ...later, runId: "run_3", sessionId: "session_3" })).toBeUndefined();
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("summarizes a folded request with every caller, so a reviewer sees all the runs an approval covers", async () => {
    const controller = new PermissionController(new InMemoryPermissionStore());
    const later = { ...context, runId: "run_2", sessionId: "session_2", traceId: "trace_2" };
    const request = await controller.requestFromToolApproval(approvalRequest("first"), context);
    expect(summarizePermissionRequest(request)).toMatchObject({ runId: context.runId, callers: [] });
    await controller.requestFromToolApproval(approvalRequest("later"), later);
    const folded = (await controller.store.getRequest(request.id))!;
    expect(summarizePermissionRequest(folded)).toMatchObject({
      runId: context.runId,
      sessionId: context.sessionId,
      callId: "first",
      callers: [{ runId: "run_2", sessionId: "session_2", traceId: "trace_2", callId: "later", requestedAt: expect.any(String) }]
    });
  });

  it("atomically deduplicates concurrent callers sharing an in-memory store", async () => {
    const store = new InMemoryPermissionStore();
    const controllers = [new PermissionController(store), new PermissionController(store)];
    const requests = await Promise.all(Array.from({ length: 20 }, (_, index) => controllers[index % 2]!.requestFromToolApproval(approvalRequest(`call_${index}`), { ...context, runId: `run_${index}` })));
    expect(new Set(requests.map((request) => request.id)).size).toBe(1);
    expect(await store.listRequests()).toHaveLength(1);
  });

  it("serialises read-modify-write across store instances on one file, so no write is lost", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-permissions-lock-"));
    try {
      const filePath = path.join(dir, "permissions.json");
      // Two instances stand in for two processes: neither shares the other's in-process queue.
      const controllers = [new FilePermissionStore(filePath), new FilePermissionStore(filePath)]
        .map((store) => new PermissionController(store));
      await Promise.all(Array.from({ length: 24 }, (_, index) =>
        controllers[index % 2]!.requestFromToolApproval(
          { ...approvalRequest(`call_${index}`), arguments: { title: `n${index}`, body: "b" } },
          { ...context, runId: `run_${index}` }
        )));
      expect(await new FilePermissionStore(filePath).listRequests()).toHaveLength(24);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("dedupes a pending request for the same tool, agent, tenant and arguments across runs", async () => {
    const store = new InMemoryPermissionStore();
    const controller = new PermissionController(store);
    const first = await controller.requestFromToolApproval(approvalRequest("call_a"), context);
    const again = await controller.requestFromToolApproval(approvalRequest("call_b"), { ...context, runId: "run_2", sessionId: "session_2" });
    expect(again.id).toBe(first.id);
    // Different arguments, another user, or another agent each get their own request.
    const otherArgs = await controller.requestFromToolApproval({ ...approvalRequest("call_c"), arguments: { title: "x", body: "y" } }, context);
    const otherUser = await controller.requestFromToolApproval(approvalRequest("call_d"), { ...context, userId: "user_2" });
    const otherAgent = await controller.requestFromToolApproval(approvalRequest("call_e"), { ...context, agent: { ...agent, id: "other-agent" } });
    expect(new Set([first.id, otherArgs.id, otherUser.id, otherAgent.id]).size).toBe(4);
    expect(await store.listRequests({ status: "pending" })).toHaveLength(4);
  });

  it("marks a pending request expired once it is older than requestTtlMs, and refuses to decide it", async () => {
    const store = new InMemoryPermissionStore();
    const old = await new PermissionController(store).requestFromToolApproval(approvalRequest("call_old"), context);
    // Backdate the request by an hour.
    await store.createRequest({ ...old, requestedAt: new Date(Date.now() - 3_600_000).toISOString() });
    const controller = new PermissionController(store, { requestTtlMs: 60_000 });
    const fresh = await controller.requestFromToolApproval(approvalRequest("call_new"), context);
    expect(fresh.id).not.toBe(old.id);
    expect((await store.getRequest(old.id))?.status).toBe("expired");
    await expect(controller.approve(old.id)).rejects.toThrow(/already resolved/);
    // Without the option, or with requestTtlMs: Infinity, nothing expires.
    expect((await new PermissionController(store).approve(fresh.id)).request.status).toBe("approved");
  });

  it("expires a request nobody answered for eight days by default, keeps it under requestTtlMs: Infinity, on a real file store", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-perm-ttl-"));
    try {
      const file = path.join(dir, "permissions.json");
      const store = new FilePermissionStore(file);
      const old = await new PermissionController(store).requestFromToolApproval(approvalRequest("call_week"), context);
      const eightDays = new Date(Date.now() - 8 * 86_400_000).toISOString();
      const recent = await new PermissionController(store).requestFromToolApproval(
        { ...approvalRequest("call_recent"), arguments: { title: "recent", body: "recent" } },
        context
      );
      await store.createRequest({ ...old, requestedAt: eightDays });
      // requestTtlMs: Infinity keeps the eight-day-old request pending.
      expect(await new PermissionController(new FilePermissionStore(file), { requestTtlMs: Infinity }).expireStaleRequests()).toEqual([]);
      expect((await new FilePermissionStore(file).getRequest(old.id))?.status).toBe("pending");
      // A fresh controller after a "process restart" with no options expires the eight-day-old request and leaves the recent one approvable.
      const controller = new PermissionController(new FilePermissionStore(file));
      await expect(controller.approve(old.id)).rejects.toThrow(/already resolved/);
      expect((await new FilePermissionStore(file).getRequest(old.id))?.status).toBe("expired");
      expect((await controller.approve(recent.id)).request.status).toBe("approved");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("expires a request nobody answered for eight days by default, and keeps one under seven days", async () => {
    const store = new InMemoryPermissionStore();
    const old = await new PermissionController(store, { requestTtlMs: Infinity }).requestFromToolApproval(approvalRequest("call_stale"), context);
    await store.createRequest({ ...old, requestedAt: new Date(Date.now() - 8 * 86_400_000).toISOString() });
    const recent = await new PermissionController(store, { requestTtlMs: Infinity }).requestFromToolApproval(
      { ...approvalRequest("call_six"), arguments: { title: "six", body: "six" } },
      context
    );
    await store.createRequest({ ...recent, requestedAt: new Date(Date.now() - 6 * 86_400_000).toISOString() });
    const controller = new PermissionController(store);
    expect((await controller.expireStaleRequests()).map((request) => request.id)).toEqual([old.id]);
    await expect(controller.approve(old.id)).rejects.toThrow(/already resolved/);
    expect((await controller.approve(recent.id)).request.status).toBe("approved");
  });

  it("requestTtlMs: Infinity keeps an eight-day-old request pending", async () => {
    const store = new InMemoryPermissionStore();
    const old = await new PermissionController(store).requestFromToolApproval(approvalRequest("call_inf"), context);
    await store.createRequest({ ...old, requestedAt: new Date(Date.now() - 8 * 86_400_000).toISOString() });
    const controller = new PermissionController(store, { requestTtlMs: Infinity });
    expect(await controller.expireStaleRequests()).toEqual([]);
    expect((await controller.approve(old.id)).request.status).toBe("approved");
  });

  it("refuses an expiresAt that Date.parse cannot read", async () => {
    const store = new InMemoryPermissionStore();
    const controller = new PermissionController(store);
    const request = await controller.requestFromToolApproval(approvalRequest(), context);
    await expect(controller.approve(request.id, { expiresAt: "next tuesday" })).rejects.toThrow(/expiresAt/);
    expect((await store.getRequest(request.id))?.status).toBe("pending");
    const approved = await controller.approve(request.id, { expiresAt: "2999-01-01T00:00:00.000Z" });
    expect(approved.grants[0]?.expiresAt).toBe("2999-01-01T00:00:00.000Z");
  });

  it("atomically consumes a per-call grant once across concurrent FilePermissionStore consumers and checks scope", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-perm-consume-"));
    try {
      const file = path.join(dir, "permissions.json");
      const store = new FilePermissionStore(file);
      const controller = new PermissionController(store);
      const baseApproval = approvalRequest("call_once");
      const basePerm = baseApproval.annotations!.permissions![0]!;
      const req = await controller.requestFromToolApproval(
        {
          ...baseApproval,
          annotations: { permissions: [{ ...basePerm, duration: "per-call" }] }
        },
        context,
        { tag: "cli" }
      );
      const { grants } = await controller.approve(req.id, { reviewerId: "rev_1" });
      expect(grants).toHaveLength(1);

      // Mismatched arguments, workspace, or predicate must not consume or revoke the grant.
      expect(
        await store.consumePerCallGrant({
          toolName: "notification_send",
          agentId: context.agent.id,
          arguments: { title: "different", body: "hi" },
          userId: context.userId,
          workspaceId: context.workspaceId
        })
      ).toBeUndefined();
      expect(
        await store.consumePerCallGrant({
          toolName: "notification_send",
          agentId: context.agent.id,
          arguments: approvalRequest("call_once").arguments,
          userId: context.userId,
          workspaceId: "other-workspace"
        })
      ).toBeUndefined();
      expect(
        await store.consumePerCallGrant({
          toolName: "notification_send",
          agentId: context.agent.id,
          arguments: approvalRequest("call_once").arguments,
          userId: context.userId,
          workspaceId: context.workspaceId,
          match: (_g, r) => r?.metadata?.tag === "wrong"
        })
      ).toBeUndefined();

      // Two concurrent consumers against separate FilePermissionStore instances racing on the same file.
      const storeA = new FilePermissionStore(file);
      const storeB = new FilePermissionStore(file);
      const input = {
        toolName: "notification_send" as const,
        agentId: context.agent.id,
        arguments: approvalRequest("call_once").arguments,
        userId: context.userId,
        workspaceId: context.workspaceId,
        reason: "Consumed once.",
        match: (_g: unknown, r: { metadata?: Record<string, unknown> } | undefined) => r?.metadata?.tag === "cli"
      };
      const [first, second] = await Promise.all([
        storeA.consumePerCallGrant(input),
        storeB.consumePerCallGrant(input)
      ]);
      const winners = [first, second].filter((item) => item !== undefined);
      expect(winners).toHaveLength(1);
      expect(winners[0]?.status).toBe("revoked");
      expect(winners[0]?.id).toBe(grants[0]?.id);
      expect((await store.listGrants({ status: "active" }))).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
