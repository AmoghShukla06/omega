import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createOmegaAgent, type OmegaAgentHandle } from "@omega/agent-harness/agents";

// Loopback demo only: no authentication, sessions, streaming or durable resume route.
export function createHttpServer(agent: OmegaAgentHandle) {
  let busy = false; // A handle accepts one invocation at a time.
  return createServer(async (req, res) => {
    const send = (status: number, body: unknown) => {
      if (!res.destroyed) res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    };
    if (req.method !== "POST" || req.url !== "/run") {
      req.resume(); return send(404, { error: "Use POST /run" });
    }
    if (req.headers.origin !== undefined) { // Only browsers send it: no website may start a run.
      req.resume(); return send(403, { error: "Not for web pages" });
    }
    if (busy) { req.resume(); return send(409, { error: "Agent busy" }); }
    busy = true;
    const caller = new AbortController();
    res.on("close", () => caller.abort());
    try {
      let bytes = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes <= 8192) chunks.push(chunk);
      }
      if (bytes > 8192) return send(413, { error: "Body over 8 KiB" });
      let body: unknown;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { return send(400, { error: "Invalid JSON" }); }
      const task = (body as { task?: unknown } | null)?.task;
      if (typeof task !== "string" || !task.trim()) return send(400, { error: "Supply a nonempty task" });
      const result = await agent.run({ task, signal: caller.signal });
      send(200, { status: result.status, output: result.output });
    } catch {
      send(500, { error: "Run failed" }); // Never expose provider or filesystem errors.
    } finally { busy = false; }
  });
}

export async function main(workspaceRoot: string, port = 3000) {
  const agent = await createOmegaAgent({ model: "echo", workspaceRoot });
  const server = createHttpServer(agent);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
  } catch (error) { await agent.close(); throw error; }
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = async () => {
    await agent.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  };
  return { url, close };
}

if (process.argv[1] === import.meta.filename) {
  const server = await main(process.argv[2] ?? process.cwd());
  console.log(`POST ${server.url}/run with {"task":"Hello"}`);
  process.once("SIGINT", () => void server.close());
  process.once("SIGTERM", () => void server.close());
}
