// omega runs steer <runId> "<message>" --server <url> --token-file <path>: one POST of {message} to the run's steer route, the
// receipt on stdout (a delivered steer on one line; a steer not delivered on two, the resend command indented on the second),
// exit 0 for delivered or queued and 1 for not delivered. Loopback stub server; the wire shapes follow studio-protocol run-steer.ts.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RUNS_COMMAND_USAGE, runsCommand } from "./runs-command.js";

const dirs: string[] = [], servers: Server[] = [];
const token = "fixture-steer-token-0123456789";
const agent = { id: "reviewer", name: "Reviewer" };
const delivered = { runId: "run_a1", status: "delivered", agent, step: 2, afterTool: "read_section", receipt: "Steer delivered to Reviewer at step 2" };
const notDelivered = { runId: "run_a1", status: "not_delivered", reason: "finished_first", agent, receipt: "Not delivered: Reviewer finished first. Resend:",
  resend: "omega runs steer run_a1 \"use section 4\" --server http://127.0.0.1:1" };
const queued = { runId: "run_a1", status: "queued", agent, receipt: "Steer queued for Reviewer; it lands at the next step." };

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture(status: number, answer: unknown) {
  const root = fileURLToPath(new URL("../../../.omega/runs-steer/fixtures/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const tokenFile = relative(process.cwd(), join(dir, "token")); await writeFile(tokenFile, token, { mode: 0o600 });
  const seen: { method: string; path: string; body: string; authorization: string | undefined }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", path: req.url ?? "", body: Buffer.concat(chunks).toString("utf8"), authorization: req.headers.authorization });
      res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(answer));
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const invoke = async (args: string[]) => {
    let text = "", err = "";
    const code = await runsCommand(args, { stdout: (chunk) => { text += chunk; }, stderr: (chunk) => { err += chunk; } });
    return { code, text, err };
  };
  return { seen, url, tokenFile, invoke, remote: (...args: string[]) => invoke([...args, "--server", url, "--token-file", tokenFile]) };
}

describe("omega runs steer", () => {
  it("sends one POST of the message and prints a delivered receipt on one line, exit 0", async () => {
    const f = await fixture(200, delivered);
    const result = await f.remote("steer", "run_a1", "use section 4");
    expect(result).toEqual({ code: 0, text: "Steer delivered to Reviewer at step 2\n", err: "" });
    expect(f.seen).toEqual([{ method: "POST", path: "/studio/v1/runs/run_a1/steer", body: JSON.stringify({ message: "use section 4" }), authorization: `Bearer ${token}` }]);
  });

  it("prints a steer that was not delivered on two lines, the resend command indented, exit 1", async () => {
    const f = await fixture(200, notDelivered);
    const result = await f.remote("steer", "run_a1", "use section 4");
    expect(result.code).toBe(1);
    const [first, ...rest] = result.text.trimEnd().split("\n");
    expect(first).toBe("Not delivered: Reviewer finished first. Resend:");
    expect(rest.map((line) => line.trim().replace(/ \\$/, "")).join(" "))
      .toBe(`omega runs steer run_a1 "use section 4" --server ${f.url} --token-file ${f.tokenFile}`);
    expect(f.seen).toHaveLength(1);
  });

  it("prints a queued receipt, exit 0, and the 200 body with --json (exit 1 when not delivered)", async () => {
    const q = await fixture(200, queued);
    expect(await q.remote("steer", "run_a1", "hello")).toEqual({ code: 0, text: "Steer queued for Reviewer; it lands at the next step.\n", err: "" });
    const j = await fixture(200, delivered);
    const json = await j.remote("steer", "run_a1", "hello", "--json");
    expect(json.code).toBe(0); expect(JSON.parse(json.text)).toEqual(delivered);
    const n = await fixture(200, notDelivered);
    const late = await n.remote("steer", "run_a1", "hello", "--json");
    expect(late.code).toBe(1); expect(JSON.parse(late.text)).toEqual(notDelivered);
  });

  it("names a run that is unknown (404) or not executing here (409), exit 1, one request each", async () => {
    const missing = await fixture(404, { error: { code: "not_found", message: "run run_a1 was not found" } });
    const gone = await missing.remote("steer", "run_a1", "hello");
    expect(gone.code).toBe(1); expect(gone.text).toBe(""); expect(gone.err).toMatch(/No run run_a1 on the server/); expect(missing.seen).toHaveLength(1);
    const other = await fixture(409, { error: { code: "run_not_steerable", message: "not here" } });
    const refused = await other.remote("steer", "run_a1", "hello");
    expect(refused.code).toBe(1); expect(refused.err).toMatch(/not executing on this server/);
  });

  it("refuses without --server, with a missing message, and with an extra argument, sending nothing", async () => {
    const f = await fixture(200, delivered);
    const local = await f.invoke(["steer", "run_a1", "hello"]);
    expect(local.code).toBe(2); expect(local.err).toMatch(/--server/);
    expect((await f.remote("steer", "run_a1")).code).toBe(2);
    expect((await f.remote("steer", "run_a1", "a", "b")).code).toBe(2);
    expect((await f.remote("steer", "run_a1", "x".repeat(2001))).code).toBe(2);
    expect(f.seen).toHaveLength(0);
  });

  it("is in the usage list", () => {
    expect(RUNS_COMMAND_USAGE.some((line) => line.startsWith("omega runs steer <runId> \"<message>\" --server <url>"))).toBe(true);
  });
  it("folds a long resend command with shell line continuations so every receipt line fits 80 columns (step 4)", async () => {
    const id = "run_9a01dc5f-df49-45bb-8bc1-3bea3eea92bc";
    const resend = `omega runs steer ${id} "Check the sign-off." --server http://127.0.0.1:34865`;
    const f = await fixture(200, { ...notDelivered, runId: id, resend });
    const result = await f.remote("steer", id, "Check the sign-off.");
    expect(result.code).toBe(1);
    const lines = result.text.trimEnd().split("\n");
    expect(lines[0]).toBe("Not delivered: Reviewer finished first. Resend:");
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(80);
    expect(lines.slice(1).map((line) => line.trim().replace(/ \\$/, "")).join(" "))
      .toBe(`omega runs steer ${id} "Check the sign-off." --server ${f.url} --token-file ${f.tokenFile}`);
    expect(lines.slice(1, -1).every((line) => line.endsWith(" \\"))).toBe(true);
  });
  it("names the server and token file it used in the resend command, not the server's own listener (step 4)", async () => {
    const id = "run_9a01dc5f-df49-45bb-8bc1-3bea3eea92bc";
    const f = await fixture(200, { ...notDelivered, runId: id, resend: `omega runs steer ${id} "Check the sign-off." --server http://127.0.0.1:33359` });
    const result = await f.remote("steer", id, "Check the sign-off.");
    const command = result.text.trimEnd().split("\n").slice(1).map((line) => line.trim().replace(/ \\$/, "")).join(" ");
    expect(command).toMatch(new RegExp(`^omega runs steer ${id} "Check the sign-off\\." --server ${f.url.replaceAll(".", "\\.")} --token-file \\S+token$`));
    expect(command).not.toContain("33359");
  });
});
