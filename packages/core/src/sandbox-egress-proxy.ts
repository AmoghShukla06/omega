/**
 * @module sandbox-egress-proxy
 *
 * The proxy a local sandbox with `network: "egress"` sends its commands through. It listens on
 * 127.0.0.1 only, speaks HTTP `CONNECT` (for HTTPS and any other TCP protocol a client tunnels) and
 * plain HTTP forwarding (`GET http://host/...`), and connects only to hosts `egressAllowlist` admits
 * (`sandbox-egress-allowlist.ts`). A refused request gets `403` with the reason; nothing is sent to
 * the host. The kernel rule beside it (`sandbox-network-confinement.ts`) refuses every other
 * connection, so a program that ignores the proxy variables reaches nothing.
 *
 * The proxy resolves the name itself and connects to the address it checked, so a name cannot
 * re-resolve to another address between the check and the connection. It does not inspect TLS: an
 * admitted host gets an opaque tunnel.
 */
import { lookup } from "node:dns/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import { Duplex } from "node:stream";
import { chooseEgressAddress, type SandboxEgressAllowlist } from "./sandbox-egress-allowlist.js";
import { ownField } from "./own-fields.js";

/** One decision the proxy made, newest last; the proxy keeps the last {@link EGRESS_DECISION_LIMIT}. */
export interface SandboxEgressDecision {
  /** The host the command asked for, as it asked (a name or an address). */
  readonly host: string;
  /** The port it asked for. */
  readonly port: number;
  /** Whether the proxy connected it. */
  readonly allowed: boolean;
  /** Why it was refused. */
  readonly reason?: string;
}

/** How many decisions {@link SandboxEgressProxy.decisions} keeps. */
export const EGRESS_DECISION_LIMIT = 50;

/** Default TCP ports allowed by {@link SandboxEgressProxy} (HTTP/HTTPS only; prevents SSH/Redis/DB tunneling). */
export const DEFAULT_SANDBOX_EGRESS_ALLOWED_PORTS: ReadonlySet<number> = new Set([80, 443]);

/** Options for {@link SandboxEgressProxy}. */
export interface SandboxEgressProxyOptions {
  /** Receives each allow/deny decision without changing proxy behavior. */
  readonly onDecision?: (decision: SandboxEgressDecision) => void;
  /** Test seam: resolves a name to every address. Defaults to `dns.lookup(name, { all: true })`. */
  readonly resolve?: (host: string) => Promise<readonly string[]>;
  /**
   * TCP destination ports the proxy will forward/tunnel. Defaults to `[80, 443]`.
   * Restricting ports prevents arbitrary TCP tunneling (e.g. SSH :22, Redis :6379, Postgres :5432).
   */
  readonly allowedPorts?: readonly number[];
}

/** A started proxy for one sandbox. */
export class SandboxEgressProxy {
  private server: Server | undefined;
  private starting: Promise<number> | undefined;
  private readonly sockets = new Set<Duplex>();
  private readonly recent: SandboxEgressDecision[] = [];
  private readonly resolve: (host: string) => Promise<readonly string[]>;
  private readonly allowedPorts: ReadonlySet<number>;

  /** A proxy that admits what `allowlist` admits; nothing listens until {@link start}. */
  constructor(private readonly allowlist: SandboxEgressAllowlist, private readonly options: SandboxEgressProxyOptions = {}) {
    this.resolve = ownField(options, "resolve") ?? (async (host) => (await lookup(host, { all: true, verbatim: true })).map((entry) => entry.address));
    const configuredPorts = ownField(options, "allowedPorts");
    if (configuredPorts !== undefined) {
      const valid = configuredPorts.filter((p) => Number.isInteger(p) && p >= 1 && p <= 65_535);
      this.allowedPorts = new Set(valid);
    } else {
      this.allowedPorts = DEFAULT_SANDBOX_EGRESS_ALLOWED_PORTS;
    }
  }

