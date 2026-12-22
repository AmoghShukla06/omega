// Use Vertex AI, the "Your own token" variation, run as a reader runs it: `node use-vertex-ai-token-source.ts` with a
// stand-in `gcloud` on PATH that prints a synthetic token, and a stand-in for Vertex AI loaded before the file. Each case
// ends the process with an error, and the token appears nowhere in what the process printed.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const TOKEN = "ya29.SYNTHETIC-gcloud-token-0123456789abcdefABCDEF";
const EXAMPLE = fileURLToPath(new URL("./use-vertex-ai-token-source.ts", import.meta.url));
const PRELOAD = pathToFileURL(fileURLToPath(new URL("../../../_shared/preload.ts", import.meta.url))).href;

/** Vertex AI's stand-in: every model request is refused with a 401 body that quotes the Authorization header it got. */
const ECHOING_VERTEX = `globalThis.fetch = async (input, init) => new Response(
  JSON.stringify({ error: { code: 401, message: "Bad credential: " + new Headers(init?.headers).get("authorization") } }),
  { status: 401, headers: { "content-type": "application/json" } }
);
`;

/** Runs the variation's file with `gcloud` printing `script`'s output; returns the exit code and everything printed. */
async function runVariation(gcloudScript: string): Promise<{ code: number | null; printed: string; stderr: string }> {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-hm2-token-masking-"));
  try {
    writeFileSync(join(dir, "gcloud"), `#!/bin/sh\n${gcloudScript}\n`, { mode: 0o755 });
    const vertex = join(dir, "vertex-stand-in.mjs");
    writeFileSync(vertex, ECHOING_VERTEX);
    const child = spawn(process.execPath, ["--import", "tsx", "--import", PRELOAD, "--import", pathToFileURL(vertex).href, EXAMPLE], {
      env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`, NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    return { code, printed: `${stdout}\n${stderr}`, stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("DOC-RED-1: gcloud prints the token and then fails: the crash names the fix and holds no token", async () => {
  const run = await runVariation(`echo ${TOKEN}\necho "Reauthentication required." >&2\nexit 1`);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /gcloud auth application-default print-access-token failed \(exit code 1\), so no access token was printed\. Run `gcloud auth application-default login`, then run this again\./);
  assert.equal(run.printed.includes(TOKEN), false, run.printed);
});

test("DOC-RED-2: gcloud prints a second line after the token: the run stops before any request and holds no token", async () => {
  const run = await runVariation(`echo ${TOKEN}\necho "Updates are available for some Google Cloud CLI components."`);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /The tokenSource passed to createVertexGeminiProvider returned a value with a line break in it, so no request was sent to Vertex AI\./);
  assert.equal(run.printed.includes(TOKEN), false, run.printed);
});

test("DOC-RED-3: Vertex AI refuses the call and quotes the bearer: the crash shows it masked", async () => {
  const run = await runVariation(`echo ${TOKEN}`);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /Model provider vertex:gemini-3\.5-flash failed: 401 .*Bad credential: Bearer \[redacted\]/);
  assert.equal(run.printed.includes(TOKEN), false, run.printed);
});
