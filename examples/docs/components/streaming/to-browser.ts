// Send an agent's answer to a browser as it is written: an HTTP handler that turns text deltas into
// server-sent events. In the browser, `new EventSource("/chat?q=...")` receives them.
import { createServer, type Server } from "node:http";
import { runAgent } from "@omega/core";

export function chatServer(): Server {
  return createServer(async (req, res) => {
    const site = req.headers["sec-fetch-site"];
    if (site === "cross-site" || site === "same-site") return void res.writeHead(403).end(); // (1)
    const question = new URL(req.url ?? "/", "http://localhost").searchParams.get("q") ?? "";
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" }); // (2)
    const send = (event: string, data: unknown) =>
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

    const stop = new AbortController();
    res.on("close", () => stop.abort()); // (3)
    try {
      const result = await runAgent(
        { name: "Helper", instructions: "Answer in one sentence.", model: "openai:gpt-4o-mini" },
        question,
        {
          run: {
            signal: stop.signal,
            onModelStreamEvent: (event) => {
              if (event.kind === "model.stream.delta" && typeof event.content === "string") {
                send("delta", event.content); // (4)
              }
            }
          }
        }
      );
      send("done", { content: result.content, usage: result.usage }); // (5)
    } catch (error) {
      if (!stop.signal.aborted) send("error", { message: (error as Error).message }); // (6)
    }
    res.end();
  });
}

if (process.argv[1] === import.meta.filename) {
  chatServer().listen(8787, "127.0.0.1", () => console.log("http://127.0.0.1:8787/?q=Hello"));
}
