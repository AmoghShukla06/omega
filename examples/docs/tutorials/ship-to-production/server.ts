// Ship to production, step 5: serve the desk over HTTP with a health check, the spend cap and the
// trace exporter, and flush the traces when the process is asked to stop.
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { OmegaSpendBudgetExceededError } from "@omega/core";
import { deskBudget } from "./budget.ts";
import { createDesk } from "./desk.ts";
import { createTraceExporter } from "./tracing.ts";

async function readMessage(req: IncomingMessage) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 16_384) return undefined; // (1)
  }
  try {
    const message = (JSON.parse(body) as { message?: unknown }).message;
    return typeof message === "string" && message.trim() !== "" ? message : undefined;
  } catch {
    return undefined;
  }
}

export function createDeskServer(env = process.env) {
  const exporter = createTraceExporter(env);
  const app = createDesk({ spendBudget: deskBudget(), ...(exporter ? { trace: exporter } : {}) });
  const server = createServer(async (req, res) => {
    const send = (status: number, json: unknown) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(json));
    if (req.method === "GET" && req.url === "/health") return send(200, { status: "ok" }); // (2)
    if (req.method !== "POST" || req.url !== "/chat") return send(404, { error: "Not found." });
    if (req.headers.origin !== undefined) return send(403, { error: "Not for web pages." }); // (3)
    const message = await readMessage(req);
    if (message === undefined) return send(400, { error: 'Send {"message": "..."}.' });
    try {
      const result = await app.run(message);
      return send(200, { reply: String(result.content) });
    } catch (error) {
      if (error instanceof OmegaSpendBudgetExceededError) {
        return send(429, { error: "This conversation is over its budget." });
      }
      console.error(error); // (4)
      return send(502, { error: "The desk could not answer." });
    }
  });
  const stop = async () => { // (5)
    await new Promise((resolve) => server.close(resolve));
    await exporter?.flush();
    exporter?.close();
  };
  return { server, stop };
}

export async function main(env = process.env) {
  const { server, stop } = createDeskServer(env);
  process.once("SIGTERM", () => void stop()); // (6)
  const port = Number(env.PORT ?? 8787);
  const host = env.HOST ?? "127.0.0.1";
  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  console.log(`support desk on http://${host}:${(server.address() as AddressInfo).port}`);
  return { server, stop };
}

if (process.argv[1] === import.meta.filename) await main();
