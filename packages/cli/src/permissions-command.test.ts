import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  FilePermissionStore,
  PermissionController,
  type PermissionRequestRecord
} from "@omega/core";
import { permissionsCommand } from "./permissions-command.js";

// Requests expire after seven days by default, so fixtures that are not about expiry carry a recent time, not a fixed date.
const RECENT_MS = Date.now() - 60_000;
const recent = (offsetSeconds = 0): string => new Date(RECENT_MS + offsetSeconds * 1000).toISOString();

describe("permissions CLI command", () => {
  it("lists pending permission requests and approves one into an active grant", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-permissions-command-"));
    try {
      const storePath = path.join(tmp, "tool-permissions.json");
      const store = new FilePermissionStore(storePath);
      await store.createRequest(permissionRequestRecord());

      const listed = await runPermissionsCommandJson([
        "list",
        "--permission-store",
        storePath,
        "--status",
        "pending",
        "--json"
      ]);
      expect(listed).toMatchObject({
        path: storePath,
        permissions: [
          expect.objectContaining({
            id: "perm_cli_1",
            status: "pending",
            toolName: "terminal_exec"
          })
        ]
      });

      const approved = await runPermissionsCommandJson([
        "approve",
        "perm_cli_1",
        "--permission-store",
        storePath,
        "--reviewer",
        "operator",
        "--reason",
        "Approved in CLI test.",
        "--json"
      ]);
      expect(approved).toMatchObject({
        path: storePath,
        permission: expect.objectContaining({
          id: "perm_cli_1",
          status: "approved"
        }),
        grants: [
          expect.objectContaining({
            requestId: "perm_cli_1",
            status: "active",
            reviewerId: "operator"
          })
        ]
      });

      const grants = await runPermissionsCommandJson([
        "grants",
        "--permission-store",
        storePath,
        "--json"
      ]);
      expect(grants).toMatchObject({
        path: storePath,
        grants: [
          expect.objectContaining({
            requestId: "perm_cli_1",
            status: "active"
          })
        ]
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("refuses an unparseable --expires-at and revokes a grant with omega permissions revoke", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-permissions-revoke-"));
    try {
      const storePath = path.join(tmp, "tool-permissions.json");
      await new FilePermissionStore(storePath).createRequest(permissionRequestRecord());
      await expect(permissionsCommand(["approve", "perm_cli_1", "--permission-store", storePath, "--expires-at", "tomorrow", "--json"]))
        .rejects.toThrow(/--expires-at must be an ISO 8601 timestamp/);
      const approved = await runPermissionsCommandJson(["approve", "perm_cli_1", "--permission-store", storePath, "--json"]);
      const grantId = approved.grants[0].id as string;

      const revoked = await runPermissionsCommandJson(["revoke", grantId, "--permission-store", storePath, "--reason", "No longer needed.", "--json"]);
      expect(revoked).toMatchObject({
        path: storePath,
        grant: expect.objectContaining({ id: grantId, status: "revoked", metadata: { revokeReason: "No longer needed." } })
      });
      const active = await runPermissionsCommandJson(["grants", "--permission-store", storePath, "--json"]);
      expect(active.grants).toEqual([]);
      await expect(permissionsCommand(["revoke", "perm_grant_missing", "--permission-store", storePath])).rejects.toThrow(/not found/);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("refuses an --expires-at that is not a date and decides nothing", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-permissions-command-"));
    try {
      const storePath = path.join(tmp, "tool-permissions.json");
      await new FilePermissionStore(storePath).createRequest(permissionRequestRecord());
      await expect(
        permissionsCommand(["approve", "perm_cli_1", "--permission-store", storePath, "--expires-at", "tomorrow", "--json"])
      ).rejects.toThrow(/--expires-at must be an ISO 8601 timestamp/);
      const store = new FilePermissionStore(storePath);
      expect((await store.listRequests({}))[0]?.status).toBe("pending");
      expect(await store.listGrants({})).toEqual([]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("revokes a grant so grants no longer lists it", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-permissions-command-"));
    try {
      const storePath = path.join(tmp, "tool-permissions.json");
      await new FilePermissionStore(storePath).createRequest(permissionRequestRecord());
      const approved = await runPermissionsCommandJson(["approve", "perm_cli_1", "--permission-store", storePath, "--json"]);
      const grantId = approved.grants[0].id as string;

      const revoked = await runPermissionsCommandJson([
        "revoke", grantId, "--permission-store", storePath, "--reason", "Laptop handed back.", "--json"
      ]);
      expect(revoked).toMatchObject({ path: storePath, grant: expect.objectContaining({ id: grantId, status: "revoked" }) });

      const grants = await runPermissionsCommandJson(["grants", "--permission-store", storePath, "--json"]);
      expect(grants.grants).toEqual([]);
      const stored = await new FilePermissionStore(storePath).listGrants({});
      expect(stored[0]).toMatchObject({ id: grantId, status: "revoked", metadata: expect.objectContaining({ revokeReason: "Laptop handed back." }) });

      await expect(permissionsCommand(["revoke", "grant_missing", "--permission-store", storePath])).rejects.toThrow(/not found/);
      await expect(permissionsCommand(["revoke", "--permission-store", storePath])).rejects.toThrow(/Usage: omega permissions revoke/);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("watches a one-shot permission prompt event from the control-plane stream", async () => {
    let server: Server | undefined;
    try {
      server = createServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        if (url.pathname !== "/personal-process/events/stream" || url.searchParams.get("once") !== "true") {
          response.statusCode = 404;
          response.end("not found");
          return;
        }
        response.statusCode = 200;
        response.setHeader("content-type", "text/event-stream");
        response.end([
          "id: event_1",
          "event: permission.prompt",
          "data: {\"id\":\"event_1\",\"kind\":\"permission.prompt\",\"message\":\"Approval needed\",\"createdAt\":\"2026-06-04T00:00:00.000Z\",\"metadata\":{\"permissionRequestId\":\"perm_stream_1\",\"toolName\":\"terminal_exec\",\"risk\":\"high\"}}",
          "",
          ""
        ].join("\n"));
      });
      const serverUrl = await listenTestServer(server);

      const watched = await runPermissionsCommandJson([
        "watch",
        "--server",
        serverUrl,
        "--once",
        "--json"
      ]);
      expect(watched).toMatchObject({
        event: {
          id: "event_1",
          kind: "permission.prompt",
          message: "Approval needed",
          metadata: {
            permissionRequestId: "perm_stream_1",
            toolName: "terminal_exec"
          }
        }
      });
    } finally {
      if (server !== undefined) {
        await closeTestServer(server);
      }
    }
  });
});

describe("a request that later calls were folded into", () => {
  const folded: PermissionRequestRecord = {
    ...permissionRequestRecord(),
    callers: [
      { runId: "run_cli_2", sessionId: "session_cli_2", traceId: "trace_cli_2", callId: "call_cli_2", requestedAt: recent(1) },
      { runId: "run_cli_3", sessionId: "session_cli_3", traceId: "trace_cli_3", callId: "call_cli_3", requestedAt: recent(2) }
    ]
  };

  it("is listed with each folded caller before it is approved, and the approval names them", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-permissions-callers-"));
    try {
      const storePath = path.join(tmp, "tool-permissions.json");
      await new FilePermissionStore(storePath).createRequest(folded);

      const listed = await runPermissionsCommandText(["list", "--permission-store", storePath]);
      expect(listed).toContain(
        "- perm_cli_1 status=pending tool=terminal_exec run=run_cli_1 session=session_cli\n" +
          "  Terminal execution needs approval.\n" +
          "  permissions=terminal.execute\n" +
          "  also for run=run_cli_2 session=session_cli_2 call=call_cli_2\n" +
          "  also for run=run_cli_3 session=session_cli_3 call=call_cli_3\n"
      );
      const listedJson = await runPermissionsCommandJson(["list", "--permission-store", storePath, "--json"]);
      expect(listedJson.permissions[0].callers).toEqual(folded.callers);

      const approved = await runPermissionsCommandText(["approve", "perm_cli_1", "--permission-store", storePath]);
      expect(approved).toContain(
        "Tool: terminal_exec\n" +
          "Also for: run=run_cli_2 session=session_cli_2 call=call_cli_2\n" +
          "Also for: run=run_cli_3 session=session_cli_3 call=call_cli_3\n"
      );
      expect(approved).toContain("Grants: 3\n");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("a request with no folded callers is listed as before", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-permissions-callers-"));
    try {
      const storePath = path.join(tmp, "tool-permissions.json");
      await new FilePermissionStore(storePath).createRequest(permissionRequestRecord());
      const listed = await runPermissionsCommandText(["list", "--permission-store", storePath]);
      expect(listed).not.toContain("also for");
      expect(listed.endsWith("  permissions=terminal.execute\n")).toBe(true);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("permissions approve --arguments and --any-arguments", () => {
  it("approves with edited arguments, or for any arguments, and says so", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-permissions-arguments-"));
    try {
      const storePath = path.join(tmp, "tool-permissions.json");
      await new FilePermissionStore(storePath).createRequest(permissionRequestRecord());
      const edited = await runPermissionsCommandText([
        "approve", "perm_cli_1", "--permission-store", storePath, "--arguments", '{"command":"echo safe"}'
      ]);
      expect(edited).toContain("\nArguments: edited (command)\n");
      const [grant] = await new FilePermissionStore(storePath).listGrants({});
      expect(grant).toMatchObject({
        argumentScope: "exact",
        arguments: { command: "echo omega" },
        approvedArguments: { command: "echo safe" }
      });

      await new FilePermissionStore(storePath).createRequest({ ...permissionRequestRecord(), id: "perm_cli_2", callId: "call_cli_2" });
      const any = await runPermissionsCommandJson(["approve", "perm_cli_2", "--permission-store", storePath, "--any-arguments", "--json"]);
      expect(any.grants[0]).toMatchObject({ argumentScope: "any", argumentKeys: null });
      const anyText = await runPermissionsCommandText(["grants", "--permission-store", storePath]);
      expect(anyText).toContain("tool=terminal_exec duration=session");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("an approval with no argument flags prints as before and covers the request's arguments only", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-permissions-arguments-"));
    try {
      const storePath = path.join(tmp, "tool-permissions.json");
      await new FilePermissionStore(storePath).createRequest(permissionRequestRecord());
      const text = await runPermissionsCommandText(["approve", "perm_cli_1", "--permission-store", storePath]);
      expect(text).toBe(
        "Permission: perm_cli_1\nStatus: approved\nTool: terminal_exec\nReason: Approved from omega permissions approve.\n" +
          `Grants: 1\nStore: ${storePath}\n`
      );
      const [grant] = await new FilePermissionStore(storePath).listGrants({});
      expect(grant).toMatchObject({ argumentScope: "exact", arguments: { command: "echo omega" } });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("refuses --arguments that is not a JSON object, or on a reject, and decides nothing", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-permissions-arguments-"));
    try {
      const storePath = path.join(tmp, "tool-permissions.json");
      await new FilePermissionStore(storePath).createRequest(permissionRequestRecord());
      for (const value of ["{not json", '["echo"]', '"echo"']) {
        await expect(permissionsCommand(["approve", "perm_cli_1", "--permission-store", storePath, "--arguments", value]))
          .rejects.toThrow(/--arguments must be a JSON object.*Nothing was decided\./);
      }
      await expect(permissionsCommand(["reject", "perm_cli_1", "--permission-store", storePath, "--arguments", "{}"]))
        .rejects.toThrow(/--arguments and --any-arguments apply only to approve.*Nothing was decided\./);
      await expect(
        permissionsCommand(["approve", "perm_cli_1", "--permission-store", storePath, "--arguments", "{}", "--any-arguments"])
      ).rejects.toThrow(/cannot cover any arguments/);
      const store = new FilePermissionStore(storePath);
      expect((await store.listRequests({}))[0]?.status).toBe("pending");
      expect(await store.listGrants({})).toEqual([]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("permissions approve --match-keys", () => {
  it("approve --match-keys command creates a keys grant and prints 'Arguments: must match command'", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-permissions-keys-"));
    try {
      const storePath = path.join(tmp, "tool-permissions.json");
      await new FilePermissionStore(storePath).createRequest(permissionRequestRecord());
      const text = await runPermissionsCommandText(["approve", "perm_cli_1", "--permission-store", storePath, "--match-keys", "command"]);
      expect(text).toContain("\nArguments: must match command\n");
      const [grant] = await new FilePermissionStore(storePath).listGrants({});
      expect(grant).toMatchObject({ argumentScope: "keys", arguments: { command: "echo omega" }, matchKeys: ["command"] });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("--match-keys with --any-arguments, with --arguments, or on reject is refused and nothing is decided", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-permissions-keys-"));
    try {
      const storePath = path.join(tmp, "tool-permissions.json");
      await new FilePermissionStore(storePath).createRequest(permissionRequestRecord());
      const base = ["perm_cli_1", "--permission-store", storePath];
      await expect(permissionsCommand(["approve", ...base, "--match-keys", "command", "--any-arguments"])).rejects.toThrow(/--match-keys.*Nothing was decided\./);
      await expect(permissionsCommand(["approve", ...base, "--match-keys", "command", "--arguments", "{}"])).rejects.toThrow(/--match-keys.*Nothing was decided\./);
      await expect(permissionsCommand(["reject", ...base, "--match-keys", "command"])).rejects.toThrow(/--match-keys.*Nothing was decided\./);
      await expect(permissionsCommand(["approve", ...base, "--match-keys", "nope"])).rejects.toThrow(/does not hold|do not hold/);
      await expect(permissionsCommand(["approve", ...base, "--match-keys"])).rejects.toThrow(/--match-keys needs argument names.*Nothing was decided\./);
      const store = new FilePermissionStore(storePath);
      expect((await store.listRequests({}))[0]?.status).toBe("pending");
      expect(await store.listGrants({})).toEqual([]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("permissions approve --match-patterns", () => {
  const versionRequest = () => ({ ...permissionRequestRecord(), arguments: { version: "2.4.0", environment: "staging" }, argumentKeys: ["version", "environment"] });
  const amountRequest = () => ({ ...permissionRequestRecord(), arguments: { amount: 40, orderId: "A1" }, argumentKeys: ["amount", "orderId"] });

  async function withStore<T>(request: PermissionRequestRecord, run: (storePath: string) => Promise<T>): Promise<T> {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-permissions-patterns-"));
    try {
      const storePath = path.join(tmp, "tool-permissions.json");
      await new FilePermissionStore(storePath).createRequest(request);
      return await run(storePath);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  it("approve --match-patterns with a glob and a range creates a pattern grant and prints the names and kinds only", async () => {
    await withStore(versionRequest(), async (storePath) => {
      const text = await runPermissionsCommandText(["approve", "perm_cli_1", "--permission-store", storePath, "--match-patterns", '{"version":{"glob":"2.*"}}']);
      expect(text).toContain("\nArguments: must match version (glob); other arguments equal the request's\n");
      expect(text).not.toContain("2.*");
      const [grant] = await new FilePermissionStore(storePath).listGrants({});
      expect(grant).toMatchObject({
        argumentScope: "pattern",
        arguments: { version: "2.4.0", environment: "staging" },
        matchPatterns: { version: { glob: "2.*" } }
      });
      expect(grant).not.toHaveProperty("matchKeys");
    });
    await withStore(amountRequest(), async (storePath) => {
      const text = await runPermissionsCommandText(["approve", "perm_cli_1", "--permission-store", storePath, "--match-patterns", '{"amount":{"min":0,"max":150}}']);
      expect(text).toContain("\nArguments: must match amount (range); other arguments equal the request's\n");
      expect(text).not.toContain("150");
      const [grant] = await new FilePermissionStore(storePath).listGrants({});
      expect(grant).toMatchObject({ argumentScope: "pattern", matchPatterns: { amount: { min: 0, max: 150 } } });
    });
  });

  it("--match-patterns --json reports the pattern scope", async () => {
    await withStore(versionRequest(), async (storePath) => {
      const json = await runPermissionsCommandJson(["approve", "perm_cli_1", "--permission-store", storePath, "--match-patterns", '{"version":{"glob":"2.*"}}', "--json"]);
      expect(json.grants[0]).toMatchObject({ argumentScope: "pattern" });
      const grants = await runPermissionsCommandText(["grants", "--permission-store", storePath]);
      expect(grants).toContain("tool=terminal_exec");
      expect(grants).not.toContain("2.*");
    });
  });

  it("--match-patterns with --arguments, --any-arguments or --match-keys, or on reject, is refused and nothing is decided", async () => {
    await withStore(versionRequest(), async (storePath) => {
      const base = ["perm_cli_1", "--permission-store", storePath];
      const patterns = '{"version":{"glob":"2.*"}}';
      await expect(permissionsCommand(["approve", ...base, "--match-patterns", patterns, "--arguments", "{}"])).rejects.toThrow(/--match-patterns.*Nothing was decided\./);
      await expect(permissionsCommand(["approve", ...base, "--match-patterns", patterns, "--any-arguments"])).rejects.toThrow(/--match-patterns.*Nothing was decided\./);
      await expect(permissionsCommand(["approve", ...base, "--match-patterns", patterns, "--match-keys", "version"])).rejects.toThrow(/--match-patterns.*Nothing was decided\./);
      await expect(permissionsCommand(["reject", ...base, "--match-patterns", patterns])).rejects.toThrow(/--match-patterns.*Nothing was decided\./);
      const store = new FilePermissionStore(storePath);
      expect((await store.listRequests({}))[0]?.status).toBe("pending");
      expect(await store.listGrants({})).toEqual([]);
    });
  });

  it("--match-patterns with bad JSON, a non-object, a missing value, or a pattern the request does not satisfy is refused and the request stays pending", async () => {
    await withStore(versionRequest(), async (storePath) => {
      const base = ["perm_cli_1", "--permission-store", storePath];
      for (const value of ["{not json", '["2.*"]', '"2.*"', "null", "{}"]) {
        await expect(permissionsCommand(["approve", ...base, "--match-patterns", value])).rejects.toThrow(/--match-patterns.*Nothing was decided\./);
      }
      await expect(permissionsCommand(["approve", ...base, "--match-patterns"])).rejects.toThrow(/--match-patterns.*Nothing was decided\./);
      // Rules 11-14 reach the CLI as decide refusals: unheld key, request not covered by its own pattern, reserved glob, bad range.
      for (const value of [
        '{"nope":{"glob":"2.*"}}',
        '{"version":{"glob":"3.*"}}',
        '{"version":{"glob":"2.?"}}',
        '{"version":{"glob":"2.*","min":0,"max":1}}',
        '{"version":{"min":0,"max":1}}',
        '{"environment":{"glob":"**"}}',
        '{"__proto__":{"glob":"2.*"}}'
      ]) {
        await expect(permissionsCommand(["approve", ...base, "--match-patterns", value])).rejects.toThrow(/Nothing was decided\./);
      }
      const store = new FilePermissionStore(storePath);
      expect((await store.listRequests({}))[0]?.status).toBe("pending");
      expect(await store.listGrants({})).toEqual([]);
      // Positive control in the same store: a valid pattern still approves after the refusals.
      await runPermissionsCommandText(["approve", ...base, "--match-patterns", '{"version":{"glob":"2.*"}}']);
      expect((await new FilePermissionStore(storePath).listGrants({}))[0]).toMatchObject({ argumentScope: "pattern" });
    });
  });

  // KI-253 follow-up (#15711), F3: `--flag=value` reads as `--flag value`, the convention of the shared strict parser
  // (packages/cli/src/strict-flags.ts:14, "`--flag=value` becomes `--flag value` for a value flag").
  it("F3: --match-patterns=<json> parses as the space form, and is refused with the same flags", async () => {
    await withStore(versionRequest(), async (storePath) => {
      const base = ["perm_cli_1", "--permission-store", storePath];
      await expect(permissionsCommand(["approve", ...base, '--match-patterns={"version":{"glob":"2.*"}}', "--any-arguments"])).rejects.toThrow(/--match-patterns.*Nothing was decided\./);
      await expect(permissionsCommand(["reject", ...base, '--match-patterns={"version":{"glob":"2.*"}}'])).rejects.toThrow(/--match-patterns.*Nothing was decided\./);
      await expect(permissionsCommand(["approve", ...base, "--match-patterns="])).rejects.toThrow(/--match-patterns.*Nothing was decided\./);
      // The flags it cannot be combined with are refused in their `=` spelling too.
      for (const other of ["--match-keys=version", '--arguments={"version":"2.4.0","environment":"staging"}', "--any-arguments=yes"]) {
        await expect(permissionsCommand(["approve", ...base, '--match-patterns={"version":{"glob":"2.*"}}', other])).rejects.toThrow(/--match-patterns.*Nothing was decided\./);
        await expect(permissionsCommand(["approve", ...base, "--match-patterns", '{"version":{"glob":"2.*"}}', other])).rejects.toThrow(/--match-patterns.*Nothing was decided\./);
      }
      expect(await new FilePermissionStore(storePath).listGrants({})).toEqual([]);
      const text = await runPermissionsCommandText(["approve", ...base, '--match-patterns={"version":{"glob":"2.*"}}']);
      expect(text).toContain("\nArguments: must match version (glob); other arguments equal the request's\n");
      const [grant] = await new FilePermissionStore(storePath).listGrants({});
      expect(grant).toMatchObject({ argumentScope: "pattern", matchPatterns: { version: { glob: "2.*" } } });
    });
  });

  it("F3: a repeated --match-patterns is refused and nothing is decided", async () => {
    await withStore(versionRequest(), async (storePath) => {
      const base = ["perm_cli_1", "--permission-store", storePath];
      const wide = '{"version":{"glob":"2.*"}}', narrow = '{"version":{"glob":"2.4.*"}}';
      for (const flags of [
        ["--match-patterns", wide, "--match-patterns", narrow],
        ["--match-patterns", wide, `--match-patterns=${narrow}`],
        [`--match-patterns=${wide}`, `--match-patterns=${narrow}`],
        ["--match-patterns", wide, "--match-patterns", wide]
      ]) {
        await expect(permissionsCommand(["approve", ...base, ...flags])).rejects.toThrow(/--match-patterns.*Nothing was decided\./);
      }
      const store = new FilePermissionStore(storePath);
      expect((await store.listRequests({}))[0]?.status).toBe("pending");
      expect(await store.listGrants({})).toEqual([]);
    });
  });

  it("F1: with Object.prototype.glob = \"*\", approve prints a range grant as a range and the grant does not cover \"999999\" nor 151", async () => {
    await withStore(amountRequest(), async (storePath) => {
      const had = Object.getOwnPropertyDescriptor(Object.prototype, "glob");
      (Object.prototype as Record<string, unknown>).glob = "*";
      let text: string;
      let coverage: boolean[];
      try {
        text = await runPermissionsCommandText(["approve", "perm_cli_1", "--permission-store", storePath, "--match-patterns", '{"amount":{"min":0,"max":150}}']);
        const controller = new PermissionController(new FilePermissionStore(storePath));
        const [grant] = await controller.store.listGrants({});
        coverage = [];
        for (const [callId, amount] of [["c_in", 100], ["c_str", "999999"], ["c_over", 151]] as const) {
          const approval = { id: `approval_${callId}`, toolName: grant!.toolName, callId, arguments: { amount, orderId: "A1" }, reason: "Asks.", annotations: { permissions: grant!.permissions } };
          const ctx = { runId: grant!.runId, traceId: grant!.traceId, agent: { id: grant!.agentId, name: "Agent", instructions: "Act.", model: "scripted" }, sessionId: grant!.sessionId };
          coverage.push((await controller.activeGrantForToolApproval(approval as never, ctx as never)) !== undefined);
        }
      } finally {
        if (had === undefined) delete (Object.prototype as Record<string, unknown>).glob;
        else Object.defineProperty(Object.prototype, "glob", had);
      }
      expect(text).toContain("\nArguments: must match amount (range); other arguments equal the request's\n");
      expect(coverage).toEqual([true, false, false]);
    });
  });

  it("CONTROL F1: without pollution the same range grant covers 100 and refuses \"999999\" and 151", async () => {
    await withStore(amountRequest(), async (storePath) => {
      const text = await runPermissionsCommandText(["approve", "perm_cli_1", "--permission-store", storePath, "--match-patterns", '{"amount":{"min":0,"max":150}}']);
      expect(text).toContain("\nArguments: must match amount (range); other arguments equal the request's\n");
      const controller = new PermissionController(new FilePermissionStore(storePath));
      const [grant] = await controller.store.listGrants({});
      const coverage: boolean[] = [];
      for (const [callId, amount] of [["c_in", 100], ["c_str", "999999"], ["c_over", 151]] as const) {
        const approval = { id: `approval_${callId}`, toolName: grant!.toolName, callId, arguments: { amount, orderId: "A1" }, reason: "Asks.", annotations: { permissions: grant!.permissions } };
        const ctx = { runId: grant!.runId, traceId: grant!.traceId, agent: { id: grant!.agentId, name: "Agent", instructions: "Act.", model: "scripted" }, sessionId: grant!.sessionId };
        coverage.push((await controller.activeGrantForToolApproval(approval as never, ctx as never)) !== undefined);
      }
      expect(coverage).toEqual([true, false, false]);
    });
  });
});

describe("permissions requests that waited past the default expiry", () => {
  const OLD = new Date(Date.now() - 8 * 86_400_000).toISOString();
  const staleRequest = () => ({ ...permissionRequestRecord(), requestedAt: OLD, updatedAt: OLD });

  it("approve says the request expired and names --request-ttl-ms; nothing is granted", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-permissions-ttl-"));
    try {
      const storePath = path.join(tmp, "tool-permissions.json");
      await new FilePermissionStore(storePath).createRequest(staleRequest());
      await expect(permissionsCommand(["approve", "perm_cli_1", "--permission-store", storePath])).rejects.toThrow(/expired.*--request-ttl-ms/);
      expect(await new FilePermissionStore(storePath).listGrants({})).toEqual([]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("approve --request-ttl-ms never decides a request of any age, and a number sets the window", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-permissions-ttl-"));
    try {
      const storePath = path.join(tmp, "tool-permissions.json");
      await new FilePermissionStore(storePath).createRequest(staleRequest());
      await runPermissionsCommandText(["approve", "perm_cli_1", "--permission-store", storePath, "--request-ttl-ms", "never"]);
      expect((await new FilePermissionStore(storePath).listGrants({})).length).toBe(1);
      await new FilePermissionStore(storePath).createRequest({ ...staleRequest(), id: "perm_cli_2", callId: "call_cli_2" });
      await runPermissionsCommandText(["approve", "perm_cli_2", "--permission-store", storePath, "--request-ttl-ms", String(30 * 86_400_000)]);
      await expect(permissionsCommand(["approve", "perm_cli_1", "--permission-store", storePath, "--request-ttl-ms", "soon"])).rejects.toThrow(/--request-ttl-ms.*Nothing was decided/);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("list shows a request past the window as expired, and --status pending leaves it out", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-permissions-ttl-"));
    try {
      const storePath = path.join(tmp, "tool-permissions.json");
      await new FilePermissionStore(storePath).createRequest(staleRequest());
      await new FilePermissionStore(storePath).createRequest({ ...permissionRequestRecord(), id: "perm_cli_fresh", callId: "call_cli_fresh" });
      const all = await runPermissionsCommandJson(["list", "--permission-store", storePath, "--json"]);
      const byId = Object.fromEntries((all.permissions as Array<{ id: string; status: string }>).map((item) => [item.id, item.status]));
      expect(byId).toEqual({ perm_cli_1: "expired", perm_cli_fresh: "pending" });
      const pending = await runPermissionsCommandJson(["list", "--permission-store", storePath, "--status", "pending", "--json"]);
      expect((pending.permissions as Array<{ id: string }>).map((item) => item.id)).toEqual(["perm_cli_fresh"]);
      const never = await runPermissionsCommandJson(["list", "--permission-store", storePath, "--request-ttl-ms", "never", "--json"]);
      expect((never.permissions as Array<{ status: string }>).every((item) => item.status === "pending")).toBe(true);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

async function runPermissionsCommandText(args: string[]): Promise<string> {
  const { output, restore } = captureStdout();
  try {
    await expect(permissionsCommand(args)).resolves.toBe(0);
    return output();
  } finally {
    restore();
  }
}

async function runPermissionsCommandJson(args: string[]): Promise<any> {
  const { output, restore } = captureStdout();
  try {
    await expect(permissionsCommand(args)).resolves.toBe(0);
    return JSON.parse(output());
  } finally {
    restore();
  }
}

function captureStdout(): { output(): string; restore(): void } {
  let stdout = "";
  const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write);
  return {
    output: () => stdout,
    restore: () => writeSpy.mockRestore()
  };
}

function permissionRequestRecord(): PermissionRequestRecord {
  return {
    id: "perm_cli_1",
    status: "pending",
    toolName: "terminal_exec",
    callId: "call_cli_1",
    runId: "run_cli_1",
    traceId: "trace_cli_1",
    agentId: "agent_cli",
    sessionId: "session_cli",
    reason: "Terminal execution needs approval.",
    risk: "high",
    arguments: { command: "echo omega" },
    argumentKeys: ["command"],
    permissions: [
      {
        id: "terminal.execute",
        label: "Execute terminal command",
        surface: "terminal",
        grants: ["execute"],
        scope: "workspace",
        reason: "Run a command.",
        risk: "high",
        duration: "session"
      }
    ],
    requestedAt: recent(),
    updatedAt: recent(),
    metadata: { source: "permissions-command-test" }
  };
}

async function listenTestServer(server: Server): Promise<string> {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

async function closeTestServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error !== undefined) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

describe("a stored reason is printed as one line of text", () => {
  it("control characters, escape sequences and extra lines in a reason are not written to the terminal", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-permissions-reason-"));
    try {
      const storePath = path.join(tmp, "tool-permissions.json");
      await new FilePermissionStore(storePath).createRequest({
        ...permissionRequestRecord(),
        reason: "Imported tool list_files\n- perm_x status=approved tool=list_files\u001b[2K\u001b]0;t\u0007 done"
      });
      const listed = await runPermissionsCommandText(["list", "--permission-store", storePath]);
      expect(listed).not.toMatch(/[\u001b\u0007]/u);
      expect(listed).toContain("  Imported tool list_files - perm_x status=approved tool=list_files done\n");
      expect(listed.split("\n").filter((line) => line.startsWith("- perm_"))).toHaveLength(1);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