  /** Starts listening on 127.0.0.1 on first call and returns the port; later calls return the same port. */
  start(): Promise<number> {
    this.starting ??= new Promise<number>((resolvePort, reject) => {
      const server = this.buildServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        // The sandbox's commands keep the process busy while they run; an idle proxy must not.
        server.unref();
        this.server = server;
        const address = server.address();
        resolvePort(typeof address === "object" && address !== null ? address.port : 0);
      });
    });
    return this.starting;
  }

  /** The URL commands are given, once listening. */
  url(): string | undefined {
    const address = this.server?.address();
    return typeof address === "object" && address !== null ? `http://127.0.0.1:${address.port}` : undefined;
  }

  /** The last decisions, oldest first. */
  decisions(): readonly SandboxEgressDecision[] {
    return [...this.recent];
  }

  /** Stops listening and ends every open tunnel. The next {@link start} listens again, on a new port. */
  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.starting = undefined;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    for (const channel of this.channels) channel.destroy();
    this.channels.clear();
    if (server !== undefined) await new Promise<void>((done) => server.close(() => done()));
  }

  private buildServer(): Server {
    const server = createServer((request, response) => {
      void this.forward(request, response);
    });
    server.on("connect", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      void this.tunnel(request, socket, head);
    });
    server.on("clientError", (_error, socket) => {
      socket.destroy();
    });
    return server;
  }

  private record(decision: SandboxEgressDecision): void {
    this.recent.push(decision);
    if (this.recent.length > EGRESS_DECISION_LIMIT) this.recent.shift();
    try {
      this.options.onDecision?.(decision);
    } catch {
      // A receipt sink is observational and cannot change the network decision.
    }
  }

  private track(socket: Duplex): void {
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
  }

  private async tunnel(request: IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
    this.track(client);
    client.on("error", () => client.destroy());
    const target = parseAuthority(ownField(request, "url") ?? "");
    if (target === undefined) {
      refuseSocket(client, 400, "CONNECT needs host:port");
      return;
    }
    const choice = await chooseEgressAddress(this.allowlist, target.host, this.resolve);
    if ("refused" in choice) {
      this.record({ host: target.host, port: target.port, allowed: false, reason: choice.refused });
      refuseSocket(client, 403, `egress refused by the Omega sandbox: ${choice.refused}`);
      return;
    }
    if (!this.allowedPorts.has(target.port)) {
      const reason = `port ${target.port} is not in allowed egress ports (${[...this.allowedPorts].sort((a, b) => a - b).join(", ")})`;
      this.record({ host: target.host, port: target.port, allowed: false, reason });
      refuseSocket(client, 403, `egress refused by the Omega sandbox: ${reason}`);
      return;
    }
    this.record({ host: target.host, port: target.port, allowed: true });
    const upstream: Socket = connect({ host: choice.address, port: target.port });
    this.track(upstream);
    upstream.setTimeout(60_000, () => upstream.destroy(new Error("upstream idle timeout")));
    upstream.once("connect", () => {
      if (client.destroyed) { upstream.destroy(); return; }
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", (error) => {
      if (!client.destroyed) refuseSocket(client, 502, `egress failed in the Omega sandbox proxy: ${error.message}`);
    });
    upstream.once("close", () => { if (!client.destroyed) client.destroy(); });
    client.once("close", () => upstream.destroy());
  }

  private async forward(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let url: URL;
    try {
      url = new URL(ownField(request, "url") ?? "");
    } catch {
      refuseResponse(response, 400, "a proxy request needs an absolute http:// URL");
      return;
    }
    if (url.protocol !== "http:") {
      refuseResponse(response, 400, `only http:// is forwarded; tunnel ${url.protocol} with CONNECT`);
      return;
    }
    const port = url.port === "" ? 80 : Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      refuseResponse(response, 400, "a proxy request needs a valid port (1..65535)");
      return;
    }
    const choice = await chooseEgressAddress(this.allowlist, url.hostname, this.resolve);
    if ("refused" in choice) {
      this.record({ host: url.hostname, port, allowed: false, reason: choice.refused });
      refuseResponse(response, 403, `egress refused by the Omega sandbox: ${choice.refused}`);
      return;
    }
    if (!this.allowedPorts.has(port)) {
      const reason = `port ${port} is not in allowed egress ports (${[...this.allowedPorts].sort((a, b) => a - b).join(", ")})`;
      this.record({ host: url.hostname, port, allowed: false, reason });
      refuseResponse(response, 403, `egress refused by the Omega sandbox: ${reason}`);
      return;
    }
    this.record({ host: url.hostname, port, allowed: true });
    const headers: Record<string, string | string[] | undefined> = { ...request.headers, host: url.host };
    delete headers["proxy-connection"];
    delete headers["proxy-authorization"];
    const upstream = httpRequest(
      { host: choice.address, port, method: request.method, path: `${url.pathname}${url.search}`, headers },
      (reply) => {
        reply.on("error", () => { if (!response.destroyed) response.destroy(); });
        response.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(response);
      }
    );
    upstream.setTimeout(60_000, () => upstream.destroy(new Error("upstream request timeout")));
    upstream.on("error", (error) => {
      if (!response.headersSent) refuseResponse(response, 502, `egress failed in the Omega sandbox proxy: ${error.message}`);
      else response.destroy();
    });
    // Ensure aborted client connections never leak open upstream sockets/FDs.
    request.on("error", () => upstream.destroy());
    response.on("close", () => { if (!response.writableFinished) upstream.destroy(); });
    request.pipe(upstream);
  }

  private channelServer: Server | undefined;
  private readonly channels = new Set<Duplex>();

  /**
   * Serves the Linux `egress` bridge of ONE command over `stream`, the inherited descriptor the bridge reads (a socketpair end
   * the command's spawner holds), with the same rules as {@link start}. There is no listening socket and no path: only the
   * process that was handed the other end can send a request, so another sandbox, even one of the same OS user, cannot
   * reach this allowlist. The stream is framed (see {@link LINUX_EGRESS_CHANNEL_FRAMES}); each frame names one proxied
   * connection. {@link close}, or the stream ending, ends every connection it carries.
   */
  serveChannel(stream: Duplex): void {
    this.channelServer ??= this.buildServer();
    const server = this.channelServer;
    const connections = new Map<number, EgressChannelConnection>();
    this.channels.add(stream);
    const send = (type: number, id: number, payload: Buffer = Buffer.alloc(0)): boolean => {
      if (stream.destroyed || !stream.writable) return true;
      const header = Buffer.alloc(9);
      header.writeUInt8(type, 0);
      header.writeUInt32BE(id, 1);
      header.writeUInt32BE(payload.length, 5);
      return stream.write(payload.length === 0 ? header : Buffer.concat([header, payload]));
    };
    // Backpressure, both ways. Towards the host: a connection whose reader is slow stops the channel from being read
    // (`pause`) until that reader asks for more, so the kernel's socket buffer, not this process, holds the rest.
    // Towards the command: a write the channel does not take yet holds the connection's `_write` until `drain`.
    const stalled = new Set<EgressChannelConnection>();
    const resumeWhenIdle = (connection: EgressChannelConnection): void => {
      stalled.delete(connection);
      if (stalled.size === 0 && !stream.destroyed) stream.resume();
    };
    const waitForDrain = (done: () => void): void => {
      const finish = (): void => {
        stream.off("drain", finish);
        stream.off("close", finish);
        done();
      };
      stream.once("drain", finish);
      stream.once("close", finish);
    };
    let pending: Buffer = Buffer.alloc(0);
    // The cap: whatever this channel holds in memory (a partial frame, every connection's unread bytes, what the channel
    // has not yet sent). A peer that ignores the pause cannot pass it; the channel closes with a fixed, value-free error.
    const bufferedBytes = (): number => {
      let total = pending.length + (stream.writableLength ?? 0);
      for (const connection of connections.values()) total += connection.readableLength;
      return total;
    };
    stream.on("data", (chunk: Buffer) => {
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      for (;;) {
        if (pending.length < 9) break;
        const type = pending.readUInt8(0);
        const id = pending.readUInt32BE(1);
        const length = pending.readUInt32BE(5);
        if (length > EGRESS_CHANNEL_MAX_FRAME) {
          stream.destroy();
          return;
        }
        if (pending.length < 9 + length) break;
        const payload = pending.subarray(9, 9 + length);
        pending = pending.subarray(9 + length);
        if (type === EGRESS_FRAME_OPEN) {
          if (connections.has(id)) {
            // An id that is still open cannot be opened again: the peer is broken or hostile, so the channel ends.
            stream.destroy();
            return;
          }
          if (connections.size >= LINUX_EGRESS_CHANNEL_MAX_CONNECTIONS) {
            // Fail closed: no connection (and so no upstream socket) is made for it; the peer is told it is closed.
            send(EGRESS_FRAME_CLOSE, id);
            continue;
          }
          const connection = new EgressChannelConnection(
            (data) => send(EGRESS_FRAME_DATA, id, data),
            waitForDrain,
            () => {
              send(EGRESS_FRAME_CLOSE, id);
              connections.delete(id);
              resumeWhenIdle(connection);
            },
            () => resumeWhenIdle(connection)
          );
          connections.set(id, connection);
          server.emit("connection", connection);
        } else if (type === EGRESS_FRAME_DATA) {
          const connection = connections.get(id);
          if (connection !== undefined && !connection.push(Buffer.from(payload))) {
            stalled.add(connection);
            stream.pause();
          }
        } else if (type === EGRESS_FRAME_CLOSE) {
          const connection = connections.get(id);
          connections.delete(id);
          connection?.push(null);
          // An ended reader never asks for more, so it must not keep the channel paused.
          if (connection !== undefined) resumeWhenIdle(connection);
        }
      }
      if (bufferedBytes() > LINUX_EGRESS_CHANNEL_MAX_BUFFERED_BYTES) {
        // `pending` may still be a view into the chunk the peer sent; nothing of it is repeated in the error.
        stream.destroy(new Error(LINUX_EGRESS_CHANNEL_BUFFER_LIMIT_MESSAGE));
      }
    });
    const ended = (): void => {
      this.channels.delete(stream);
      for (const connection of connections.values()) connection.destroy();
      connections.clear();
      stalled.clear();
    };
    stream.once("close", ended);
    stream.on("error", () => stream.destroy());
  }
}

