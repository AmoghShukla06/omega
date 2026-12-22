import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { assistantsCommand } from "./assistants-command.js";
import { deployCronCommand } from "./deploy-cron.js";
import { serveCommand } from "./serve-command.js";
import { storeCommand } from "./store-command.js";

const FIXTURE = fileURLToPath(
  new URL("../../agent-server/fixtures/serve-fixture", import.meta.url),
);

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createNetServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        resolve(typeof address === "object" && address !== null ? address.port : 0),
      );
    });
  });
}

function captureIo() {
  let stdout = "",
    stderr = "";
  return {
    io: {
      stdout: (chunk: string) => {
        stdout += chunk;
      },
      stderr: (chunk: string) => {
        stderr += chunk;
      },
    },
    read: () => ({ stdout, stderr }),
  };
}

describe("CLI store, assistants, and cron writes against a live Serve instance", () => {
  let base = "";
  let tokenFile = "";
  let projectDir = "";
  let entryId = "";
  const stop = new AbortController();
  let running: Promise<number> | undefined;

  beforeAll(async () => {
    const port = await freePort();
    projectDir = fileURLToPath(new URL(`../.omega/serve-writes-journey-${port}`, import.meta.url));
    cpSync(FIXTURE, projectDir, { recursive: true });
    tokenFile = path.join(projectDir, ".omega", "serve", "token");
    const lines: string[] = [];
    running = serveCommand(
      [
        "--project",
        projectDir,
        "--port",
        String(port),
        "--store",
        path.join(projectDir, ".omega", "runs.sqlite"),
        "--token-file",
        tokenFile,
        "--create-token-file",
        "--grace-ms",
        "0",
      ],
      {
        print: (line) => lines.push(line),
        printError: (line) => lines.push(`ERR ${line}`),
        stop: stop.signal,
      },
    );
    base = `http://127.0.0.1:${port}`;
    let health: Response | undefined;
    for (let attempt = 0; attempt < 300 && health?.status !== 200; attempt += 1) {
      health = await fetch(`${base}/health`).catch(() => undefined);
      if (health?.status !== 200) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (health?.status !== 200) throw new Error(`omega serve did not start:\n${lines.join("\n")}`);
    const token = readFileSync(tokenFile, "utf8").trim();
    const entriesRes = await fetch(`${base}/studio/v1/entries`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const entriesJson = (await entriesRes.json()) as { entries: Array<{ id: string }> };
    entryId = entriesJson.entries[0]!.id;
  }, 60_000);

  afterAll(async () => {
    stop.abort();
    await running;
    if (projectDir) rmSync(projectDir, { recursive: true, force: true });
  });

  it("proves store put, get, update, namespaces, and delete against Serve", async () => {
    const conn = ["--server", base, "--token-file", tokenFile];
    const ns = '["workspace-a","prefs"]';

    const put1 = captureIo();
    expect(
      await storeCommand(
        [
          "put",
          "theme",
          "--namespace",
          ns,
          "--value",
          '{"mode":"dark"}',
          "--ttl-seconds",
          "3600",
          "--json",
          ...conn,
        ],
        put1.io,
      ),
    ).toBe(0);
    const created = JSON.parse(put1.read().stdout) as {
      namespace: string[];
      key: string;
      value: Record<string, unknown>;
      expiresAt: number | null;
    };
    expect(created.namespace).toEqual(["workspace-a", "prefs"]);
    expect(created.key).toBe("theme");
    expect(created.value).toEqual({ mode: "dark" });
    expect(typeof created.expiresAt).toBe("number");

    const get1 = captureIo();
    expect(
      await storeCommand(["get", "theme", "--namespace", ns, "--json", ...conn], get1.io),
    ).toBe(0);
    expect(JSON.parse(get1.read().stdout)).toMatchObject({ key: "theme", value: { mode: "dark" } });

    const put2 = captureIo();
    expect(
      await storeCommand(
        ["put", "theme", "--namespace", ns, "--value", '{"mode":"light"}', ...conn],
        put2.io,
      ),
    ).toBe(0);
    expect(put2.read().stdout).toContain("Stored workspace-a.prefs theme");

    const del = captureIo();
    expect(
      await storeCommand(["delete", "theme", "--namespace", ns, "--json", ...conn], del.io),
    ).toBe(0);
    expect(JSON.parse(del.read().stdout)).toEqual({ deleted: true });

    const missing = captureIo();
    expect(await storeCommand(["get", "theme", "--namespace", ns, ...conn], missing.io)).toBe(1);
    expect(missing.read().stderr).toContain("store item not found");
  });

  it("proves assistants create, list, update, and delete against Serve", async () => {
    const conn = ["--server", base, "--token-file", tokenFile];

    const createdIo = captureIo();
    expect(
      await assistantsCommand(
        [
          "create",
          "--entry",
          entryId,
          "--id",
          "triage-cli",
          "--name",
          "Triage Helper",
          "--description",
          "Initial triage preset",
          "--metadata",
          '{"workspace":"ws-1"}',
          "--json",
          ...conn,
        ],
        createdIo.io,
      ),
    ).toBe(0);
    const created = JSON.parse(createdIo.read().stdout) as {
      id: string;
      entryId: string;
      name: string;
      activeVersion: number;
    };
    expect(created).toMatchObject({
      id: "triage-cli",
      entryId,
      name: "Triage Helper",
      activeVersion: 1,
    });

    const listedIo = captureIo();
    expect(
      await assistantsCommand(["list", "--entry", entryId, "--json", ...conn], listedIo.io),
    ).toBe(0);
    expect(
      (JSON.parse(listedIo.read().stdout) as { assistants: Array<{ id: string }> }).assistants.some(
        (a) => a.id === "triage-cli",
      ),
    ).toBe(true);

    const updatedIo = captureIo();
    expect(
      await assistantsCommand(
        [
          "update",
          "triage-cli",
          "--name",
          "Triage Helper v2",
          "--metadata",
          '{"tier":"gold"}',
          "--note",
          "bump",
          "--json",
          ...conn,
        ],
        updatedIo.io,
      ),
    ).toBe(0);
    const updated = JSON.parse(updatedIo.read().stdout) as {
      id: string;
      name: string;
      activeVersion: number;
    };
    expect(updated).toMatchObject({ id: "triage-cli", name: "Triage Helper v2" });
    expect(updated.activeVersion).toBeGreaterThanOrEqual(2);

    const deletedIo = captureIo();
    expect(await assistantsCommand(["delete", "triage-cli", "--json", ...conn], deletedIo.io)).toBe(
      0,
    );
    expect(JSON.parse(deletedIo.read().stdout)).toMatchObject({ presetId: "triage-cli", entryId });

    const missingDel = captureIo();
    expect(await assistantsCommand(["delete", "triage-cli", ...conn], missingDel.io)).toBe(1);
    expect(missingDel.read().stderr).toContain("assistant not found");
  });

  it("keeps cron create, update, and run working against the same Serve instance", async () => {
    const printed: string[] = [],
      errors: string[] = [];
    const cronIo = {
      print: (line: string) => {
        printed.push(line);
      },
      printError: (line: string) => {
        errors.push(line);
      },
      env: process.env,
    };

    const createCode = await deployCronCommand(
      [
        "create",
        "--url",
        base,
        "--token-file",
        tokenFile,
        "--schedule",
        "*/15 * * * *",
        "--input",
        '{"text":"ping"}',
        "--entry",
        entryId,
        "--json",
      ],
      cronIo,
    );
    expect(createCode, errors.join("\n")).toBe(0);
    const created = JSON.parse(printed.at(-1)!) as { id: string; schedule: string };
    expect(created.schedule).toBe("*/15 * * * *");

    const updateCode = await deployCronCommand(
      [
        "update",
        created.id,
        "--url",
        base,
        "--token-file",
        tokenFile,
        "--schedule",
        "0 * * * *",
        "--json",
      ],
      cronIo,
    );
    expect(updateCode, errors.join("\n")).toBe(0);
    expect(JSON.parse(printed.at(-1)!)).toMatchObject({ id: created.id, schedule: "0 * * * *" });

    const runCode = await deployCronCommand(
      ["run", created.id, "--url", base, "--token-file", tokenFile, "--json"],
      cronIo,
    );
    expect(runCode, errors.join("\n")).toBe(0);
    const runResp = JSON.parse(printed.at(-1)!) as { id: string };
    expect(typeof runResp.id).toBe("string");
    expect(runResp.id.length).toBeGreaterThan(0);
  });
});

describe("CLI write validation, auth, workspace scoping, and error masking", () => {
  const servers: Server[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0))
      await new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      });
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function mockServe(
    handler: (
      method: string,
      url: string,
      body: string,
      auth: string | undefined,
    ) => { status: number; body?: unknown },
  ) {
    const seen: Array<{ method: string; url: string; body: string; auth: string | undefined }> = [];
    const server = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk as Buffer));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        seen.push({
          method: req.method ?? "",
          url: req.url ?? "",
          body,
          auth: req.headers.authorization,
        });
        const reply = handler(req.method ?? "", req.url ?? "", body, req.headers.authorization);
        res.statusCode = reply.status;
        if (reply.status === 204 || reply.body === undefined) {
          res.end();
          return;
        }
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(reply.body));
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const dir = fileURLToPath(new URL(`../.omega/serve-writes-mock-${port}`, import.meta.url));
    tempDirs.push(dir);
    mkdirSync(dir, { recursive: true });
    const token = "secret-bearer-token-abcdef0123456789";
    const tokenFile = path.join(dir, "token");
    writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
    return { url: `http://127.0.0.1:${port}`, token, tokenFile, seen };
  }

  it("refuses invalid store/assistant write flags with exit 2 before sending requests", async () => {
    const s = await mockServe(() => ({ status: 200, body: {} }));
    const conn = ["--server", s.url, "--token-file", s.tokenFile];
    for (const args of [
      ["put", "k", "--namespace", '["ws"]', "--value", "[]"],
      ["put", "k", "--namespace", '["ws"]', "--value", '{"a":1}', "--ttl-seconds", "0"],
      ["delete", "k"],
    ]) {
      const out = captureIo();
      expect(await storeCommand([...args, ...conn], out.io)).toBe(2);
      expect(out.read().stderr).toMatch(/^error: invalid_request:/);
    }
    for (const args of [
      ["create", "--name", "missing-entry"],
      ["create", "--entry", "e1", "--config", "not-json"],
      ["create", "--entry", "e1", "--if-exists", "overwrite"],
      ["update", "p1"],
    ]) {
      const out = captureIo();
      expect(await assistantsCommand([...args, ...conn], out.io)).toBe(2);
      expect(out.read().stderr).toMatch(/^error: invalid_request:/);
    }
    expect(s.seen).toEqual([]);
  });

  it("surfaces 401/403 workspace-scoping refusals and 409 conflicts while redacting the bearer token", async () => {
    const s = await mockServe((method, url) => {
      if (url.includes("/store/items") && method === "PUT") {
        return {
          status: 403,
          body: {
            error: "forbidden",
            message: "Outside workspace scope for secret-bearer-token-abcdef0123456789",
          },
        };
      }
      if (url.includes("/entries/e1/presets") && method === "POST") {
        return { status: 409, body: { error: "preset_exists", message: "Already exists" } };
      }
      return { status: 401, body: { error: "unauthorized", message: "Unauthorized" } };
    });
    const conn = ["--server", s.url, "--token-file", s.tokenFile];

    const scopedStore = captureIo();
    expect(
      await storeCommand(
        ["put", "k", "--namespace", '["other-ws"]', "--value", '{"x":1}', ...conn],
        scopedStore.io,
      ),
    ).toBe(1);
    expect(scopedStore.read().stderr).toContain("403");
    expect(scopedStore.read().stderr).not.toContain(s.token);

    const conflictAssist = captureIo();
    expect(
      await assistantsCommand(
        ["create", "--entry", "e1", "--id", "dup", ...conn],
        conflictAssist.io,
      ),
    ).toBe(1);
    expect(conflictAssist.read().stderr).toContain("409");
    expect(conflictAssist.read().stderr).not.toContain(s.token);

    const unauthAssist = captureIo();
    expect(await assistantsCommand(["delete", "p1", ...conn], unauthAssist.io)).toBe(1);
    expect(unauthAssist.read().stderr).toContain("401");
    expect(unauthAssist.read().stderr).not.toContain(s.token);
  });

  it("accepts reduced assistant write shapes, 204 No Content delete, and minimal JSON delete without retrying, while still rejecting malformed bodies", async () => {
    const s = await mockServe((method, url) => {
      if (method === "POST" && url === "/studio/v1/entries/e1/presets") {
        return { status: 201, body: { id: "a-reduced", entryId: "e1", name: "Reduced" } };
      }
      if (method === "PATCH" && url === "/studio/v1/presets/a-reduced") {
        return { status: 200, body: { id: "a-reduced", entryId: "e1", name: "Reduced v2" } };
      }
      if (method === "DELETE" && url === "/studio/v1/presets/del-204") {
        return { status: 204 };
      }
      if (method === "DELETE" && url === "/studio/v1/presets/del-min-preset") {
        return { status: 200, body: { presetId: "del-min-preset" } };
      }
      if (method === "DELETE" && url === "/studio/v1/presets/del-min-id") {
        return { status: 200, body: { id: "del-min-id" } };
      }
      if (method === "DELETE" && url === "/studio/v1/presets/del-min-flag") {
        return { status: 200, body: { deleted: true } };
      }
      if (method === "POST" && url === "/studio/v1/entries/bad/presets") {
        return { status: 201, body: { id: "a-bad", entryId: "bad", name: "Bad", versions: null } };
      }
      if (method === "PATCH" && url === "/studio/v1/presets/a-bad") {
        return {
          status: 200,
          body: { id: "a-bad", entryId: "bad", name: "Bad", activeVersion: "1" },
        };
      }
      if (method === "DELETE" && url === "/studio/v1/presets/del-bad-id") {
        return { status: 200, body: { presetId: "other-id", entryId: "e1", deletedVersions: 1 } };
      }
      if (method === "DELETE" && url === "/studio/v1/presets/del-bad-empty") {
        return { status: 200, body: {} };
      }
      return { status: 404, body: { error: { code: "not_found" } } };
    });
    const conn = ["--server", s.url, "--token-file", s.tokenFile];

    const cJson = captureIo();
    expect(
      await assistantsCommand(
        ["create", "--entry", "e1", "--name", "Reduced", "--json", ...conn],
        cJson.io,
      ),
    ).toBe(0);
    expect(JSON.parse(cJson.read().stdout)).toEqual({
      id: "a-reduced",
      entryId: "e1",
      name: "Reduced",
    });

    const cHuman = captureIo();
    expect(
      await assistantsCommand(["create", "--entry", "e1", "--name", "Reduced", ...conn], cHuman.io),
    ).toBe(0);
    expect(cHuman.read().stdout).toBe("Created assistant a-reduced on entry e1.\n");

    const uJson = captureIo();
    expect(
      await assistantsCommand(
        ["update", "a-reduced", "--name", "Reduced v2", "--json", ...conn],
        uJson.io,
      ),
    ).toBe(0);
    expect(JSON.parse(uJson.read().stdout)).toEqual({
      id: "a-reduced",
      entryId: "e1",
      name: "Reduced v2",
    });

    const uHuman = captureIo();
    expect(
      await assistantsCommand(["update", "a-reduced", "--name", "Reduced v2", ...conn], uHuman.io),
    ).toBe(0);
    expect(uHuman.read().stdout).toBe("Updated assistant a-reduced.\n");

    const before204 = s.seen.length;
    const d204Human = captureIo();
    expect(await assistantsCommand(["delete", "del-204", ...conn], d204Human.io)).toBe(0);
    expect(d204Human.read().stdout).toBe("Deleted assistant del-204.\n");
    expect(s.seen.length - before204).toBe(1);

    const d204Json = captureIo();
    expect(await assistantsCommand(["delete", "del-204", "--json", ...conn], d204Json.io)).toBe(0);
    expect(JSON.parse(d204Json.read().stdout)).toEqual({ presetId: "del-204", deleted: true });

    for (const [id, expected] of [
      ["del-min-preset", { presetId: "del-min-preset" }],
      ["del-min-id", { id: "del-min-id" }],
      ["del-min-flag", { deleted: true }],
    ] as const) {
      const dj = captureIo();
      expect(await assistantsCommand(["delete", id, "--json", ...conn], dj.io)).toBe(0);
      expect(JSON.parse(dj.read().stdout)).toEqual(expected);
      const dh = captureIo();
      expect(await assistantsCommand(["delete", id, ...conn], dh.io)).toBe(0);
      expect(dh.read().stdout).toBe(`Deleted assistant ${id}.\n`);
    }

    for (const badArgs of [
      ["create", "--entry", "bad", "--name", "Bad"],
      ["update", "a-bad", "--name", "Bad"],
      ["delete", "del-bad-id"],
      ["delete", "del-bad-empty"],
    ]) {
      const bad = captureIo();
      expect(await assistantsCommand([...badArgs, ...conn], bad.io)).toBe(1);
      expect(bad.read().stderr).toMatch(/^error: invalid_response:/);
    }
  });
});

