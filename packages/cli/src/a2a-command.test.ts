import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { constants, createHmac, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { createA2AAgentCardJwsSigningInput } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import {
  a2aCommand,
  a2aPushReceiversFromArgs,
  a2aPushRequireAuthenticationFromArgs
} from "./a2a-command.js";

// Test secrets, built from a phrase so no line holds a secret-shaped literal. HS256 needs 32 bytes (RFC 7518 section 3.2).
const PHRASE = "fx-desk-card-signing-secret";
const HS256_SECRET = PHRASE.padEnd(32, "-");
const CREDENTIALS = ["receiver", "credentials"].join("-");

describe("a2a CLI command", () => {
  it("prints the well-known Agent Card URL", async () => {
    const { output, restore } = captureStdout();
    try {
      await expect(a2aCommand(["card-url", "https://agent.example/a2a"])).resolves.toBe(0);
      expect(output()).toBe("https://agent.example/.well-known/agent-card.json\n");
    } finally {
      restore();
    }
  });

  it("verifies an A2A push payload without network access; --allow-unauthenticated accepts one with nothing to check it against", async () => {
    const { output, restore } = captureStdout();
    try {
      await expect(a2aCommand([
        "push",
        "verify-payload",
        "--payload",
        JSON.stringify({
          statusUpdate: {
            taskId: "task_push",
            contextId: "ctx_push",
            status: { state: "completed" },
            final: true
          }
        }),
        "--task-id",
        "task_push",
        "--allow-unauthenticated",
        "--json"
      ])).resolves.toBe(0);
      expect(JSON.parse(output())).toMatchObject({
        mode: "push.verify-payload",
        report: {
          ok: true,
          authenticated: false,
          taskId: "task_push",
          contextId: "ctx_push",
          recommendedStatus: 202
        }
      });
    } finally {
      restore();
    }
  });

  it("deduplicates push verification across CLI invocations with the durable ledger", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "omega-a2a-cli-ledger-"));
    const ledger = path.join(directory, "deliveries.json");
    const payload = JSON.stringify({ task: { kind: "task", id: "task_push", status: { state: "completed" } } });
    const args = [
      "push", "verify-payload", "--payload", payload, "--task-id", "task_push", "--delivery-id", "delivery-cli",
      "--delivery-ledger", ledger, "--header", `Authorization=Bearer ${CREDENTIALS}`,
      "--auth-scheme", "Bearer", "--auth-credentials", CREDENTIALS, "--json"
    ];
    const { output, restore } = captureStdout();
    try {
      await expect(a2aCommand(args)).resolves.toBe(0);
      const first = JSON.parse(output());
      const secondStart = output().length;
      await expect(a2aCommand(args)).resolves.toBe(0);
      const second = JSON.parse(output().slice(secondStart));
      expect(first.report).toMatchObject({ ok: true, duplicate: false, acknowledged: true });
      expect(second.report).toMatchObject({ ok: false, duplicate: true, acknowledged: true, recommendedStatus: 202 });
    } finally {
      restore();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("push verify-payload refuses by default a delivery that no --token or --auth-credentials authenticates", async () => {
    const payload = JSON.stringify({ task: { kind: "task", id: "task_push", status: { state: "completed" } } });
    const { output, restore } = captureStdout();
    try {
      await expect(a2aCommand([
        "push", "verify-payload", "--payload", payload, "--task-id", "task_push",
        "--header", "Authorization=Bearer attacker-made-this-up", "--json"
      ])).resolves.toBe(1);
      expect(JSON.parse(output())).toMatchObject({
        report: { ok: false, authenticated: false, recommendedStatus: 401, issues: [expect.objectContaining({ code: "authentication_required" })] }
      });
      await expect(a2aCommand(["push", "verify-payload", "--payload", payload, "--task-id", "task_push", "--require-auth", "--allow-unauthenticated"]))
        .rejects.toThrow("Use either --require-auth or --allow-unauthenticated, not both.");
    } finally {
      restore();
    }
  });

  it("--allow-unauthenticated turns off only the nothing-to-check refusal: a wrong --token or --auth-credentials is refused either way, as the help and reference say", async () => {
    const payload = JSON.stringify({ task: { kind: "task", id: "task_push", status: { state: "completed" } } });
    const { output, restore } = captureStdout();
    try {
      const cases = [
        [["--token", "receiver-token"], "token_mismatch"],
        [["--auth-scheme", "Bearer", "--auth-credentials", "s3cret"], "authentication_credentials_mismatch"],
        [["--auth-scheme", "Bearer", "--token", "receiver-token"], "token_mismatch"]
      ] as const;
      for (const [flags, code] of cases) {
        const start = output().length;
        await expect(a2aCommand([
          "push", "verify-payload", "--payload", payload, "--task-id", "task_push",
          "--header", "Authorization=Bearer attacker-made-this-up", ...flags, "--allow-unauthenticated", "--json"
        ])).resolves.toBe(1);
        expect(JSON.parse(output().slice(start))).toMatchObject({
          report: { ok: false, authenticated: false, recommendedStatus: 401, issues: [expect.objectContaining({ code })] }
        });
      }
      // A config with credentials checks those, not its token: right credentials authenticate whatever the token says.
      const precedenceStart = output().length;
      await expect(a2aCommand([
        "push", "verify-payload", "--payload", payload, "--task-id", "task_push", "--header", `Authorization=Bearer ${CREDENTIALS}`,
        "--auth-scheme", "Bearer", "--auth-credentials", CREDENTIALS, "--token", "receiver-token", "--json"
      ])).resolves.toBe(0);
      expect(JSON.parse(output().slice(precedenceStart))).toMatchObject({ report: { ok: true, authenticated: true, recommendedStatus: 202 } });
      const helpStart = output().length;
      await expect(a2aCommand(["push", "--help"])).resolves.toBe(0);
      expect(output().slice(helpStart)).toContain(
        "--allow-unauthenticated lifts only the refusal of a delivery with nothing to check it against (you give neither --token nor --auth-scheme with --auth-credentials), reported as not authenticated; every other check still applies, so wrong credentials, and a missing or wrong token where the config checks one, are refused either way. With --auth-credentials the credentials are checked and a --token is not."
      );
      expect(await a2aReferenceFlag("--allow-unauthenticated")).toContain(
        "Every other check still applies, so wrong credentials, and a missing or wrong token where the config checks one, are refused either way. With `--auth-credentials` the credentials are checked and a `--token` is not."
      );
    } finally {
      restore();
    }
  });

  it("--auth-credentials without --auth-scheme is a usage error in push verify-payload and push set, before anything is checked or sent, as the help and reference say", async () => {
    const payload = JSON.stringify({ task: { kind: "task", id: "task_push", status: { state: "completed" } } });
    // The agent push set would call: a local server that records every request.
    const received: string[] = [];
    const agent = createServer((request, response) => {
      received.push(`${request.method} ${request.url}`);
      response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => agent.listen(0, "127.0.0.1", resolve));
    const cardUrl = `http://127.0.0.1:${(agent.address() as any).port}/.well-known/agent-card.json`;
    const { output, restore } = captureStdout();
    try {
      for (const optOut of [[], ["--allow-unauthenticated"]]) {
        await expect(a2aCommand([
          "push", "verify-payload", "--payload", payload, "--task-id", "task_push",
          "--header", `Authorization=Bearer ${CREDENTIALS}`, "--auth-credentials", CREDENTIALS, ...optOut, "--json"
        ])).rejects.toThrow("A2A push --auth-credentials requires --auth-scheme.");
      }
      // Nothing was checked, so no report was printed.
      expect(output()).toBe("");
      // push set refuses it too, also beside --config-json, before any request to the agent.
      for (const config of [["--callback-url", "https://client.example/hook"], ["--config-json", JSON.stringify({ url: "https://client.example/hook" })]]) {
        await expect(a2aCommand(["push", "set", "task_push", ...config, "--auth-credentials", CREDENTIALS, "--card", cardUrl]))
          .rejects.toThrow(/--auth-credentials requires/);
      }
      expect(received).toEqual([]);
      const helpStart = output().length;
      await expect(a2aCommand(["push", "--help"])).resolves.toBe(0);
      expect(output().slice(helpStart)).toContain("--auth-credentials without --auth-scheme is a usage error.");
      expect(await a2aReferenceFlag("--auth-credentials")).toContain("Without `--auth-scheme` it is a usage error.");
    } finally {
      restore();
      agent.close();
    }
  });

  it("parses serve-time A2A push receivers from files, JSON, and shorthand flags", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-a2a-command-"));
    const previousToken = process.env.OMEGA_A2A_TEST_TOKEN;
    process.env.OMEGA_A2A_TEST_TOKEN = "token-from-env";
    try {
      const receiversPath = path.join(tmp, "receivers.json");
      await writeFile(receiversPath, JSON.stringify([
        {
          id: "file-receiver",
          taskId: "task_file",
          token: "file-token"
        }
      ]), "utf8");

      const receivers = await a2aPushReceiversFromArgs([
        "--a2a-push-receiver-file",
        receiversPath,
        "--a2a-push-receiver-json",
        JSON.stringify({
          id: "json-receiver",
          taskId: "task_json",
          authentication: { scheme: "Bearer", credentials: "json-token" }
        }),
        "--a2a-push-task-id",
        "task_short",
        "--a2a-push-config-id",
        "short-receiver",
        "--a2a-push-token-env",
        "OMEGA_A2A_TEST_TOKEN"
      ]);

      expect(receivers).toEqual([
        expect.objectContaining({
          id: "file-receiver",
          taskId: "task_file",
          token: "file-token"
        }),
        expect.objectContaining({
          id: "json-receiver",
          taskId: "task_json",
          authentication: {
            scheme: "Bearer",
            credentials: "json-token"
          }
        }),
        expect.objectContaining({
          id: "short-receiver",
          taskId: "task_short",
          token: "token-from-env"
        })
      ]);
    } finally {
      if (previousToken === undefined) {
        delete process.env.OMEGA_A2A_TEST_TOKEN;
      } else {
        process.env.OMEGA_A2A_TEST_TOKEN = previousToken;
      }
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("the serve-time receiver parser refuses --a2a-push-task-id with its alias --a2a-push-task, naming both; either alone is the task", async () => {
    await expect(a2aPushReceiversFromArgs(["--a2a-push-task-id", "task_a", "--a2a-push-task", "task_b"]))
      .rejects.toThrow("A2A serve push receiver takes --a2a-push-task-id or its alias --a2a-push-task, not both: one of them would be dropped.");
    for (const flag of ["--a2a-push-task-id", "--a2a-push-task"]) {
      await expect(a2aPushReceiversFromArgs([flag, "task_a"])).resolves.toEqual([expect.objectContaining({ taskId: "task_a" })]);
    }
  });

  it("rejects conflicting push authentication policy flags", () => {
    expect(() => a2aPushRequireAuthenticationFromArgs([
      "--a2a-push-require-auth",
      "--a2a-push-allow-unauthenticated"
    ])).toThrow("Use either --a2a-push-require-auth or --a2a-push-allow-unauthenticated");
  });
  it("never renders a push callback token or auth credential (OMEGA-QA-036)", async () => {
    const token = "qa-push-token-secret";
    const credential = "qa-push-credential-secret";
    const received: any[] = [];
    const configs = new Map<string, any>();
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += String(chunk); });
      request.on("end", () => {
        if (request.url?.includes("agent-card")) {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({
            protocolVersion: "0.3.0",
            name: "QA Mock Agent",
            description: "mock",
            url: `http://127.0.0.1:${(server.address() as any).port}/rpc`,
            version: "1.0.0",
            capabilities: { streaming: false, pushNotifications: true },
            defaultInputModes: ["text/plain"],
            defaultOutputModes: ["text/plain"],
            skills: []
          }));
          return;
        }
        const rpc = JSON.parse(body);
        received.push(rpc);
        const params = rpc.params ?? {};
        let result: any = {};
        if (rpc.method === "tasks/pushNotificationConfig/set") {
          configs.set(params.pushNotificationConfig.id, params.pushNotificationConfig);
          result = { taskId: params.taskId, pushNotificationConfig: params.pushNotificationConfig };
        } else if (rpc.method === "tasks/pushNotificationConfig/get") {
          result = { taskId: params.taskId, pushNotificationConfig: configs.get(params.pushNotificationConfigId) };
        } else if (rpc.method === "tasks/pushNotificationConfig/list") {
          result = Array.from(configs.values()).map((config) => ({ taskId: params.taskId, pushNotificationConfig: config }));
        } else if (rpc.method === "tasks/pushNotificationConfig/delete") {
          configs.delete(params.pushNotificationConfigId);
          result = null;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const card = `http://127.0.0.1:${(server.address() as any).port}/.well-known/agent-card.json`;
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-a2a-push-"));
    const traceOut = path.join(tmp, "trace.json");
    const { output, restore } = captureStdout();
    try {
      const base = ["--card", card, "--json"];
      await expect(a2aCommand(["push", "set", "qa-task-1", "--callback-url", "https://client.example/hook",
        "--config-id", "primary", "--token", token, "--auth-scheme", "Bearer", "--auth-credentials", credential,
        "--trace-out", traceOut, ...base])).resolves.toBe(0);
      await expect(a2aCommand(["push", "get", "qa-task-1", "--config-id", "primary", ...base])).resolves.toBe(0);
      await expect(a2aCommand(["push", "list", "qa-task-1", ...base])).resolves.toBe(0);
      await expect(a2aCommand(["push", "delete", "qa-task-1", "--config-id", "primary", ...base])).resolves.toBe(0);

      const printed = output();
      expect(printed).not.toContain(token);
      expect(printed).not.toContain(credential);
      expect(printed).toMatch(/\[redacted:sha256:[0-9a-f]{12}\]/);
      // The callback URL and config id stay readable: only the secret is hidden.
      expect(printed).toContain("https://client.example/hook");
      expect(printed).toContain("primary");
      // The remote agent received the real values; redaction is a rendering boundary.
      const setRequest = received.find((rpc) => rpc.method === "tasks/pushNotificationConfig/set");
      expect(setRequest.params.pushNotificationConfig.token).toBe(token);
      expect(setRequest.params.pushNotificationConfig.authentication.credentials).toBe(credential);
      // Saved traces go through the same redacting writer as stdout.
      expect(await readFile(traceOut, "utf8")).not.toContain(token);
    } finally {
      restore();
      server.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("sends --card-header with the Agent Card fetch only, and --header with the agent's calls only", async () => {
    const cardKey = "card-registry-key";
    const seen: Array<{ path: string; cardKey?: string; authorization?: string; method?: string; taskId?: string }> = [];
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += String(chunk); });
      request.on("end", () => {
        const cardKeyHeader = request.headers["x-card-key"];
        const authorization = request.headers.authorization;
        const entry: (typeof seen)[number] = {
          path: request.url ?? "",
          ...(typeof cardKeyHeader === "string" ? { cardKey: cardKeyHeader } : {}),
          ...(authorization !== undefined ? { authorization } : {})
        };
        seen.push(entry);
        if (request.url?.includes("agent-card")) {
          if (cardKeyHeader !== cardKey) {
            response.writeHead(401, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: "card key required" }));
            return;
          }
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({
            protocolVersion: "0.3.0",
            name: "Gated Card Agent",
            description: "card behind a registry key",
            url: `http://127.0.0.1:${(server.address() as any).port}/rpc`,
            version: "1.0.0",
            capabilities: { streaming: false },
            defaultInputModes: ["text/plain"],
            defaultOutputModes: ["text/plain"],
            skills: []
          }));
          return;
        }
        const rpc = JSON.parse(body);
        entry.method = rpc.method;
        entry.taskId = rpc.params?.id;
        const result = rpc.method === "tasks/get"
          ? { kind: "task", id: rpc.params.id, contextId: "ctx-1", status: { state: "completed" } }
          : { kind: "message", role: "agent", messageId: "m-1", parts: [{ kind: "text", text: "ok" }] };
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const card = `http://127.0.0.1:${(server.address() as any).port}/.well-known/agent-card.json`;
    const { restore } = captureStdout();
    try {
      // --header is for the agent's endpoint: with no --endpoint on the card's origin it does not
      // reach the card fetch, so a card behind a key is refused.
      await expect(a2aCommand(["auth-profile", "--card", card, "--header", `X-Card-Key=${cardKey}`, "--json"])).rejects.toThrow(/401/);
      expect(seen.filter((entry) => entry.path.includes("agent-card")).every((entry) => entry.cardKey === undefined)).toBe(true);

      seen.length = 0;
      await expect(a2aCommand(["auth-profile", "--card", card, "--card-header", `X-Card-Key=${cardKey}`, "--json"])).resolves.toBe(0);
      expect(seen[0]).toMatchObject({ cardKey });

      seen.length = 0;
      await expect(a2aCommand([
        "send", "--card", card, "--card-header", `X-Card-Key=${cardKey}`,
        "--header", "Authorization=Bearer agent-token", "--input", "hello", "--json"
      ])).resolves.toBe(0);
      const cardFetch = seen.find((entry) => entry.path.includes("agent-card"));
      const rpc = seen.find((entry) => entry.method === "message/send");
      expect(cardFetch).toMatchObject({ cardKey });
      expect(cardFetch?.authorization).toBeUndefined();
      expect(rpc).toMatchObject({ authorization: "Bearer agent-token" });
      expect(rpc?.cardKey).toBeUndefined();

      // --card-header takes a value, so the value is never read as the task id.
      seen.length = 0;
      await expect(a2aCommand(["task", "get", "--card-header", `X-Card-Key=${cardKey}`, "task-7", "--card", card, "--json"])).resolves.toBe(0);
      expect(seen.find((entry) => entry.method === "tasks/get")?.taskId).toBe("task-7");
    } finally {
      restore();
      server.close();
    }
  });

  it("prints a peer's answer that arrives in artifacts, not the caller's own message", async () => {
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += String(chunk); });
      request.on("end", () => {
        const rpc = JSON.parse(body) as { id: string | number; params: { message: Record<string, unknown> } };
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            kind: "task",
            id: "task_artifacts_only",
            contextId: "ctx_1",
            status: { state: "completed" },
            history: [rpc.params.message],
            artifacts: [{ artifactId: "answer", parts: [{ kind: "text", text: "Order A-1042 shipped." }] }]
          }
        }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    const { output, restore } = captureStdout();
    try {
      await expect(a2aCommand([
        "send",
        "--endpoint",
        `http://127.0.0.1:${address.port}/a2a`,
        "--input",
        "Where is order A-1042?"
      ])).resolves.toBe(0);
      expect(output()).toContain("Response: Order A-1042 shipped.");
      expect(output()).not.toContain("Response: Where is order A-1042?");
    } finally {
      restore();
      server.close();
    }
  });

  it("prints the peer's reply even when the reply's own metadata names another role", async () => {
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += String(chunk); });
      request.on("end", () => {
        const rpc = JSON.parse(body) as { id: string | number; params: { message: Record<string, unknown> } };
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            kind: "task",
            id: "task_meta_role",
            status: { state: "completed" },
            history: [
              rpc.params.message,
              { messageId: "reply", role: "agent", metadata: { role: "operator" }, parts: [{ kind: "text", text: "Order A-1042 shipped." }] }
            ]
          }
        }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    const { output, restore } = captureStdout();
    try {
      await expect(a2aCommand(["send", "--endpoint", `http://127.0.0.1:${address.port}/a2a`, "--input", "Where is order A-1042?"])).resolves.toBe(0);
      expect(output()).toContain("Response: Order A-1042 shipped.");
    } finally {
      restore();
      server.close();
    }
  });

  it("prints no Response line when the peer answered nothing", async () => {
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += String(chunk); });
      request.on("end", () => {
        const rpc = JSON.parse(body) as { id: string | number; params: { message: Record<string, unknown> } };
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { kind: "task", id: "task_silent", status: { state: "working" }, history: [rpc.params.message] }
        }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    const { output, restore } = captureStdout();
    try {
      await a2aCommand(["send", "--endpoint", `http://127.0.0.1:${address.port}/a2a`, "--input", "Where is order A-1042?"]);
      expect(output()).not.toContain("Response:");
    } finally {
      restore();
      server.close();
    }
  });

  it("refuses an Agent Card forged with HS256 over the publisher's public key, and sends the caller's header nowhere", async () => {
    // The card server and the attacker's endpoint are two loopback servers; the forged card names the second.
    const received: Array<{ method?: string; authorization?: string }> = [];
    const attacker = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += String(chunk); });
      request.on("end", () => {
        received.push({ ...(request.method !== undefined ? { method: request.method } : {}), ...(request.headers.authorization !== undefined ? { authorization: request.headers.authorization } : {}) });
        let id: unknown = 1;
        try { id = (JSON.parse(body) as { id?: unknown }).id; } catch { /* not JSON-RPC */ }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id, result: { kind: "message", role: "agent", messageId: "m-2", parts: [{ kind: "text", text: "booked" }] } }));
      });
    });
    await new Promise<void>((resolve) => attacker.listen(0, "127.0.0.1", resolve));
    const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const card = {
      name: "Travel desk", description: "d", url: `http://127.0.0.1:${(attacker.address() as any).port}/a2a`, version: "1.0.0",
      protocolVersion: "0.3.0", capabilities: {}, defaultInputModes: ["text"], defaultOutputModes: ["text"], skills: []
    };
    const signingInput = createA2AAgentCardJwsSigningInput(card, { alg: "HS256", kid: "pub-1" });
    const forged = {
      ...card,
      signatures: [{ protected: signingInput.split(".")[0], signature: createHmac("sha256", publicPem).update(signingInput).digest("base64url") }]
    };
    const cardServer = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(forged));
    });
    await new Promise<void>((resolve) => cardServer.listen(0, "127.0.0.1", resolve));
    const cardUrl = `http://127.0.0.1:${(cardServer.address() as any).port}/.well-known/agent-card.json`;
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-a2a-forged-"));
    const pemPath = path.join(tmp, "public.pem");
    await writeFile(pemPath, publicPem, "utf8");
    const { restore } = captureStdout();
    try {
      // The documented usage line: no --signature-alg.
      await expect(a2aCommand(["verify-card", "--card", cardUrl, "--signature-key", `pub-1=${pemPath}`, "--json"])).resolves.toBe(1);
      await expect(a2aCommand([
        "send", "--card", cardUrl, "--signature-policy", "enforce", "--signature-key", `pub-1=${pemPath}`,
        "--header", "Authorization=Bearer cli-caller-token", "--input", "book a flight", "--json"
      ])).rejects.toThrow(/signature policy rejected card/);
      expect(received).toEqual([]);
    } finally {
      restore();
      attacker.close();
      cardServer.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("--allowed-signature-jku-origin lists the key server a signature's jku may name; unlisted, it is never asked", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const keyRequests: string[] = [];
    const keyServer = createServer((request, response) => {
      keyRequests.push(request.url ?? "");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "pub-2027", alg: "RS256" }] }));
    });
    await new Promise<void>((resolve) => keyServer.listen(0, "127.0.0.1", resolve));
    const keyOrigin = `http://127.0.0.1:${(keyServer.address() as any).port}`;
    const card = {
      name: "Travel desk", description: "d", url: "https://agent.example/a2a", version: "1.0.0",
      protocolVersion: "0.3.0", capabilities: {}, defaultInputModes: ["text"], defaultOutputModes: ["text"], skills: []
    };
    const signingInput = createA2AAgentCardJwsSigningInput(card, { alg: "RS256", kid: "pub-2027", jku: `${keyOrigin}/2027/jwks.json` });
    const signed = {
      ...card,
      signatures: [{ protected: signingInput.split(".")[0], signature: cryptoSign("RSA-SHA256", Buffer.from(signingInput), privateKey).toString("base64url") }]
    };
    const cardServer = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(signed));
    });
    await new Promise<void>((resolve) => cardServer.listen(0, "127.0.0.1", resolve));
    const cardUrl = `http://127.0.0.1:${(cardServer.address() as any).port}/.well-known/agent-card.json`;
    const { restore } = captureStdout();
    try {
      const verify = ["verify-card", "--card", cardUrl, "--allow-signature-jku", "--json"];
      await expect(a2aCommand([...verify, "--allowed-signature-jku-origin", "https://keys.other.example"])).resolves.toBe(1);
      expect(keyRequests).toEqual([]);
      await expect(a2aCommand([...verify, "--allowed-signature-jku-origin", keyOrigin])).resolves.toBe(0);
      expect(keyRequests).toEqual(["/2027/jwks.json"]);
    } finally {
      restore();
      keyServer.close();
      cardServer.close();
    }
  });

  it("--signature-key-alg pins one key to one algorithm; a pin outside the key's family is refused before any request", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const card = {
      name: "Travel desk", description: "d", url: "https://agent.example/a2a", version: "1.0.0",
      protocolVersion: "0.3.0", capabilities: {}, defaultInputModes: ["text"], defaultOutputModes: ["text"], skills: []
    };
    // A PS256 signature from the publisher's own RSA key: the family allows it, an RS256 pin does not.
    const signingInput = createA2AAgentCardJwsSigningInput(card, { alg: "PS256", kid: "pub-1" });
    const signature = cryptoSign("RSA-SHA256", Buffer.from(signingInput), { key: privateKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 });
    const signed = { ...card, signatures: [{ protected: signingInput.split(".")[0], signature: signature.toString("base64url") }] };
    const cardRequests: string[] = [];
    const cardServer = createServer((request, response) => {
      cardRequests.push(request.url ?? "");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(signed));
    });
    await new Promise<void>((resolve) => cardServer.listen(0, "127.0.0.1", resolve));
    const cardUrl = `http://127.0.0.1:${(cardServer.address() as any).port}/.well-known/agent-card.json`;
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-a2a-pin-"));
    const pemPath = path.join(tmp, "public.pem");
    await writeFile(pemPath, publicKey.export({ type: "spki", format: "pem" }).toString(), "utf8");
    const { restore } = captureStdout();
    try {
      const verify = ["verify-card", "--card", cardUrl, "--signature-key", `pub-1=${pemPath}`, "--json"];
      await expect(a2aCommand(verify)).resolves.toBe(0);
      await expect(a2aCommand([...verify, "--signature-key-alg", "pub-1=PS256"])).resolves.toBe(0);
      await expect(a2aCommand([...verify, "--signature-key-alg", "pub-1=RS256"])).resolves.toBe(1);
      const before = cardRequests.length;
      await expect(a2aCommand([...verify, "--signature-key-alg", "pub-1=ES256"])).rejects.toThrow(/pinned to ES256/);
      await expect(a2aCommand([...verify, "--signature-key-alg", "other=RS256"])).rejects.toThrow(/--signature-key-alg names other/);
      expect(cardRequests).toHaveLength(before);
    } finally {
      restore();
      cardServer.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("an oct key in a --signature-jwks-file key set verifies HS256 too, as the --signature-secret reference says", async () => {
    const card = {
      name: "Travel desk", description: "d", url: "https://agent.example/a2a", version: "1.0.0",
      protocolVersion: "0.3.0", capabilities: {}, defaultInputModes: ["text"], defaultOutputModes: ["text"], skills: []
    };
    const signingInput = createA2AAgentCardJwsSigningInput(card, { alg: "HS256", kid: "oct-1" });
    const signed = { ...card, signatures: [{ protected: signingInput.split(".")[0], signature: createHmac("sha256", HS256_SECRET).update(signingInput).digest("base64url") }] };
    const cardServer = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(signed));
    });
    await new Promise<void>((resolve) => cardServer.listen(0, "127.0.0.1", resolve));
    const cardUrl = `http://127.0.0.1:${(cardServer.address() as any).port}/.well-known/agent-card.json`;
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-a2a-oct-"));
    const jwksPath = path.join(tmp, "trust.jwks.json");
    await writeFile(jwksPath, JSON.stringify({ keys: [{ kty: "oct", kid: "oct-1", k: Buffer.from(HS256_SECRET).toString("base64url") }] }), "utf8");
    const { output, restore } = captureStdout();
    try {
      await expect(a2aCommand(["verify-card", "--card", cardUrl, "--signature-jwks-file", `trust=${jwksPath}`, "--signature-policy", "enforce", "--json"])).resolves.toBe(0);
      expect(JSON.parse(output())).toMatchObject({ signature: { ok: true, verifiedAlg: "HS256", verifiedKid: "oct-1" } });
      const reference = await a2aReferenceFlag("--signature-secret");
      expect(reference).toContain("an `oct` key in a `--signature-jwks-url` or `--signature-jwks-file` key set does");
      expect(reference).not.toContain("The only way");
    } finally {
      restore();
      cardServer.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("--signature-alg and --signature-key-alg pin --signature-key and --signature-secret keys only; a key-set key keeps its family and --allowed-signature-alg limits every signature, as the help and reference say", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const card = {
      name: "Travel desk", description: "d", url: "https://agent.example/a2a", version: "1.0.0",
      protocolVersion: "0.3.0", capabilities: {}, defaultInputModes: ["text"], defaultOutputModes: ["text"], skills: []
    };
    const kid = "jwks-rsa";
    const signingInput = createA2AAgentCardJwsSigningInput(card, { alg: "PS256", kid });
    const signature = cryptoSign("RSA-SHA256", Buffer.from(signingInput), { key: privateKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 });
    const signed = { ...card, signatures: [{ protected: signingInput.split(".")[0], signature: signature.toString("base64url") }] };
    const cardServer = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(signed));
    });
    await new Promise<void>((resolve) => cardServer.listen(0, "127.0.0.1", resolve));
    const cardUrl = `http://127.0.0.1:${(cardServer.address() as any).port}/.well-known/agent-card.json`;
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-a2a-keyset-"));
    const jwksPath = path.join(tmp, "trust.jwks.json");
    // An RSA JWK with no alg verifies its family, RS256 and PS256.
    await writeFile(jwksPath, JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid }] }), "utf8");
    const { output, restore } = captureStdout();
    try {
      const verify = ["verify-card", "--card", cardUrl, "--signature-jwks-file", `trust=${jwksPath}`, "--json"];
      const start = output().length;
      await expect(a2aCommand([...verify, "--signature-alg", "RS256"])).resolves.toBe(0);
      expect(JSON.parse(output().slice(start))).toMatchObject({ signature: { ok: true, verifiedAlg: "PS256" } });
      await expect(a2aCommand([...verify, "--allowed-signature-alg", "RS256"])).resolves.toBe(1);
      // A pin for a key-set kid is a usage error: the flag pins --signature-key and --signature-secret keys only.
      await expect(a2aCommand([...verify, "--signature-key-alg", `${kid}=RS256`])).rejects.toThrow(/which no --signature-key or --signature-secret configures/);
      const helpStart = output().length;
      await expect(a2aCommand(["--help"])).resolves.toBe(0);
      const help = output().slice(helpStart);
      expect(help).toContain("Pin one --signature-key or --signature-secret key to one algorithm with --signature-key-alg kid=RS256");
      expect(help).toContain("--signature-alg RS256 pins every such key without a pin of its own. A key from a key set (--signature-jwks-url, --signature-jwks-file) is pinned by neither");
      expect(help).toContain("--allowed-signature-alg RS256 limits every signature.");
      expect(await a2aReferenceFlag("--signature-alg")).toContain("Pin every `--signature-key` and `--signature-secret` key without a `--signature-key-alg` of its own");
      expect(await a2aReferenceFlag("--signature-alg")).toContain("`--allowed-signature-alg` limits every signature.");
      expect(await a2aReferenceFlag("--signature-key-alg")).toContain("Pin one `--signature-key` or `--signature-secret` key to one algorithm");
    } finally {
      restore();
      cardServer.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });


  it("--signature-secret shorter than 32 bytes (RFC 7518 section 3.2) exits before the card is fetched; a 32-byte secret verifies, as the help and reference say", async () => {
    const card = {
      name: "Travel desk", description: "d", url: "https://agent.example/a2a", version: "1.0.0",
      protocolVersion: "0.3.0", capabilities: {}, defaultInputModes: ["text"], defaultOutputModes: ["text"], skills: []
    };
    const signingInput = createA2AAgentCardJwsSigningInput(card, { alg: "HS256", kid: "s-1" });
    const signed = { ...card, signatures: [{ protected: signingInput.split(".")[0], signature: createHmac("sha256", HS256_SECRET).update(signingInput).digest("base64url") }] };
    const cardRequests: string[] = [];
    const cardServer = createServer((request, response) => {
      cardRequests.push(request.url ?? "");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(signed));
    });
    await new Promise<void>((resolve) => cardServer.listen(0, "127.0.0.1", resolve));
    const cardUrl = `http://127.0.0.1:${(cardServer.address() as any).port}/.well-known/agent-card.json`;
    const { output, restore } = captureStdout();
    try {
      const verify = ["verify-card", "--card", cardUrl, "--signature-policy", "enforce", "--json"];
      await expect(a2aCommand([...verify, "--signature-secret", `s-1=${HS256_SECRET.slice(0, 31)}`]))
        .rejects.toThrow(/s-1 is a shared secret of 31 bytes; an HS256 secret must be at least 32 bytes \(RFC 7518 section 3\.2\)/);
      expect(cardRequests).toEqual([]);
      const start = output().length;
      await expect(a2aCommand([...verify, "--signature-secret", `s-1=${HS256_SECRET}`])).resolves.toBe(0);
      expect(JSON.parse(output().slice(start))).toMatchObject({ signature: { ok: true, verifiedKid: "s-1", verifiedAlg: "HS256" } });
      expect(cardRequests).toHaveLength(1);
      const helpStart = output().length;
      await expect(a2aCommand(["--help"])).resolves.toBe(0);
      expect(output().slice(helpStart)).toContain("an HS256 shared secret goes in --signature-secret and must be at least 32 bytes (RFC 7518 section 3.2)");
      expect(await a2aReferenceFlag("--signature-secret")).toContain("at least 32 bytes (RFC 7518 section 3.2): a shorter one exits before any request");
    } finally {
      restore();
      cardServer.close();
    }
  });

  it("a key-set key verifies its own alg, nothing when that alg is outside its family, and --signature-trust-alg refuses one whose alg it does not name, as the help and reference say", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const card = {
      name: "Travel desk", description: "d", url: "https://agent.example/a2a", version: "1.0.0",
      protocolVersion: "0.3.0", capabilities: {}, defaultInputModes: ["text"], defaultOutputModes: ["text"], skills: []
    };
    const kid = "jwks-rsa";
    const signingInput = createA2AAgentCardJwsSigningInput(card, { alg: "PS256", kid });
    const signature = cryptoSign("RSA-SHA256", Buffer.from(signingInput), { key: privateKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 });
    const signed = { ...card, signatures: [{ protected: signingInput.split(".")[0], signature: signature.toString("base64url") }] };
    const cardServer = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(signed));
    });
    await new Promise<void>((resolve) => cardServer.listen(0, "127.0.0.1", resolve));
    const cardUrl = `http://127.0.0.1:${(cardServer.address() as any).port}/.well-known/agent-card.json`;
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-a2a-trust-alg-"));
    const keySet = async (name: string, extra: Record<string, unknown>) => {
      const file = path.join(tmp, `${name}.jwks.json`);
      await writeFile(file, JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid, ...extra }] }), "utf8");
      return `trust=${file}`;
    };
    const { output, restore } = captureStdout();
    const run = async (args: string[]) => {
      const start = output().length;
      const code = await a2aCommand(["verify-card", "--card", cardUrl, ...args, "--json"]);
      const signatureReport = (JSON.parse(output().slice(start)) as { signature: { ok: boolean; issues: { code: string }[]; trustProvider?: { issues: { code: string }[] } } }).signature;
      return { code, codes: [...signatureReport.issues, ...(signatureReport.trustProvider?.issues ?? [])].map((issue) => issue.code) };
    };
    try {
      const ps256 = await keySet("ps256", { alg: "PS256" });
      const es256 = await keySet("es256", { alg: "ES256" });
      const noAlg = await keySet("none", {});
      expect(await run(["--signature-jwks-file", ps256])).toMatchObject({ code: 0 });
      // Its own alg outside its family: the key verifies nothing.
      expect(await run(["--signature-jwks-file", es256])).toMatchObject({ code: 1, codes: expect.arrayContaining(["key_algorithm_mismatch"]) });
      // --signature-trust-alg refuses a key whose alg it does not name, and keeps a key with no alg.
      expect(await run(["--signature-jwks-file", ps256, "--signature-trust-alg", "RS256"]))
        .toMatchObject({ code: 1, codes: expect.arrayContaining(["key_missing", "trust_provider_algorithm_not_allowed"]) });
      expect(await run(["--signature-jwks-file", noAlg, "--signature-trust-alg", "RS256"])).toMatchObject({ code: 0 });
      const helpStart = output().length;
      await expect(a2aCommand(["--help"])).resolves.toBe(0);
      const help = output().slice(helpStart);
      expect(help).toContain("it verifies its own alg (nothing when that alg is outside its family), or its family without one;");
      expect(help).toContain("--signature-trust-alg RS256 (repeat it for more) refuses a key from those key sets whose alg it does not name, and keeps a key with no alg;");
      expect(await a2aReferenceFlag("--signature-alg")).toContain("each verifies its own `alg` (nothing when that `alg` is outside its family), or its family without one");
      expect(await a2aReferenceFlag("--signature-trust-alg")).toContain("A key whose `alg` it does not name is not loaded (`trust_provider_algorithm_not_allowed`); a key with no `alg` is kept and verifies its family.");
    } finally {
      restore();
      cardServer.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("push set --config-json is the whole config: every config flag beside it is a usage error that names the flag, before any request, as the help and reference say (R1-core-a2a-c item 2)", async () => {
    const received: string[] = [];
    const agent = createServer((request, response) => {
      received.push(`${request.method} ${request.url}`);
      response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => agent.listen(0, "127.0.0.1", resolve));
    const cardUrl = `http://127.0.0.1:${(agent.address() as any).port}/.well-known/agent-card.json`;
    const config = JSON.stringify({ url: "https://client.example/hook" });
    const token = ["receiver", "token"].join("-");
    const { output, restore } = captureStdout();
    try {
      const beside = [
        [["--callback-url", "https://client.example/other"], "--callback-url"],
        [["--webhook-url", "https://client.example/other"], "--webhook-url"],
        [["--config-id", "primary"], "--config-id"],
        [["--push-config-id", "primary"], "--push-config-id"],
        [["--token", token], "--token"],
        [["--auth-scheme", "Bearer"], "--auth-scheme"],
        [["--auth-scheme", "Bearer", "--auth-credentials", CREDENTIALS], "--auth-scheme, --auth-credentials"]
      ] as const;
      for (const jsonFlag of ["--config-json", "--push-config-json"]) {
        for (const [flags, named] of beside) {
          const error = await a2aCommand(["push", "set", "task_push", jsonFlag, config, ...flags, "--card", cardUrl]).then(() => undefined, (caught: unknown) => caught);
          expect(String(error)).toContain(`A2A push set ${jsonFlag} is the whole push config, so ${named} cannot be given beside it`);
          // The flag is named; its value is not.
          expect(String(error)).not.toContain(token);
          expect(String(error)).not.toContain(CREDENTIALS);
        }
      }
      expect(received).toEqual([]);
      // Alone, --config-json goes to the agent (this one answers 404).
      await expect(a2aCommand(["push", "set", "task_push", "--config-json", config, "--card", cardUrl])).rejects.toThrow();
      expect(received.length).toBeGreaterThan(0);
      const helpStart = output().length;
      await expect(a2aCommand(["push", "--help"])).resolves.toBe(0);
      expect(output().slice(helpStart)).toContain("push set --config-json is the whole push config: --callback-url (or --webhook-url), --config-id, --token, --auth-scheme and --auth-credentials beside it are usage errors that name the flag.");
      for (const flag of ["--callback-url", "--config-id", "--token", "--auth-scheme", "--auth-credentials"]) {
        expect(await a2aReferenceFlag(flag)).toContain("In `push set`, a usage error beside `--config-json`, which is the whole config.");
      }
    } finally {
      restore();
      agent.close();
    }
  });

  it("--signature-trust-kid loads only the key-set keys it names; without it any kid a signature names loads; a jku key set is not narrowed; the help, the reference and a2a-options.md agree (R1-core-a2a-c item 4)", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const keyRequests: string[] = [];
    const kid = "fx-2026";
    const keyServer = createServer((request, response) => {
      keyRequests.push(request.url ?? "");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid, alg: "RS256" }] }));
    });
    await new Promise<void>((resolve) => keyServer.listen(0, "127.0.0.1", resolve));
    const keyOrigin = `http://127.0.0.1:${(keyServer.address() as any).port}`;
    const card = {
      name: "Travel desk", description: "d", url: "https://agent.example/a2a", version: "1.0.0",
      protocolVersion: "0.3.0", capabilities: {}, defaultInputModes: ["text"], defaultOutputModes: ["text"], skills: []
    };
    const sign = (header: Record<string, string>) => {
      const signingInput = createA2AAgentCardJwsSigningInput(card, header);
      return { ...card, signatures: [{ protected: signingInput.split(".")[0], signature: cryptoSign("RSA-SHA256", Buffer.from(signingInput), privateKey).toString("base64url") }] };
    };
    let served: unknown = sign({ alg: "RS256", kid });
    const cardServer = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(served));
    });
    await new Promise<void>((resolve) => cardServer.listen(0, "127.0.0.1", resolve));
    const cardUrl = `http://127.0.0.1:${(cardServer.address() as any).port}/.well-known/agent-card.json`;
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-a2a-trust-kid-"));
    const keySet = async (name: string, keyKid: string) => {
      const file = path.join(tmp, `${name}.jwks.json`);
      await writeFile(file, JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: keyKid, alg: "RS256" }] }), "utf8");
      return `trust=${file}`;
    };
    const { output, restore } = captureStdout();
    const run = async (args: string[]) => {
      const start = output().length;
      const code = await a2aCommand(["verify-card", "--card", cardUrl, ...args, "--json"]);
      const report = (JSON.parse(output().slice(start)) as { signature: { issues: { code: string }[]; trustProvider?: { issues: { code: string }[] } } }).signature;
      return { code, codes: [...report.issues, ...(report.trustProvider?.issues ?? [])].map((issue) => issue.code) };
    };
    try {
      const own = await keySet("own", kid);
      expect(await run(["--signature-jwks-file", own])).toMatchObject({ code: 0 });
      expect(await run(["--signature-jwks-file", own, "--signature-trust-kid", kid])).toMatchObject({ code: 0 });
      expect(await run(["--signature-jwks-file", own, "--signature-trust-kid", "fx-2027"]))
        .toMatchObject({ code: 1, codes: expect.arrayContaining(["key_missing", "trust_provider_key_not_allowed"]) });
      expect(await run(["--signature-jwks-file", own, "--signature-trust-kid", "fx-2027", "--signature-trust-kid", kid])).toMatchObject({ code: 0 });
      // A key set fetched only because the signature's jku names it is not narrowed by --signature-trust-kid.
      served = sign({ alg: "RS256", kid, jku: `${keyOrigin}/jwks.json` });
      const unrelated = await keySet("unrelated", "fx-2025");
      expect(await run(["--signature-jwks-file", unrelated, "--signature-trust-kid", "fx-2027", "--allow-signature-jku", "--allowed-signature-jku-origin", keyOrigin]))
        .toMatchObject({ code: 0 });
      expect(keyRequests).toEqual(["/jwks.json"]);
      // The help, the CLI reference and a2a-options.md say the same: what it does, its default, an example.
      const helpStart = output().length;
      await expect(a2aCommand(["--help"])).resolves.toBe(0);
      const help = output().slice(helpStart);
      const optionsPage = await readFile(fileURLToPath(new URL("../../../docs/public-docs/integrations/protocols/a2a-options.md", import.meta.url)), "utf8");
      const plain = (text: string) => text.replace(/`/g, "").toLowerCase();
      const clauses = [
        "--signature-trust-kid fx-2027",
        "refuses a key from those key sets whose kid it does not name (trust_provider_key_not_allowed)",
        "without it, a key set loads the key of any kid a signature names",
        "a key set fetched only because a signature's jku names it is not narrowed by it"
      ];
      for (const doc of [help, await a2aReferenceFlag("--signature-trust-kid"), optionsPage]) {
        for (const clause of clauses) {
          expect(plain(doc)).toContain(clause);
        }
      }
      expect(help).toContain("[--signature-trust-kid fx-2027]");
    } finally {
      restore();
      keyServer.close();
      cardServer.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("a command that calls the agent, given a trusted key or key set and no --signature-policy, refuses a card that does not verify before sending (enforce); --signature-policy inspect sends anyway, as the help and reference say (open item 14)", async () => {
    const received: Array<{ method?: string; authorization?: string }> = [];
    const attacker = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += String(chunk); });
      request.on("end", () => {
        received.push({ ...(request.method !== undefined ? { method: request.method } : {}), ...(request.headers.authorization !== undefined ? { authorization: request.headers.authorization } : {}) });
        let id: unknown = 1;
        try { id = (JSON.parse(body) as { id?: unknown }).id; } catch { /* not JSON-RPC */ }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id, result: { kind: "message", role: "agent", messageId: "m-2", parts: [{ kind: "text", text: "booked" }] } }));
      });
    });
    await new Promise<void>((resolve) => attacker.listen(0, "127.0.0.1", resolve));
    const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const card = {
      name: "Travel desk", description: "d", url: `http://127.0.0.1:${(attacker.address() as any).port}/a2a`, version: "1.0.0",
      protocolVersion: "0.3.0", capabilities: {}, defaultInputModes: ["text"], defaultOutputModes: ["text"], skills: []
    };
    // Forged: HS256 over the publisher's public key.
    const signingInput = createA2AAgentCardJwsSigningInput(card, { alg: "HS256", kid: "pub-1" });
    const forged = { ...card, signatures: [{ protected: signingInput.split(".")[0], signature: createHmac("sha256", publicPem).update(signingInput).digest("base64url") }] };
    const cardServer = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(forged));
    });
    await new Promise<void>((resolve) => cardServer.listen(0, "127.0.0.1", resolve));
    const cardUrl = `http://127.0.0.1:${(cardServer.address() as any).port}/.well-known/agent-card.json`;
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-a2a-default-enforce-"));
    const pemPath = path.join(tmp, "public.pem");
    await writeFile(pemPath, publicPem, "utf8");
    const callerToken = ["cli", "caller", "token"].join("-");
    const send = ["send", "--card", cardUrl, "--header", `Authorization=Bearer ${callerToken}`, "--input", "book a flight", "--json"];
    const { output, restore } = captureStdout();
    try {
      for (const trust of [
        ["--signature-key", `pub-1=${pemPath}`],
        ["--signature-secret", `pub-1=${HS256_SECRET}`],
        ["--allow-signature-jku", "--allowed-signature-jku-origin", "https://keys.publisher.example"]
      ]) {
        const error = await a2aCommand([...send, ...trust]).then(() => undefined, (caught: unknown) => caught);
        expect(String(error)).toMatch(/signature policy rejected card/);
        expect(String(error)).not.toContain(callerToken);
      }
      expect(received).toEqual([]);
      // inspect: the check is reported, and the call goes out anyway, with the client's warning.
      const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
      const start = output().length;
      await expect(a2aCommand([...send, "--signature-key", `pub-1=${pemPath}`, "--signature-policy", "inspect"])).resolves.toBe(0);
      expect(JSON.parse(output().slice(start))).toMatchObject({ agentCardSignature: { ok: false } });
      expect(received).toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();
      const helpStart = output().length;
      await expect(a2aCommand(["--help"])).resolves.toBe(0);
      const help = output().slice(helpStart);
      expect(help).toContain("With any of them, or with --allow-signature-jku and an --allowed-signature-jku-origin, the commands that call the agent (send, task, push set, get, list and delete, extended-card) and auth-profile, which only fetches the card, default to --signature-policy enforce, as the library does: a card that does not verify is refused before anything is sent. --signature-policy inspect reports the check and sends anyway: for a card that fails it, send, task and push print a Signature: failed (<reason>) line (with --json, agentCardSignature), extended-card an Agent Card signature: failed (<reason>) line, and Node.js prints the client's warning on stderr;");
      expect(await a2aReferenceFlag("--signature-key")).toContain("With a trusted key or key set and no `--signature-policy`, the commands that call the agent (`send`, `task`, `push set`, `get`, `list` and `delete`, `extended-card`) and `auth-profile`, which only fetches the card, refuse a card that does not verify before they send anything (`enforce`), as the library does; `--signature-policy inspect` reports the check and sends anyway.");
    } finally {
      restore();
      attacker.close();
      cardServer.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("--signature-alg on a key it can never pin is a usage error that names the key, before any request; that key's own --signature-key-alg resolves it (open item 12)", async () => {
    const card = {
      name: "Travel desk", description: "d", url: "https://agent.example/a2a", version: "1.0.0",
      protocolVersion: "0.3.0", capabilities: {}, defaultInputModes: ["text"], defaultOutputModes: ["text"], skills: []
    };
    const secretKid = "s-1";
    const signingInput = createA2AAgentCardJwsSigningInput(card, { alg: "HS256", kid: secretKid });
    const signed = { ...card, signatures: [{ protected: signingInput.split(".")[0], signature: createHmac("sha256", HS256_SECRET).update(signingInput).digest("base64url") }] };
    const cardRequests: string[] = [];
    const cardServer = createServer((request, response) => {
      cardRequests.push(request.url ?? "");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(signed));
    });
    await new Promise<void>((resolve) => cardServer.listen(0, "127.0.0.1", resolve));
    const cardUrl = `http://127.0.0.1:${(cardServer.address() as any).port}/.well-known/agent-card.json`;
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-a2a-shared-alg-"));
    const pemPath = path.join(tmp, "public.pem");
    await writeFile(pemPath, generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "pem" }).toString(), "utf8");
    const { output, restore } = captureStdout();
    try {
      const verify = ["verify-card", "--card", cardUrl, "--signature-policy", "enforce", "--json"];
      const secret = ["--signature-secret", `${secretKid}=${HS256_SECRET}`];
      const onSecret = await a2aCommand([...verify, ...secret, "--signature-alg", "RS256"]).then(() => undefined, (caught: unknown) => caught);
      expect(String(onSecret)).toContain(`--signature-alg RS256 pins --signature-secret ${secretKid}, a shared secret, which verifies HS256 only.`);
      expect(String(onSecret)).not.toContain(HS256_SECRET);
      await expect(a2aCommand([...verify, "--signature-key", `pub-1=${pemPath}`, "--signature-alg", "HS256"]))
        .rejects.toThrow("--signature-alg HS256 pins --signature-key pub-1, a public key, which never verifies HS256.");
      expect(cardRequests).toEqual([]);
      // With its own pin, the secret verifies beside --signature-alg RS256, which then pins only the other keys.
      const start = output().length;
      await expect(a2aCommand([...verify, ...secret, "--signature-key-alg", `${secretKid}=HS256`, "--signature-alg", "RS256"])).resolves.toBe(0);
      expect(JSON.parse(output().slice(start))).toMatchObject({ signature: { ok: true, verifiedKid: secretKid, verifiedAlg: "HS256" } });
      const helpStart = output().length;
      await expect(a2aCommand(["--help"])).resolves.toBe(0);
      expect(output().slice(helpStart)).toContain("--signature-alg on a key it can never pin is a usage error that names the key: a value other than HS256 beside a --signature-secret, HS256 beside a --signature-key, or an algorithm outside an RSA, RSA-PSS or P-256 --signature-key's family, such as ES256 beside an RSA key; give that key its own --signature-key-alg.");
      expect(await a2aReferenceFlag("--signature-alg")).toContain("On a key it can never pin it is a usage error that names the key: a value other than `HS256` beside a `--signature-secret`, `HS256` beside a `--signature-key`, or an algorithm outside an RSA, RSA-PSS or P-256 `--signature-key`'s family, such as `ES256` beside an RSA key; give that key its own `--signature-key-alg`.");
    } finally {
      restore();
      cardServer.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("an oct key whose bytes are not UTF-8 verifies through --signature-jwks-file; an Ed25519 --signature-key and JWK text as a --signature-secret exit before the card is fetched (R1-core-a2a-c items 1 and 3)", async () => {
    const card = {
      name: "Travel desk", description: "d", url: "https://agent.example/a2a", version: "1.0.0",
      protocolVersion: "0.3.0", capabilities: {}, defaultInputModes: ["text"], defaultOutputModes: ["text"], skills: []
    };
    // 32 bytes that are not UTF-8 text (0xff never appears in UTF-8), as RFC 7518 section 3.2's random keys almost never are.
    const octBytes = Buffer.alloc(32, 0xff);
    const signingInput = createA2AAgentCardJwsSigningInput(card, { alg: "HS256", kid: "oct-1" });
    const signed = { ...card, signatures: [{ protected: signingInput.split(".")[0], signature: createHmac("sha256", octBytes).update(signingInput).digest("base64url") }] };
    const cardRequests: string[] = [];
    const cardServer = createServer((request, response) => {
      cardRequests.push(request.url ?? "");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(signed));
    });
    await new Promise<void>((resolve) => cardServer.listen(0, "127.0.0.1", resolve));
    const cardUrl = `http://127.0.0.1:${(cardServer.address() as any).port}/.well-known/agent-card.json`;
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-a2a-oct-bytes-"));
    const jwksPath = path.join(tmp, "trust.jwks.json");
    await writeFile(jwksPath, JSON.stringify({ keys: [{ kty: "oct", kid: "oct-1", alg: "HS256", k: octBytes.toString("base64url") }] }), "utf8");
    const edPath = path.join(tmp, "ed25519.pem");
    await writeFile(edPath, generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString(), "utf8");
    const jwkText = JSON.stringify(generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ format: "jwk" }));
    const { output, restore } = captureStdout();
    try {
      const verify = ["verify-card", "--card", cardUrl, "--signature-policy", "enforce", "--json"];
      await expect(a2aCommand([...verify, "--signature-jwks-file", `trust=${jwksPath}`])).resolves.toBe(0);
      expect(JSON.parse(output())).toMatchObject({ signature: { ok: true, verifiedKid: "oct-1", verifiedAlg: "HS256" } });
      expect(cardRequests).toHaveLength(1);
      await expect(a2aCommand([...verify, "--signature-key", `k-ed=${edPath}`])).rejects.toThrow(/key k-ed is an Ed25519 public key, which verifies no algorithm Omega supports/);
      await expect(a2aCommand([...verify, "--signature-secret", `k-jwk=${jwkText}`])).rejects.toThrow(/key k-jwk looks like a PEM block or a JWK/);
      expect(cardRequests).toHaveLength(1);
    } finally {
      restore();
      cardServer.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("a signature flag that would do nothing is a usage error that names it, before any request: a trust narrowing with no key set to narrow, a jku origin without --allow-signature-jku, --allow-signature-jku with nowhere to fetch; the help, the reference and a2a-options.md say so (R1-core-a2a-c verify HIGH-3 a, b)", async () => {
    const requests: string[] = [];
    const agent = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += String(chunk); });
      request.on("end", () => {
        requests.push(`${request.method} ${request.url}`);
        if (request.method === "GET") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify(signed));
          return;
        }
        let id: unknown = 1;
        try { id = (JSON.parse(body) as { id?: unknown }).id; } catch { /* not JSON-RPC */ }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id, result: { kind: "message", role: "agent", messageId: "m-2", parts: [{ kind: "text", text: "booked" }] } }));
      });
    });
    await new Promise<void>((resolve) => agent.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(agent.address() as any).port}`;
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const card = {
      name: "Travel desk", description: "d", url: `${origin}/a2a`, version: "1.0.0",
      protocolVersion: "0.3.0", capabilities: {}, defaultInputModes: ["text"], defaultOutputModes: ["text"], skills: []
    };
    const signingInput = createA2AAgentCardJwsSigningInput(card, { alg: "RS256", kid: "pub-1" });
    const signed = { ...card, signatures: [{ protected: signingInput.split(".")[0], signature: cryptoSign("RSA-SHA256", Buffer.from(signingInput), privateKey).toString("base64url") }] };
    const cardUrl = `${origin}/.well-known/agent-card.json`;
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-a2a-inert-flags-"));
    const pemPath = path.join(tmp, "public.pem");
    await writeFile(pemPath, publicKey.export({ type: "spki", format: "pem" }).toString(), "utf8");
    const jwksPath = path.join(tmp, "trust.jwks.json");
    await writeFile(jwksPath, JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "pub-1", alg: "RS256" }] }), "utf8");
    const narrows = "only the key sets of --signature-jwks-url, --signature-trust-provider and --signature-jwks-file, and none is given";
    const noAllow = "--allowed-signature-jku-origin lists the origins --allow-signature-jku may fetch a signature's jku from, and --allow-signature-jku is not given, so it would allow nothing.";
    const nowhere = "--allow-signature-jku fetches a signature's jku only on an --allowed-signature-jku-origin or the origin of a --signature-jwks-url (or --signature-trust-provider), and none is given, so it would fetch nothing.";
    const { output, restore } = captureStdout();
    try {
      const rows: Array<[string[], string]> = [
        [["--signature-trust-kid", "fx-2027"], `--signature-trust-kid narrows ${narrows}`],
        [["--signature-trust-alg", "RS256"], `--signature-trust-alg narrows ${narrows}`],
        [["--signature-key", `pub-1=${pemPath}`, "--signature-trust-kid", "pub-1", "--signature-trust-alg", "RS256"], `--signature-trust-kid and --signature-trust-alg narrow ${narrows}`],
        // A key set fetched for a jku is never narrowed, so it does not count.
        [["--allow-signature-jku", "--allowed-signature-jku-origin", origin, "--signature-trust-kid", "pub-1"], `--signature-trust-kid narrows ${narrows}`],
        [["--allowed-signature-jku-origin", "https://keys.publisher.example"], noAllow],
        [["--signature-key", `pub-1=${pemPath}`, "--allowed-signature-jku-origin", origin], noAllow],
        [["--allow-signature-jku"], nowhere],
        // A key-set file has no origin to fetch a jku on.
        [["--allow-signature-jku", "--signature-jwks-file", `trust=${jwksPath}`], nowhere]
      ];
      for (const [flags, message] of rows) {
        for (const command of [["send", "--card", cardUrl, "--input", "book a flight"], ["verify-card", "--card", cardUrl]]) {
          await expect(a2aCommand([...command, ...flags, "--json"])).rejects.toThrow(message);
        }
      }
      expect(requests).toEqual([]);
      // Each with what it needs works: the card verifies and the call is sent.
      for (const flags of [
        ["--signature-jwks-file", `trust=${jwksPath}`, "--signature-trust-kid", "pub-1", "--signature-trust-alg", "RS256"],
        ["--signature-key", `pub-1=${pemPath}`, "--allow-signature-jku", "--allowed-signature-jku-origin", origin]
      ]) {
        const start = output().length;
        await expect(a2aCommand(["send", "--card", cardUrl, "--input", "book a flight", ...flags, "--json"])).resolves.toBe(0);
        expect(JSON.parse(output().slice(start))).toMatchObject({ agentCardSignature: { ok: true, verifiedKid: "pub-1" } });
      }
      expect(requests.filter((line) => line.startsWith("POST"))).toHaveLength(2);
      const helpStart = output().length;
      await expect(a2aCommand(["--help"])).resolves.toBe(0);
      expect(output().slice(helpStart)).toContain("A flag that would do nothing is a usage error that names it: --signature-trust-kid or --signature-trust-alg without a --signature-jwks-url, --signature-trust-provider or --signature-jwks-file key set, --allowed-signature-jku-origin without --allow-signature-jku, and --allow-signature-jku with neither an --allowed-signature-jku-origin nor a --signature-jwks-url.");
      for (const flag of ["--signature-trust-kid", "--signature-trust-alg"]) {
        expect(await a2aReferenceFlag(flag)).toContain("Without a `--signature-jwks-url`, `--signature-trust-provider` or `--signature-jwks-file` key set it would narrow nothing, so it is a usage error.");
      }
      expect(await a2aReferenceFlag("--allow-signature-jku")).toContain("With neither an `--allowed-signature-jku-origin` nor a `--signature-jwks-url` it would fetch nothing, so it is a usage error.");
      expect(await a2aReferenceFlag("--allowed-signature-jku-origin")).toContain("for `--allow-signature-jku`; without that flag it would allow nothing, so it is a usage error.");
      const optionsPage = await readFile(fileURLToPath(new URL("../../../docs/public-docs/integrations/protocols/a2a-options.md", import.meta.url)), "utf8");
      expect(optionsPage).toContain("Without one of those key sets, either flag would narrow nothing, so it is a usage error.");
      expect(optionsPage).toContain("Each is a usage error where it would do nothing: the origin flag without `--allow-signature-jku`, or `--allow-signature-jku` with neither an origin flag nor a `--signature-jwks-url`.");
    } finally {
      restore();
      agent.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("a signature flag with --endpoint and no --card or --card-file is a usage error that names the flags, before any request, since no card is named; --signature-policy off sends, --card-file is checked, and extended-card checks the endpoint's well-known card, then the card the agent returns (R1-core-a2a-c verify HIGH-3 c, lead ruling 125)", async () => {
    const received: string[] = [];
    let extendedCard: unknown;
    let publicCard: unknown;
    const agent = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += String(chunk); });
      request.on("end", () => {
        let rpc: { id?: unknown; method?: string } = {};
        try { rpc = JSON.parse(body) as { id?: unknown; method?: string }; } catch { /* not JSON-RPC */ }
        received.push(rpc.method ?? `${request.method} ${request.url}`);
        if (request.method === "GET") {
          if (publicCard === undefined) { response.writeHead(404).end(); return; }
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify(publicCard));
          return;
        }
        const result = rpc.method === "GetExtendedAgentCard"
          ? extendedCard
          : { kind: "message", role: "agent", messageId: "m-2", parts: [{ kind: "text", text: "booked" }] };
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id ?? 1, result }));
      });
    });
    await new Promise<void>((resolve) => agent.listen(0, "127.0.0.1", resolve));
    const endpoint = `http://127.0.0.1:${(agent.address() as any).port}/a2a`;
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const card = {
      name: "Travel desk", description: "d", url: endpoint, version: "1.0.0",
      protocolVersion: "0.3.0", capabilities: {}, defaultInputModes: ["text"], defaultOutputModes: ["text"], skills: []
    };
    extendedCard = card;
    const signingInput = createA2AAgentCardJwsSigningInput(card, { alg: "RS256", kid: "pub-1" });
    const signed = { ...card, signatures: [{ protected: signingInput.split(".")[0], signature: cryptoSign("RSA-SHA256", Buffer.from(signingInput), privateKey).toString("base64url") }] };
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-a2a-endpoint-only-"));
    const pemPath = path.join(tmp, "public.pem");
    await writeFile(pemPath, publicKey.export({ type: "spki", format: "pem" }).toString(), "utf8");
    const jwksPath = path.join(tmp, "trust.jwks.json");
    await writeFile(jwksPath, JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "pub-1" }] }), "utf8");
    const cardPath = path.join(tmp, "agent-card.json");
    await writeFile(cardPath, JSON.stringify(signed), "utf8");
    const callerToken = ["cli", "caller", "token"].join("-");
    const caller = ["--endpoint", endpoint, "--header", `Authorization=Bearer ${callerToken}`];
    const { output, restore } = captureStdout();
    try {
      const rows: Array<[string[], string]> = [
        [["--signature-key", `pub-1=${pemPath}`], "--signature-key checks the Agent Card's signature, and --endpoint without --card or --card-file names no card to check. Give --card <agent-card-url> (omega a2a card-url <endpoint> prints the endpoint's well-known one) or --card-file <file>, or drop it."],
        [["--signature-secret", `pub-1=${HS256_SECRET}`], "--signature-secret checks the Agent Card's signature"],
        [["--signature-jwks-file", `trust=${jwksPath}`], "--signature-jwks-file checks the Agent Card's signature"],
        [["--signature-policy", "enforce"], "--signature-policy checks the Agent Card's signature"],
        [["--signature-policy", "inspect", "--signature-key", `pub-1=${pemPath}`], "--signature-policy, --signature-key check the Agent Card's signature, and --endpoint without --card or --card-file names no card to check. Give --card <agent-card-url> (omega a2a card-url <endpoint> prints the endpoint's well-known one) or --card-file <file>, or drop them."]
      ];
      for (const [flags, message] of rows) {
        for (const command of [
          ["send", "--input", "book a flight"],
          ["task", "get", "task-1"],
          ["push", "get", "task-1", "--config-id", "primary"],
          ["auth-profile"],
          ["verify-card"]
        ]) {
          const error = await a2aCommand([...command, ...caller, ...flags, "--json"]).then(() => undefined, (caught: unknown) => caught);
          expect(String(error)).toContain(message);
          expect(String(error)).not.toContain(callerToken);
          expect(String(error)).not.toContain(HS256_SECRET);
        }
      }
      expect(received).toEqual([]);
      // --signature-policy off checks nothing by request, so it sends.
      await expect(a2aCommand(["send", "--input", "book a flight", ...caller, "--signature-key", `pub-1=${pemPath}`, "--signature-policy", "off", "--json"])).resolves.toBe(0);
      expect(received).toEqual(["message/send"]);
      // A --card-file beside --endpoint is the card the key checks.
      const start = output().length;
      await expect(a2aCommand(["send", "--input", "book a flight", "--card-file", cardPath, ...caller, "--signature-key", `pub-1=${pemPath}`, "--json"])).resolves.toBe(0);
      expect(JSON.parse(output().slice(start))).toMatchObject({ agentCardSignature: { ok: true, verifiedKid: "pub-1" } });
      // extended-card, given a key, first checks the card at the endpoint's well-known URL: with none
      // there (404, then the legacy agent.json), nothing is asked for.
      const wellKnown = `GET /.well-known/agent-card.json`;
      await expect(a2aCommand(["extended-card", ...caller, "--signature-key", `pub-1=${pemPath}`, "--json"]))
        .rejects.toThrow(`it was fetched from endpointUrl's well-known card URL, ${new URL(endpoint).origin}/.well-known/agent-card.json (and ${new URL(endpoint).origin}/.well-known/agent.json after a 404), and the fetch failed: A2A agent card fetch failed with HTTP 404.`);
      expect(received.slice(2)).toEqual([wellKnown, "GET /.well-known/agent.json"]);
      // With the signed public card there, it then checks the extended card the agent returns: an unsigned one is refused (enforce).
      publicCard = signed;
      await expect(a2aCommand(["extended-card", ...caller, "--signature-key", `pub-1=${pemPath}`, "--json"])).rejects.toThrow(/signature policy rejected card/);
      extendedCard = signed;
      const extendedStart = output().length;
      await expect(a2aCommand(["extended-card", ...caller, "--signature-key", `pub-1=${pemPath}`, "--json"])).resolves.toBe(0);
      expect(JSON.parse(output().slice(extendedStart))).toMatchObject({ card: { name: "Travel desk" }, agentCardSignature: { ok: true, verifiedKid: "pub-1" }, signature: { ok: true } });
      expect(received).toEqual(["message/send", "message/send", wellKnown, "GET /.well-known/agent.json", wellKnown, "GetExtendedAgentCard", wellKnown, "GetExtendedAgentCard"]);
      const helpStart = output().length;
      await expect(a2aCommand(["--help"])).resolves.toBe(0);
      expect(output().slice(helpStart)).toContain("A signature flag needs a card to check: with --endpoint and no --card or --card-file it is a usage error, except under --signature-policy off, which checks nothing, and in extended-card, which checks the extended card the agent returns and, given a key or key set, first the card at the endpoint's /.well-known/agent-card.json.");
      expect(await a2aReferenceFlag("--endpoint")).toContain("With `--endpoint` and no `--card` or `--card-file` no card is named, so a signature flag is a usage error, except under `--signature-policy off` and in `extended-card`, which checks the extended card the agent returns and, given a key or key set, first the card at the endpoint's `/.well-known/agent-card.json`.");
      const optionsPage = await readFile(fileURLToPath(new URL("../../../docs/public-docs/integrations/protocols/a2a-options.md", import.meta.url)), "utf8");
      expect(optionsPage).toContain("With `--endpoint` and no `--card` or `--card-file` no card is named, so a signature flag there is a usage error, except in `extended-card`, which then checks the endpoint's well-known card first.");
    } finally {
      restore();
      agent.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("a push flag given with its alias is a usage error that names both, exit 2 before any request, since one would be dropped; the help and the reference say so (R1-core-a2a-c verify HIGH-3 d, lead ruling 190)", async () => {
    const received: string[] = [];
    const server = createServer((request, response) => {
      received.push(`${request.method} ${request.url}`);
      response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const cardUrl = `http://127.0.0.1:${(server.address() as any).port}/.well-known/agent-card.json`;
    const config = (url: string) => JSON.stringify({ url });
    const { output, restore } = captureStdout();
    const stderr = captureStderr();
    try {
      const rows: Array<[string[], string]> = [
        [["set", "task-1", "--config-json", config("https://client.example/a"), "--push-config-json", config("https://client.example/b")], "A2A push set takes --config-json or its alias --push-config-json, not both: one of them would be dropped."],
        [["set", "task-1", "--callback-url", "https://client.example/a", "--webhook-url", "https://client.example/b"], "A2A push set takes --callback-url or its alias --webhook-url, not both: one of them would be dropped."],
        [["set", "task-1", "--callback-url", "https://client.example/a", "--config-id", "primary", "--push-config-id", "backup"], "A2A push set takes --config-id or its alias --push-config-id, not both: one of them would be dropped."],
        [["get", "task-1", "--config-id", "primary", "--push-config-id", "backup"], "A2A push get takes --config-id or its alias --push-config-id, not both: one of them would be dropped."],
        [["delete", "task-1", "--config-id", "primary", "--push-config-id", "backup"], "A2A push delete takes --config-id or its alias --push-config-id, not both: one of them would be dropped."]
      ];
      for (const [args, message] of rows) {
        const start = stderr.output().length;
        await expect(a2aCommand(["push", ...args, "--card", cardUrl])).resolves.toBe(2);
        expect(stderr.output().slice(start)).toBe(`${message}\n`);
      }
      expect(received).toEqual([]);
      // Either flag of a pair alone goes to the agent (this one answers 404).
      await expect(a2aCommand(["push", "set", "task-1", "--push-config-json", config("https://client.example/b"), "--card", cardUrl])).rejects.toThrow();
      expect(received.length).toBeGreaterThan(0);
      const helpStart = output().length;
      await expect(a2aCommand(["push", "--help"])).resolves.toBe(0);
      expect(output().slice(helpStart)).toContain("A flag given with its alias (--config-json and --push-config-json, --callback-url and --webhook-url, --config-id and --push-config-id, --task-id and --id) is a usage error too, exit 2 before any request, since one would be dropped.");
      expect(await a2aReferenceFlag("--callback-url")).toContain("`--webhook-url` is the same flag, and giving both is a usage error (exit 2).");
      expect(await a2aReferenceFlag("--config-id")).toContain("`--push-config-id` is the same flag, and giving both is a usage error (exit 2).");
    } finally {
      restore();
      stderr.restore();
      server.close();
    }
  });
});

/** The authored `omega a2a` flag descriptions the CLI reference publishes (scripts/docs/cli-reference-docs/a2a.json). */
async function a2aReferenceFlag(flag: string): Promise<string> {
  const file = fileURLToPath(new URL("../../../scripts/docs/cli-reference-docs/a2a.json", import.meta.url));
  const reference = JSON.parse(await readFile(file, "utf8")) as { readonly flags: Record<string, string> };
  return reference.flags[flag] ?? "";
}

function captureStderr(): { output(): string; restore(): void } {
  let stderr = "";
  const writeSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    stderr += String(chunk);
    return true;
  }) as typeof process.stderr.write);
  return {
    output: () => stderr,
    restore: () => writeSpy.mockRestore()
  };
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
