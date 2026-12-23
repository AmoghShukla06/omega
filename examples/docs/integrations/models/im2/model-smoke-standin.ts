// The `omega model smoke` output block on the Groq, Mistral, xAI, DeepSeek and OpenRouter pages.
//
// Runs the BUILT CLI (`packages/cli/dist/index.js`, so `pnpm build` first) with the command the page
// shows, but with `--base-url` pointing at a local stand-in Chat Completions server instead of the
// vendor. The stand-in answers with the one-time phrase the smoke asks for, so the CLI's own check
// passes. No key, no network. The challenge id and the duration change on every run; they are
// printed as `mpsc_<one-time id>` and `<ms>`.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> <vendor>
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
const OMEGA_CLI = path.join(REPO, "packages", "cli", "dist", "index.js");

/** What each page's command names: the vendor's base path, the model and the key variable. */
export const VENDORS = {
  groq: { basePath: "/openai/v1", model: "openai/gpt-oss-120b", keyEnv: "GROQ_API_KEY" },
  mistral: { basePath: "/v1", model: "mistral-large-latest", keyEnv: "MISTRAL_API_KEY" },
  xai: { basePath: "/v1", model: "grok-4.3", keyEnv: "XAI_API_KEY" },
  deepseek: { basePath: "/v1", model: "deepseek-flash", keyEnv: "DEEPSEEK_API_KEY" },
  openrouter: { basePath: "/api/v1", model: "qwen/qwen3-coder", keyEnv: "OPENROUTER_API_KEY" }
} as const;
export type Vendor = keyof typeof VENDORS;

interface Seen { readonly method: string; readonly path: string; readonly bearer: boolean; readonly model: string; readonly stream: boolean }

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** Answers one Chat Completions request with the phrase the prompt asks for, as JSON or as SSE. */
function answer(body: Record<string, unknown>, response: ServerResponse): void {
  const phrase = /Reply with exactly: (omega live smoke ok mpsc_[0-9a-f]{16})/.exec(JSON.stringify(body.messages))?.[1] ?? "";
  const usage = { prompt_tokens: 12, completion_tokens: 9, total_tokens: 21 };
  if (body.stream === true) {
    response.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = { id: "standin-1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: phrase }, finish_reason: null }] };
    const last = { id: "standin-1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage };
    response.end(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(last)}\n\ndata: [DONE]\n\n`);
    return;
  }
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({
    id: "standin-1", object: "chat.completion", model: body.model,
    choices: [{ index: 0, message: { role: "assistant", content: phrase }, finish_reason: "stop" }], usage
  }));
}

function runCli(args: readonly string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [OMEGA_CLI, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data: Buffer) => { stdout += data.toString("utf8"); });
    child.stderr.on("data", (data: Buffer) => { stderr += data.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

export async function main(vendor: Vendor): Promise<{ status: number | null; lines: string[]; seen: Seen[] }> {
  const spec = VENDORS[vendor];
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    void readBody(request).then((text) => {
      const body = JSON.parse(text) as Record<string, unknown>;
      seen.push({
        method: request.method ?? "", path: request.url ?? "",
        bearer: request.headers.authorization === "Bearer stand-in-key",
        model: String(body.model), stream: body.stream === true
      });
      answer(body, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const home = mkdtempSync(path.join(tmpdir(), "omega-model-smoke-"));
  try {
    const { port } = server.address() as AddressInfo;
    const result = await runCli(
      ["model", "smoke", "chat-completions-compatible", "--base-url", `http://127.0.0.1:${port}${spec.basePath}`, "--model", spec.model, "--api-key-env", spec.keyEnv],
      { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: home, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1", [spec.keyEnv]: "stand-in-key" }
    );
    if (result.status !== 0) throw new Error(`omega model smoke exited ${result.status}: ${result.stderr}`);
    const lines = result.stdout.trimEnd().split("\n").map((line) => line
      .replace(/mpsc_[0-9a-f]{16}/g, "mpsc_<one-time id>")
      .replace(/^duration: \d+ms$/, "duration: <ms>"));
    return { status: result.status, lines, seen };
  } finally {
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) {
  const vendor = process.argv[2] as Vendor;
  if (!(vendor in VENDORS)) throw new Error(`usage: model-smoke-standin.ts <${Object.keys(VENDORS).join("|")}>`);
  const { lines, seen } = await main(vendor);
  console.log(lines.join("\n"));
  for (const request of seen) {
    console.log(`stand-in saw: ${request.method} ${request.path}, model ${request.model}, ${request.bearer ? "the key as a bearer token" : "no key"}`);
  }
}
