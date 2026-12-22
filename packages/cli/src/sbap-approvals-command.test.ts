// SBAP: `omega approvals list|get|decide` on a chat script approval (kind orchestration-script), against a fake
// Studio server that answers the wire shapes of packages/studio-protocol/src/approvals.ts. Connection by flags.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// The first import transforms the module graph, which can take longer than the default timeout.
vi.setConfig({ testTimeout: 30_000 });

async function approvalsCommand(
  args: readonly string[],
  io: { stdout: (text: string) => void; stderr: (text: string) => void },
): Promise<number> {
  const module = await import("./approvals-command.js");
  return module.approvalsCommand(args, io);
}

const directories: string[] = [],
  servers: Server[] = [];
let suiteRoot: string;
beforeAll(async () => {
  const root = fileURLToPath(new URL("../../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  suiteRoot = await mkdtemp(join(root, "sbap-approvals-suite-"));
});
afterAll(async () => {
  await rm(suiteRoot, { recursive: true, force: true });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const server of servers.splice(0))
    await new Promise<void>((done) => {
      server.closeAllConnections();
      server.close(() => done());
    });
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

const TOKEN = "flag-fixture-token-0123456789012";
const SHA = "ab12cd34ef56".padEnd(64, "0");
const ID = "osa-abcdefghijklmnop";
const LABEL = "Orchestration script · 298 bytes · 8 lines";
const TEXT = "// fan out\nconst lanes = 3;\nreturn lanes;";
const script = (extra: Record<string, unknown> = {}, subject: Record<string, unknown> = {}) => ({
  schema: "omega.approval/v1",
  id: ID,
  runId: "session-1",
  kind: "orchestration-script",
  source: "chat",
  title: `Run the orchestration script (sha256 ${SHA.slice(0, 12)})`,
  detail: "A chat session waits for this script; a deny does not run it.",
  risk: "high",
  subject: {
    label: LABEL,
    bytes: 298,
    lines: 8,
    text: TEXT,
    script: { sha256: SHA, bytes: 298, lines: 8 },
    ...subject,
  },
  subjectSha256: SHA,
  allowed: ["approve", "deny"],
  onDeny: "stop_run",
  whoMayDecide: { roles: ["runs:update"] },
  status: "pending",
  times: { requestedAt: "2026-11-30T10:00:00.000Z", expiresAt: "2026-11-30T10:10:00.000Z" },
  ...extra,
});
const DENY_ONLY = script(
  { allowed: ["deny"] },
  { textWithheld: "too_large", text: undefined, bytes: 20000 },
);
const decidedRecord = script({
  status: "resolved",
  times: { requestedAt: "2026-11-30T10:00:00.000Z", decidedAt: "2026-11-30T10:01:00.000Z" },
  resolution: {
    decision: "approve",
    actor: { kind: "user", display: "Alice Doe", id: "alice" },
    surface: "console",
  },
});

interface Seen {
  method: string;
  url: string;
  authorization: string | undefined;
  body: string;
}
async function fixture(
  records: Record<string, unknown>,
  post: unknown = { approval: decidedRecord },
) {
  const dir = await mkdtemp(join(suiteRoot, "case-"));
  directories.push(dir);
  vi.stubEnv("HOME", dir);
  vi.stubEnv("USERPROFILE", dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home"));
  vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_APPROVALS_SERVER", undefined);
  vi.stubEnv("OMEGA_APPROVALS_TOKEN_FILE", undefined);
  const tokenFile = join(dir, "token");
  await writeFile(tokenFile, TOKEN, { mode: 0o600 });
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const method = req.method ?? "",
        url = req.url ?? "";
      seen.push({
        method,
        url,
        authorization: req.headers.authorization,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      const path = new URL(url, "http://localhost").pathname;
      const items = Object.values(records);
      const answer =
        method === "POST"
          ? post
          : path.endsWith("/approvals")
            ? { approvals: items, pending: items.length }
            : (records[decodeURIComponent(path.split("/").pop()!)] ?? {});
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(answer));
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const run = async (...args: string[]) => {
    let stdout = "",
      stderr = "";
    const code = await approvalsCommand([...args, "--server", url, "--token-file", tokenFile], {
      stdout: (chunk) => {
        stdout += chunk;
      },
      stderr: (chunk) => {
        stderr += chunk;
      },
    });
    return { code, stdout, stderr };
  };
  return { seen, run };
}

describe("SBAP: omega approvals on a chat script approval", () => {
  it("list shows a waiting orchestration-script record with its id, kind, status and sha", async () => {
    const f = await fixture({ [ID]: script() });
    const result = await f.run("list");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(ID);
    expect(result.stdout).toContain("orchestration-script");
    expect(result.stdout).toContain("pending");
    expect(result.stdout).toContain(`sha256 ${SHA.slice(0, 12)}`);
    expect(f.seen.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET /studio/v1/approvals",
    ]);
    expect(f.seen[0]!.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("get shows the label, the bytes, the lines and the masked text, and offers approve when allowed has it", async () => {
    const f = await fixture({ [ID]: script() });
    const result = await f.run("get", ID);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(LABEL);
    expect(result.stdout).toMatch(/298/u);
    expect(result.stdout).toMatch(/\b8\b/u);
    expect(result.stdout).toContain("const lanes = 3;");
    expect(result.stdout).toContain(SHA);
    expect(f.seen.map((request) => `${request.method} ${request.url}`)).toEqual([
      `GET /studio/v1/approvals/${ID}`,
    ]);
  });

  it("get shows 'Approve offered: no' for a deny-only record and prints no script text for a withheld one", async () => {
    const f = await fixture({ [ID]: DENY_ONLY });
    const result = await f.run("get", ID);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Approve offered: no");
    expect(result.stdout).toContain(LABEL);
    expect(result.stdout).not.toContain("const lanes = 3;");
  });

  it("get prints the script text as plain text: a markup-looking line is not interpreted and no control byte reaches stdout", async () => {
    const f = await fixture({
      [ID]: script({}, { text: "<script>alert(1)</script>\u001b[31mred\u001b[0m\nreturn 1;" }),
    });
    const result = await f.run("get", ID);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("<script>alert(1)</script>");
    expect(result.stdout).not.toMatch(/\u001b/u);
  });

  it("decide <id> --approve posts to /studio/v1/approvals/<id>/decide with the approve decision", async () => {
    const f = await fixture({ [ID]: script() });
    const result = await f.run("decide", ID, "--approve");
    expect(result.code).toBe(0);
    const post = f.seen.find((request) => request.method === "POST")!;
    expect(post.url).toBe(`/studio/v1/approvals/${ID}/decide`);
    expect(post.authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(post.body)).toMatchObject({ decision: "approve" });
    expect(result.stdout).toContain(`Decided ${ID}: approve`);
  });
});