describe("CLI assistants writes against a live Serve instance when assistants:read is denied", () => {
  let base = "";
  let tokenFile = "";
  let projectDir = "";
  const stop = new AbortController();
  let running: Promise<number> | undefined;

  beforeAll(async () => {
    const port = await freePort();
    projectDir = fileURLToPath(new URL(`../.omega/serve-scoped-no-read-${port}`, import.meta.url));
    cpSync(FIXTURE, projectDir, { recursive: true });
    const manifestPath = path.join(projectDir, "omega.studio.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }));
    writeFileSync(
      path.join(projectDir, "auth.mjs"),
      `export const auth = {
  authenticate: () => ({ kind: "user", id: "scoped-writer" }),
  auth: {
    assistants: (request) => {
      if (request.action === "read") return { allow: false, status: 403, reason: "No preset read." };
      return { allow: true };
    }
  }
};
`,
    );
    tokenFile = path.join(projectDir, ".omega", "serve", "token");
    const lines: string[] = [];
    running = serveCommand(
      [
        "--project",
        projectDir,
        "--port",
        String(port),
        "--store",
        path.join(projectDir, ".omega", "runs.sqlite"),
        "--token-file",
        tokenFile,
        "--create-token-file",
        "--grace-ms",
        "0",
      ],
      {
        print: (line) => lines.push(line),
        printError: (line) => lines.push(`ERR ${line}`),
        stop: stop.signal,
      },
    );
    base = `http://127.0.0.1:${port}`;
    let health: Response | undefined;
    for (let attempt = 0; attempt < 300 && health?.status !== 200; attempt += 1) {
      health = await fetch(`${base}/health`).catch(() => undefined);
      if (health?.status !== 200) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (health?.status !== 200) throw new Error(`omega serve did not start:\n${lines.join("\n")}`);
  }, 60_000);

  afterAll(async () => {
    stop.abort();
    await running;
    if (projectDir) rmSync(projectDir, { recursive: true, force: true });
  });

  it("succeeds on create, update, and delete for a scoped token lacking assistants:read", async () => {
    const conn = ["--server", base, "--token-file", tokenFile];

    const createdJson = captureIo();
    expect(
      await assistantsCommand(
        [
          "create",
          "--entry",
          "greet",
          "--id",
          "blind-json",
          "--name",
          "Blind Json",
          "--json",
          ...conn,
        ],
        createdJson.io,
      ),
    ).toBe(0);
    expect(JSON.parse(createdJson.read().stdout)).toEqual({
      id: "blind-json",
      entryId: "greet",
      name: "Blind Json",
    });

    const createdHuman = captureIo();
    expect(
      await assistantsCommand(
        ["create", "--entry", "greet", "--id", "blind-human", "--name", "Blind Human", ...conn],
        createdHuman.io,
      ),
    ).toBe(0);
    expect(createdHuman.read().stdout).toBe("Created assistant blind-human on entry greet.\n");

    const updatedJson = captureIo();
    expect(
      await assistantsCommand(
        ["update", "blind-json", "--name", "Blind Json v2", "--json", ...conn],
        updatedJson.io,
      ),
    ).toBe(0);
    expect(JSON.parse(updatedJson.read().stdout)).toEqual({
      id: "blind-json",
      entryId: "greet",
      name: "Blind Json v2",
    });

    const updatedHuman = captureIo();
    expect(
      await assistantsCommand(
        ["update", "blind-human", "--name", "Blind Human v2", ...conn],
        updatedHuman.io,
      ),
    ).toBe(0);
    expect(updatedHuman.read().stdout).toBe("Updated assistant blind-human.\n");

    const deletedJson = captureIo();
    expect(
      await assistantsCommand(["delete", "blind-json", "--json", ...conn], deletedJson.io),
    ).toBe(0);
    expect(JSON.parse(deletedJson.read().stdout)).toMatchObject({
      presetId: "blind-json",
      entryId: "greet",
    });

    const deletedHuman = captureIo();
    expect(await assistantsCommand(["delete", "blind-human", ...conn], deletedHuman.io)).toBe(0);
    expect(deletedHuman.read().stdout).toContain("Deleted assistant blind-human");

    const afterDelete = captureIo();
    expect(await assistantsCommand(["delete", "blind-json", ...conn], afterDelete.io)).toBe(1);
    expect(afterDelete.read().stderr).toContain("assistant not found");
  });
});