/**
 * The most bytes one channel may hold in this process at once (a partial frame, each connection's unread bytes, what the
 * channel has not sent yet). Backpressure keeps a well-behaved peer far below it; a peer that does not honour the pause is
 * cut off at it.
 */
export const LINUX_EGRESS_CHANNEL_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
/**
 * The most connections one channel carries at once. An OPEN past it is answered with a CLOSE for its id and makes nothing (no
 * upstream socket, no buffer), so a command cannot use up the host process's descriptors; ids are free again as connections end.
 */
export const LINUX_EGRESS_CHANNEL_MAX_CONNECTIONS = 128;
/** What the channel is closed with when it passes {@link LINUX_EGRESS_CHANNEL_MAX_BUFFERED_BYTES}: fixed, it never carries the peer's bytes. */
export const LINUX_EGRESS_CHANNEL_BUFFER_LIMIT_MESSAGE = "egress channel buffer limit exceeded";

/** Frame types of the Linux `egress` channel: a 9-byte header (type u8, connection id u32, payload length u32, big-endian), then the payload. */
export const LINUX_EGRESS_CHANNEL_FRAMES = { open: 1, data: 2, close: 3 } as const;
const EGRESS_FRAME_OPEN = LINUX_EGRESS_CHANNEL_FRAMES.open;
const EGRESS_FRAME_DATA = LINUX_EGRESS_CHANNEL_FRAMES.data;
const EGRESS_FRAME_CLOSE = LINUX_EGRESS_CHANNEL_FRAMES.close;
const EGRESS_CHANNEL_MAX_FRAME = 1 << 20;

