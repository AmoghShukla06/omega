import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

// `omega run --backend vertex` against the built CLI, where Vertex AI answers 400 or 401 and quotes the bearer
// token it was sent, either as the HTTP status of the call or as an error chunk in the middle of the stream. A stand-in
// on 127.0.0.1 is both the token endpoint (the key's token_uri) and the model endpoint: a preload sends every request
// for another host to it, and a proxy that refuses every connection catches anything else. The key is a throwaway RSA
// key made for this run, and the token is synthetic.

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const TOKEN = "stand-in-access-token-for-the-vertex-refusal-test";
const CLIENT_EMAIL = "omega-agent@synth-project.iam.gserviceaccount.com";
const NEXT =
  "Next: Run `gcloud auth login` and `gcloud iam service-accounts keys list --iam-account <client_email>`, with the client_email in the key file that OMEGA_VERTEX_CREDS names; if the key is not listed, create one with `gcloud iam service-accounts keys create`.";

type Form = "refused" | "mid-stream";
interface Answer {
  readonly form: Form;
  readonly status: 400 | 401;
  readonly message: (bearer: string) => string;
  readonly reason: string;
}

let scratch: string;
let server: Server;
let preload: string;
let keyFile: string;
let answer: Answer;
let modelCalls = 0;

function errorBody(bearer: string): Record<string, unknown> {
  return { error: { code: answer.status, message: answer.message(bearer), status: answer.status === 401 ? "UNAUTHENTICATED" : "INVALID_ARGUMENT" } };
}

function serve(request: IncomingMessage, response: ServerResponse): void {
  request.resume();
  request.on("end", () => {
    if (request.url?.startsWith("/token") === true) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ access_token: TOKEN, expires_in: 3600, token_type: "Bearer" }));
      return;
    }
    modelCalls += 1;
    const bearer = String(request.headers.authorization ?? "").replace(/^Bearer /u, "");
    if (answer.form === "refused") {
      response.writeHead(answer.status, { "content-type": "application/json" });
      response.end(JSON.stringify(errorBody(bearer)));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "Hel" }] } }] })}\n\n`);
    response.end(`data: ${JSON.stringify(errorBody(bearer))}\n\n`);
  });
}

beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "omega-ref1012-auth-"));
  writeFileSync(path.join(scratch, "omega.agent.json"), JSON.stringify({ id: "t", name: "t", model: "echo", instructions: "Answer." }));
  server = createServer(serve);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  keyFile = path.join(scratch, "key.json");
  writeFileSync(keyFile, JSON.stringify({
    type: "service_account",
    project_id: "synth-project",
    private_key_id: "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c",
    private_key: privateKey,
    client_email: CLIENT_EMAIL,
    token_uri: `http://127.0.0.1:${port}/token`
  }));
  // A marked stand-in fetch, as `markTestFetch` marks one, so the Vertex provider sends through it.
  preload = path.join(scratch, "vertex-preload.mjs");
  writeFileSync(preload, [
    "const real = globalThis.fetch;",
    "const local = (input, init) => {",
    "  const url = new URL(input instanceof Request ? input.url : String(input));",
    `  if (url.hostname !== "127.0.0.1") { url.protocol = "http:"; url.host = "127.0.0.1:${port}"; }`,
    "  return real(url.toString(), init);",
    "};",
    "Object.defineProperty(local, Symbol.for(\"omega.testing.fetch\"), { value: true });",
    "globalThis.fetch = local;",
    ""
  ].join("\n"));
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  modelCalls = 0;
});

