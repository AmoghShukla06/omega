// The `omega eval` transcript on the evals page, run against the built CLI in a scratch directory:
// the echo model, a real-shaped Chat Completions endpoint (a local server that answers like one), and
// a spec whose model has no provider. Trace ids vary between runs, so they print as <trace id>.
// Run from the repository root after `pnpm build`:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { spawn } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vendorReply } from "@omega/core/testing";

const CLI = "packages/cli/dist/index.js";
export const FILES = [
  "examples/docs/production/evals/cli/omega.agent.json",
  "examples/docs/production/evals/cli/chat.agent.json",
  "examples/docs/production/evals/cli/omega.eval.json"
];

export const COMMANDS: readonly (readonly string[])[] = [
  ["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json", "--regression-out", "regressions.eval.json"],
  ["eval", "--spec", "chat.agent.json", "--suite", "omega.eval.json",
    "--provider", "chat-completions", "--provider-id", "local-llama", "--model", "openai/gpt-oss-120b"],
  ["eval", "--spec", "chat.agent.json", "--suite", "omega.eval.json"]
];

/** A local server that answers Chat Completions requests like a model that looks orders up. */
async function startChatServer(): Promise<{ server: Server; baseUrl: string; models: string[] }> {
  const models: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const parsed = JSON.parse(body) as { model: string; stream?: boolean; messages: { role: string; content: string }[] };
      models.push(parsed.model);
      const question = parsed.messages.filter((m) => m.role === "user").at(-1)?.content ?? "";
      const order = /[A-Z]-\d+/.exec(question)?.[0] ?? "unknown";
      const reply = vendorReply("deepseek:deepseek-flash", { text: `Order ${order} has shipped.` });
      if (parsed.stream === true) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const event of reply.sse ?? []) {
          response.write(`data: ${typeof event.data === "string" ? event.data : JSON.stringify(event.data)}\n\n`);
        }
        response.end();
      } else {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(reply.json));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${port}/v1`, models };
}

function omega(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) {
  return new Promise<{ exit: number | null; out: string }>((resolve) => {
    const child = spawn(process.execPath, [join(process.cwd(), CLI), ...args], { cwd, env });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    child.on("close", (exit) => resolve({ exit, out }));
  });
}

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-eval-cli-"));
  const home = mkdtempSync(join(tmpdir(), "omega-docs-eval-home-"));
  const chat = await startChatServer();
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_NO_UPDATE_CHECK: "1", NODE_NO_WARNINGS: "1" };
  for (const name of ["GOOGLE_APPLICATION_CREDENTIALS", "OMEGA_VERTEX_SA", "OMEGA_VERTEX_CREDS", "OMEGA_TRACE_FILE", "OTEL_EXPORTER_OTLP_ENDPOINT"]) delete env[name];
  env.OMEGA_MODEL_BASE_URL = chat.baseUrl;
  const lines: string[] = [];
  try {
    for (const file of FILES) copyFileSync(file, join(dir, file.split("/").at(-1)!));
    for (const args of COMMANDS) {
      lines.push(`$ omega ${args.join(" ")}`);
      const run = await omega(args, dir, env);
      lines.push(run.out.trimEnd().replace(/trace_[0-9a-f-]+/g, "<trace id>"), `(exit ${run.exit})`);
    }
    const regressions = JSON.parse(readFileSync(join(dir, "regressions.eval.json"), "utf8")) as { id: string; cases: { id: string }[] };
    return { lines, regressions, models: chat.models };
  } finally {
    chat.server.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).lines.join("\n"));
