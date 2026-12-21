import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SandboxError } from "@omega/core";
import { createDaytonaBackend, createDaytonaSandboxProvider } from "./daytona.js";
import { HostedSandboxError } from "./errors.js";
import { startFakeDaytona, type FakeDaytona } from "./fake-daytona.fixture.js";

let fake: FakeDaytona;
beforeAll(async () => {
  fake = await startFakeDaytona();
});
afterAll(async () => {
  await fake.close();
});

const make = (extra: Record<string, unknown> = {}) => createDaytonaSandboxProvider({ apiKey: fake.apiKey, apiUrl: fake.url, ...extra });

describe("daytona requests", () => {
  it("names DAYTONA_API_KEY when no key is configured, before any request", () => {
    const saved = process.env.DAYTONA_API_KEY;
    delete process.env.DAYTONA_API_KEY;
    try {
      expect(() => createDaytonaBackend({ apiUrl: fake.url })).toThrow(/DAYTONA_API_KEY/);
      try {
        createDaytonaBackend({ apiUrl: fake.url });
      } catch (error) {
        expect(error).toBeInstanceOf(SandboxError);
        expect((error as HostedSandboxError).reason).toBe("missing_api_key");
      }
    } finally {
      if (saved !== undefined) process.env.DAYTONA_API_KEY = saved;
    }
  });

  it("sends bearer auth and the documented create payload, then polls until started", async () => {
    fake.requests.length = 0;
    fake.setCreatingPolls(2);
    const provider = make({
      snapshot: "my-snap",
      target: "us",
      env: { SEED: "1" },
      labels: { team: "x" },
      resources: { cpu: 2, memoryGiB: 4, diskGiB: 8 },
      networkBlockAll: true,
      domainAllowList: ["a.com", "b.com"],
      ttlMinutes: 15
    });
    try {
      const id = await provider.sandboxId();
      const create = fake.requests.find((r) => r.method === "POST" && r.path === "/api/sandbox")!;
      expect(create.authorization).toBe(`Bearer ${fake.apiKey}`);
      expect(JSON.parse(create.body)).toMatchObject({
        snapshot: "my-snap",
        target: "us",
        env: { SEED: "1" },
        labels: { team: "x", "omega.owner": "omega-sandbox-hosted" },
        cpu: 2,
        memory: 4,
        disk: 8,
        networkBlockAll: true,
        domainAllowList: "a.com,b.com",
        ttlMinutes: 15
      });
      expect(fake.requests.filter((r) => r.method === "GET" && r.path === `/api/sandbox/${id}`).length).toBe(3);
      expect(provider.supportsNetworkNone).toBe(true);
    } finally {
      await provider.close();
    }
    expect(fake.sandboxes.size).toBe(0);
  });

  it("runs commands through the toolbox URL with the script, env and a seconds timeout", async () => {
    fake.requests.length = 0;
    const provider = make();
    try {
      const ws = await provider.createWorkspace();
      const result = await provider.exec(ws, { command: "sh", args: ["-c", 'printf "%s" "$TOKEN_X"'], env: { TOKEN_X: "s3cret-value" }, timeoutMs: 5_000 });
      expect(result.stdout).toBe("s3cret-value");
      const exec = fake.requests.filter((r) => r.path.endsWith("/process/execute")).at(-1)!;
      expect(exec.path).toMatch(/^\/toolbox\/sbx-fake-\d+\/process\/execute$/);
      const body = JSON.parse(exec.body) as { command: string; envs: Record<string, string>; timeout: number };
      expect(body.envs).toEqual({ TOKEN_X: "s3cret-value" });
      expect(body.timeout).toBeGreaterThanOrEqual(5);
      // The secret travels only in envs: never in the script text, evidence or result metadata.
      expect(body.command).not.toContain("s3cret-value");
      expect(JSON.stringify(result.evidence)).not.toContain("s3cret-value");
    } finally {
      await provider.close();
    }
  });

  it("rejects a path escape before sending any request", async () => {
    const provider = make();
    try {
      const ws = await provider.createWorkspace();
      const before = fake.requests.length;
      await expect(provider.exec(ws, { command: "true", cwd: "../x" })).rejects.toMatchObject({ code: "path_escape" });
      expect(fake.requests.length).toBe(before);
      await expect(provider.collectArtifacts(ws, ["../x"], { put: () => Promise.reject(new Error("no")) } as never)).resolves.toEqual([]);
    } finally {
      await provider.close();
    }
  });
});