async function runVertex(extraArgs: readonly string[]): Promise<{ code: number | null; out: string; err: string }> {
  const home = mkdtempSync(path.join(scratch, "home-"));
  const child = spawn(process.execPath, ["--import", preload, CLI, "run", "--spec", "omega.agent.json", "--input", "hello", "--backend", "vertex", ...extraArgs], {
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
      NODE_USE_ENV_PROXY: "1",
      HTTPS_PROXY: "http://127.0.0.1:9",
      HTTP_PROXY: "http://127.0.0.1:9",
      NO_PROXY: "127.0.0.1,localhost",
      GOOGLE_CLOUD_PROJECT: "synth-project",
      OMEGA_VERTEX_CREDS: keyFile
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

function expectNoSecretOrStack(text: string): void {
  expect(text).not.toContain(TOKEN);
  expect(text).not.toContain(CLIENT_EMAIL);
  expect(text).not.toMatch(/^\s+at /mu);
  expect(text).not.toContain("Stack:");
}

const ANSWERS: readonly Answer[] = [
  { form: "refused", status: 401, message: (bearer) => `Request had invalid authentication credentials. Bearer ${bearer} is expired.`, reason: "401: Request had invalid authentication credentials. Bearer [redacted] is expired" },
  { form: "refused", status: 400, message: (bearer) => `Invalid request: token ${bearer} is malformed.`, reason: "400: Invalid request: token [redacted] is malformed" },
  { form: "mid-stream", status: 401, message: (bearer) => `Request had invalid authentication credentials. Bearer ${bearer} is expired.`, reason: "401: Request had invalid authentication credentials. Bearer [redacted] is expired" },
  { form: "mid-stream", status: 400, message: (bearer) => `Invalid request: token ${bearer} is malformed.`, reason: "400: Invalid request: token [redacted] is malformed" }
];

describe("omega run --backend vertex: Vertex AI refuses the access token", () => {
  for (const [index, each] of ANSWERS.entries()) {
    it(`AUTH-RED-${index + 1}: a ${each.status} ${each.form === "refused" ? "on the call" : "in a mid-stream chunk"} ends with the cause and the next command, masked and without a stack`, async () => {
      answer = each;
      const run = await runVertex([]);
      expect(modelCalls, run.err).toBe(1);
      expect(run.code, run.err).toBe(1);
      expect(run.err).toBe(`Vertex AI refused the access token from the service-account key (${each.reason}).\n${NEXT}\n`);
      expect(run.out).toBe("");
      expectNoSecretOrStack(`${run.out}${run.err}`);
    }, 120_000);
  }

  it("AUTH-RED-5: under --json the refused call carries code, cause and next on stdout", async () => {
    answer = ANSWERS[0]!;
    const run = await runVertex(["--json"]);
    expect(run.code, run.err).toBe(1);
    expect(JSON.parse(run.out)).toEqual({
      code: "VERTEX_AUTH_REFUSED",
      cause: `Vertex AI refused the access token from the service-account key (${ANSWERS[0]!.reason}).`,
      next: NEXT.slice("Next: ".length)
    });
    expectNoSecretOrStack(`${run.out}${run.err}`);
  }, 120_000);

  it("AUTH-RED-6: under --json the mid-stream chunk carries the same code", async () => {
    answer = ANSWERS[3]!;
    const run = await runVertex(["--json"]);
    expect(run.code, run.err).toBe(1);
    expect((JSON.parse(run.out) as { code: string }).code).toBe("VERTEX_AUTH_REFUSED");
    expectNoSecretOrStack(`${run.out}${run.err}`);
  }, 120_000);

  it("AUTH-RED-7: under --debug the next command leads the full error and the bearer stays masked", async () => {
    answer = ANSWERS[2]!;
    const run = await runVertex(["--debug"]);
    expect(run.code, run.err).toBe(1);
    expect(run.err).toContain(NEXT);
    expect(run.err).toContain("HTTP status: 401");
    expect(run.err).not.toContain(TOKEN);
  }, 120_000);

  it("AUTH-8: a 400 that names no credential keeps the provider's own line", async () => {
    answer = { form: "refused", status: 400, message: () => "Invalid JSON payload received. Unknown name \"foo\".", reason: "" };
    const run = await runVertex([]);
    expect(run.code, run.err).toBe(1);
    expect(run.err).toContain("Model provider vertex:gemini-3.5-flash failed: 400");
    expect(run.err).not.toContain("VERTEX_AUTH_REFUSED");
    expect(run.err).not.toContain("Next: ");
  }, 120_000);
});
