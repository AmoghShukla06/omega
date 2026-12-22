// The embedded swarm hub: the same `/swarm/v1` routes `omega serve` mounts, on 127.0.0.1 only, for a local swarm run
// and its local workers. Nothing else is served: no Studio, no run claims, no serve token.
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createSwarmMount,
  SWARM_PREFIX,
  type SwarmHub,
  type SwarmMountOptions,
} from "./mounts/swarm.js";
import type { ServeMountContext } from "./mounts/types.js";

export interface LoopbackSwarmHub {
  /** `http://127.0.0.1:<port>`: the URL a local `omega worker --swarm` joins. */
  readonly url: string;
  readonly hub: SwarmHub;
  close(): Promise<void>;
}

/** Start an embedded `/swarm/v1` hub on loopback. `port` defaults to a free one. */
export async function startLoopbackSwarmHub(
  options: SwarmMountOptions & { readonly port?: number } = {},
): Promise<LoopbackSwarmHub> {
  // Swarms are created with `hub.createSwarm` by the embedder; over HTTP only a caller holding this token may create
  // one, so no other local process can mint or replace a swarm's token.
  const swarm = createSwarmMount({
    ...options,
    operatorToken: options.operatorToken ?? randomBytes(24).toString("base64url"),
  });
  const server = createServer((req, res) => {
    const send = (status: number, value: unknown, headers: Record<string, string> = {}): void => {
      if (!res.headersSent)
        res.writeHead(status, { ...headers, "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(value));
    };
    const url = new URL(
      (Object.hasOwn(req, "url") ? req.url : undefined) ?? "/",
      "http://127.0.0.1",
    );
    if (!url.pathname.startsWith(`${SWARM_PREFIX}/`)) {
      req.resume();
      send(404, { error: { code: "not_found", message: "Not found." } });
      return;
    }
    // The swarm mount reads only these fields of a serve request; the hub's own bearer checks still apply.
    const context = {
      method: req.method ?? "GET",
      pathname: url.pathname,
      search: url.search,
      studioPage: false,
      req,
      res,
      cors: {},
      tokenAccepted: false,
      sendJson: (
        status: number,
        value: unknown,
        _headOnly?: boolean,
        headers?: Record<string, string>,
      ) => send(status, value, headers),
      sendError: (
        status: number,
        code: string,
        message: string,
        headers?: Record<string, string>,
      ) => send(status, { error: { code, message } }, headers),
    } as unknown as ServeMountContext;
    Promise.resolve(swarm.mount.handle(context)).catch(() =>
      send(500, { error: { code: "server_error", message: "Swarm operation failed." } }),
    );
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(
        (Object.hasOwn(options, "port") ? options.port : undefined) ?? 0,
        "127.0.0.1",
        () => resolve(),
      );
    });
  } catch (error) {
    swarm.close();
    throw error;
  }
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    hub: swarm.hub,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      swarm.close();
    },
  };
}