describe("daytona error mapping", () => {
  it.each([
    [401, "unauthorized", /DAYTONA_API_KEY/],
    [403, "forbidden", /DAYTONA_API_KEY/],
    [429, "rate_limited", /rate limiting/],
    [402, "quota_exceeded", /quota/],
    [503, "unavailable", /unavailable/],
    [400, "bad_request", /refused/]
  ])("maps create status %i to %s", async (status, reason, text) => {
    fake.inject({ pattern: /^POST \/api\/sandbox$/, status, body: JSON.stringify({ message: "service said no" }) });
    const provider = make();
    const error = (await provider.sandboxId().catch((e: unknown) => e)) as HostedSandboxError;
    expect(error).toBeInstanceOf(SandboxError);
    expect(error.name).toBe("HostedSandboxError");
    expect(error.reason).toBe(reason);
    expect(error.status).toBe(status);
    expect(error.message).toMatch(text);
    expect(error.message).toContain("service said no");
    expect(error.message).not.toContain(fake.apiKey);
    await provider.close();
  });

  it("deletes a sandbox whose start fails, and does not leave the provider wedged", async () => {
    const provider = make();
    fake.setCreatingPolls(0);
    // After create, the poll sees an error state.
    const original = fake.sandboxes;
    fake.inject({ pattern: /^GET \/api\/sandbox\/sbx-fake-\d+$/, status: 200, body: JSON.stringify({ id: "x", state: "error", errorReason: "no capacity" }) });
    fake.setCreatingPolls(5);
    const error = (await provider.sandboxId().catch((e: unknown) => e)) as HostedSandboxError;
    expect(error.message).toMatch(/state error: no capacity/);
    expect(original.size).toBe(0); // the half-started sandbox was deleted
    fake.setCreatingPolls(0);
    await expect(provider.sandboxId()).resolves.toMatch(/^sbx-fake-/); // a retry works
    await provider.close();
    expect(fake.sandboxes.size).toBe(0);
  });

  it("reports a network failure with the target host:port but without credentials, the URL path or headers", async () => {
    const provider = createDaytonaSandboxProvider({ apiKey: "k-should-not-leak", apiUrl: "http://127.0.0.1:1/api-path-should-not-leak" });
    const error = (await provider.sandboxId().catch((e: unknown) => e)) as HostedSandboxError;
    expect(error.reason).toBe("unavailable");
    expect(error.message).toContain("127.0.0.1:1");
    expect(error.message).not.toContain("k-should-not-leak");
    expect(error.message).not.toContain("http://");
    expect(error.message).not.toContain("api-path-should-not-leak");
    expect(error.message).not.toContain("/sandbox");
  });

  it("maps the service's 408 on execute to a timed-out result", async () => {
    const provider = make();
    try {
      const ws = await provider.createWorkspace();
      fake.inject({ pattern: /\/process\/execute$/, status: 408, body: "{}" });
      const result = await provider.exec(ws, { command: "sleep", args: ["1"], timeoutMs: 1_000 });
      expect(result.timedOut).toBe(true);
      expect(result.exitCode).not.toBe(0);
      expect(result.signal).toBeDefined();
    } finally {
      await provider.close();
    }
  });

  it("close() is idempotent and tolerates a sandbox that is already gone", async () => {
    const provider = make();
    const id = await provider.sandboxId();
    fake.sandboxes.delete(id); // deleted behind our back
    await provider.close();
    await provider.close();
  });
});

describe("daytona workspace behaviour", () => {
  it("seeds files, runs a program that reads them, and kills it at the timeout", async () => {
    const provider = make();
    try {
      const ws = await provider.createWorkspace({ files: { "dir/in.txt": "hello", "bin.dat": new Uint8Array([0, 1, 2, 255]) } });
      const cat = await provider.exec(ws, { command: "cat", args: ["dir/in.txt"] });
      expect(cat.stdout).toBe("hello");
      const files = await provider.files(ws);
      expect([...(await files.read("bin.dat"))]).toEqual([0, 1, 2, 255]);
      expect((await files.list(".")).sort()).toEqual(["bin.dat", "dir"]);
      await files.write("out/new.txt", new TextEncoder().encode("x"));
      await files.remove("out/new.txt");
      await expect(files.read("../../etc/passwd")).rejects.toMatchObject({ code: "path_escape" });
      const slow = await provider.exec(ws, { command: "sleep", args: ["20"], timeoutMs: 1_000 });
      expect(slow.timedOut).toBe(true);
      expect(slow.signal).toBeDefined();
    } finally {
      await provider.close();
    }
  });

  it("refuses to destroy a workspace it did not create", async () => {
    const provider = make();
    try {
      await provider.createWorkspace();
      await expect(
        provider.destroyWorkspace({ id: "x", rootDir: "/etc", providerId: "hosted-daytona", createdAt: "now" })
      ).rejects.toMatchObject({ code: "unsafe_destroy" });
    } finally {
      await provider.close();
    }
  });

  it("does not follow a symbolic link out of the workspace", async () => {
    const provider = make();
    try {
      const ws = await provider.createWorkspace();
      await provider.exec(ws, { command: "sh", args: ["-c", "ln -s /etc/hosts leak.txt"] });
      await expect((await provider.files(ws)).read("leak.txt")).rejects.toMatchObject({ code: "path_escape" });
      const refs = await provider.collectArtifacts(ws, ["leak.txt"], { put: () => Promise.reject(new Error("must not collect")) } as never);
      expect(refs).toEqual([]);
    } finally {
      await provider.close();
    }
  });
});
