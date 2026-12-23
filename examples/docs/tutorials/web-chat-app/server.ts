// The HTTP plumbing every step of "Build a web chat app" shares, on node:http alone: a route table,
// JSON bodies, files from public/, and the server-sent event stream the page reads.
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** Sends one server-sent event to the page. */
export type Send = (event: string, data: unknown) => void;

export type Handler = (req: IncomingMessage, res: ServerResponse, params: string[]) => unknown;

/** `"METHOD /path"` to its handler. A `:name` segment matches one segment, passed in `params`. */
export type Routes = Readonly<Record<string, Handler>>;

export function createAppServer(routes: Routes): Server {
  const table = Object.entries(routes).map(([key, handler]) => {
    const [method, path] = key.split(" ") as [string, string];
    return { method, pattern: new RegExp(`^${path.replace(/:\w+/g, "([\\w-]+)")}$`), handler };
  });
  return createServer(async (req, res) => {
    // A browser sends the calling page's Origin, so another site can neither chat nor approve.
    const { origin } = req.headers;
    const { localAddress, localPort } = req.socket;
    const own = ["127.0.0.1", "localhost", localAddress].map((host) => `http://${host}:${localPort}`);
    if (origin !== undefined && ![...own, process.env.PAGE_ORIGIN].includes(origin)) return json(res, 403, { error: "Wrong origin." });
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const route = table.find((entry) => entry.method === req.method && entry.pattern.test(path));
    if (route === undefined) return json(res, 404, { error: "No route." });
    try {
      await route.handler(req, res, route.pattern.exec(path)!.slice(1));
    } catch (error) {
      console.error(error);
      if (res.headersSent) res.end();
      else json(res, 500, { error: "The server failed." });
    }
  });
}

/** The request's JSON object, or undefined when it is not one or is over `maxBytes`. */
export async function readJson(req: IncomingMessage, maxBytes = 16 * 1024) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes <= maxBytes) chunks.push(chunk);
  }
  if (bytes > maxBytes) return undefined;
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const isObject = typeof value === "object" && value !== null && !Array.isArray(value);
    return isObject ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

export function openEventStream(res: ServerResponse): Send {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" }); // (1)
  return (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); // (2)
  };
}

/** A route that answers with one file, read on each request so an edit shows on reload. */
export function file(url: URL, contentType: string): Handler {
  return async (_req, res) => {
    res.writeHead(200, { "content-type": contentType }).end(await readFile(url));
  };
}

/** Listen on `host`, and return the server's base URL. */
export async function listen(server: Server, port: number, host = "127.0.0.1") {
  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  return `http://${host}:${(server.address() as AddressInfo).port}`;
}

/** Close the server, and every connection still open. */
export async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
