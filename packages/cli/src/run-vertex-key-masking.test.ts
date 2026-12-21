import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// `omega run --backend vertex`, with and without --debug, against the built CLI. A stand-in token endpoint on
// 127.0.0.1 refuses the key and quotes its private_key_id, as a refusal for a disabled key can. The key is a throwaway
// RSA key made for this run, and every other value is synthetic: nothing leaves the machine.

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const KEY_ID = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c";
const CLIENT_EMAIL = "omega-agent@synth-project.iam.gserviceaccount.com";
const KEY_FIX = "Fix: create a new key with `gcloud iam service-accounts keys create` and use that key file in place of this one.";

let scratch: string;
let server: Server;
let keyFile: string;
let keyJson: string;
let privateKey: string;

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "omega-ref1012-"));
  writeFileSync(path.join(scratch, "omega.agent.json"), JSON.stringify({ id: "t", name: "t", model: "echo", instructions: "Answer." }));
  server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "invalid_grant", error_description: `Key ${KEY_ID} of ${CLIENT_EMAIL} is disabled.` }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  keyJson = JSON.stringify({
    type: "service_account",
    project_id: "synth-project",
    private_key_id: KEY_ID,
    private_key: privateKey,
    client_email: CLIENT_EMAIL,
    token_uri: `http://127.0.0.1:${port}/token`
  }, null, 2);
  keyFile = path.join(scratch, "key.json");
  writeFileSync(keyFile, keyJson);
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(scratch, { recursive: true, force: true });
});

async function runVertex(extraArgs: readonly string[], keyEnv: Record<string, string>): Promise<{ code: number | null; out: string; err: string }> {
  const home = mkdtempSync(path.join(scratch, "home-"));
  const child = spawn(process.execPath, [CLI, "run", "--spec", "omega.agent.json", "--input", "hello", "--backend", "vertex", ...extraArgs], {
    cwd: scratch,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: path.join(home, "home"),
      OMEGA_HOME: path.join(home, "omega-home"),
      OMEGA_BRAIN_DIR: path.join(home, "brain"),
      OMEGA_NO_UPDATE_CHECK: "1",
      FUTURE_AGI_LICENSE_URL: "http://127.0.0.1:9",
      NO_COLOR: "1",
      NODE_NO_WARNINGS: "1",
      GOOGLE_CLOUD_PROJECT: "synth-project",
      ...keyEnv
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { code, out, err };
}

function expectNoKeyMaterial(text: string): void {
  expect(text).not.toContain(KEY_ID);
  expect(text).not.toContain(CLIENT_EMAIL);
  for (const line of privateKey.split("\n").filter((part) => part.length > 0 && !part.startsWith("-----"))) expect(text).not.toContain(line);
}

describe("omega run --backend vertex: a refused key", () => {
  it("E2E-RED-1: the token error names the cause and the one action, with the key's id masked", async () => {
    const run = await runVertex([], { OMEGA_VERTEX_CREDS: keyFile });
    expect(run.code, run.err).toBe(1);
    expect(run.err).toContain("vertex token exchange failed: 400");
    expect(run.err).toContain(`Google refused this service-account key (deleted, disabled or not a real key). ${KEY_FIX}`);
    expectNoKeyMaterial(`${run.out}${run.err}`);
  }, 120_000);

  it("E2E-RED-2: under --debug, private_key_id appears nowhere in the output", async () => {
    const run = await runVertex(["--debug"], { OMEGA_VERTEX_CREDS: keyFile });
    expect(run.code, run.err).toBe(1);
    expect(run.err).toContain("HTTP status: 400");
    expect(run.err).toContain(KEY_FIX);
    expectNoKeyMaterial(`${run.out}${run.err}`);
  }, 120_000);

  it("E2E-RED-3: under --debug, inline key JSON that does not parse is named without its text", async () => {
    const run = await runVertex(["--debug"], { OMEGA_VERTEX_SA: `${keyJson.slice(0, -1)}, }` });
    expect(run.code, run.err).toBe(1);
    expect(run.err).toContain("OMEGA_VERTEX_SA is set to a value that is not shown (it looks like key material, not a file path) but could not be parsed as JSON.");
    expectNoKeyMaterial(`${run.out}${run.err}`);
  }, 120_000);
});