/** One proxied connection carried by the channel, shaped enough like a socket for `http.Server` to serve it. */
class EgressChannelConnection extends Duplex {
  readonly remoteAddress = "127.0.0.1";
  private reported = false;
  /**
   * `onWrite` sends one frame and says whether the channel took it without queueing; `waitForDrain` calls back once it can take
   * more (or is gone); `onClose` reports the end; `onWantsMore` says this connection's reader drained its buffer.
   */
  constructor(
    private readonly onWrite: (data: Buffer) => boolean,
    private readonly waitForDrain: (done: () => void) => void,
    private readonly onClose: () => void,
    private readonly onWantsMore: () => void
  ) {
    super({ allowHalfOpen: true });
  }
  override _read(): void {
    this.onWantsMore();
  }
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    let accepted = true;
    for (let offset = 0; offset < chunk.length; offset += EGRESS_CHANNEL_MAX_FRAME) accepted = this.onWrite(chunk.subarray(offset, offset + EGRESS_CHANNEL_MAX_FRAME)) && accepted;
    if (accepted) done();
    else this.waitForDrain(() => done());
  }
  override _final(done: (error?: Error | null) => void): void {
    this.finish();
    done();
  }
  override _destroy(error: Error | null, done: (error?: Error | null) => void): void {
    this.finish();
    done(error);
  }
  private finish(): void {
    if (this.reported) return;
    this.reported = true;
    this.onClose();
  }
  setTimeout(): this { return this; }
  setNoDelay(): this { return this; }
  setKeepAlive(): this { return this; }
  ref(): this { return this; }
  unref(): this { return this; }
}

function parseAuthority(authority: string): { host: string; port: number } | undefined {
  const match = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(authority);
  if (match === null) return undefined;
  const port = Number(match[2]);
  return port >= 1 && port <= 65_535 ? { host: match[1]!, port } : undefined;
}

function refuseSocket(socket: Duplex, status: number, message: string): void {
  const reason = status === 403 ? "Forbidden" : status === 400 ? "Bad Request" : "Bad Gateway";
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${message}\n`);
}

function refuseResponse(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { "content-type": "text/plain", connection: "close" });
  response.end(`${message}\n`);
}
