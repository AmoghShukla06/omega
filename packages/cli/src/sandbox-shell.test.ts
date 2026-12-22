import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sandboxCommand } from "./sandbox-command.js";
import {
  buildChannelWebSocketUrl,
  type ChannelSocketLike,
  ClientFrame,
  DEFAULT_PTY_COLS,
  DEFAULT_PTY_ROWS,
  DEFAULT_PTY_TERM,
  DEFAULT_STDIN_WINDOW_BYTES,
  decodeChannelFrame,
  encodeChannelFrame,
  encodeResizeFrame,
  encodeWindowGrant,
  normalizePtyDimensions,
  normalizePtyTerm,
  parseChannelTokenResponse,
  runSandboxShell,
  SANDBOX_CHANNEL_SUBPROTOCOL,
  SANDBOX_CHANNEL_TOKEN_PREFIX,
  SANDBOX_CHANNEL_TRANSPORT_KIND,
  ServerFrame,
} from "./sandbox-shell.js";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
});

const ALLOWED_EXEC_KEYS = new Set(["argv", "cwd", "env", "timeoutSeconds", "pty"]);
const ALLOWED_PTY_KEYS = new Set(["cols", "rows", "term"]);
const PTY_TERM_RE = /^[a-zA-Z0-9._+-]{1,64}$/;

function makeNestedTokenReply(
  sandboxId: string,
  url: string,
  token = "sct_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  limits = {
    maxPayloadBytes: 65536,
    outputWindowBytes: 262144,
    stdinWindowBytes: DEFAULT_STDIN_WINDOW_BYTES,
    maxStreams: 8,
  },
) {
  return {
    schemaVersion: "omega-workspace-sandboxes/v2",
    channel: {
      token,
      sandboxId,
      url,
      transport: {
        kind: SANDBOX_CHANNEL_TRANSPORT_KIND,
        protocols: [SANDBOX_CHANNEL_SUBPROTOCOL, `${SANDBOX_CHANNEL_TOKEN_PREFIX}${token}`],
      },
      expiresAt: "2026-12-19T15:00:00.000Z",
      ttlSeconds: 60,
      limits,
    },
  };
}

function encodeServerWindow(stream: number, credit: number): Uint8Array {
  const payload = new Uint8Array(4);
  new DataView(payload.buffer).setUint32(0, credit >>> 0, false);
  return encodeChannelFrame(ServerFrame.window, stream, payload);
}

/**
 * Strict fake matching the real sandbox channel server (`omega.channel.v1`):
 * - Validates `exec` frames against `{ argv, cwd, env, timeoutSeconds, pty }` and strict PTY bounds.
 * - Accepts `ClientFrame.resize` (`0x06`) ONLY on PTY streams with 4-byte valid `[cols: u16 BE][rows: u16 BE]`.
 * - Rejects unknown frame types or resize on non-PTY streams with `ServerFrame.error` (`validation`).
 * - Enforces the server's `stdinWindowBytes` (default 32 KiB) flow-control window and fails on overflow.
 */
class StrictFakeChannelServer extends EventEmitter implements ChannelSocketLike {
  binaryType = "arraybuffer";
  readyState = 0;
  readonly sent: Uint8Array[] = [];
  readonly closed: Array<{ code?: number; reason?: string }> = [];
  readonly stdinChunks: Uint8Array[] = [];
  readonly resizes: Array<{ cols: number; rows: number }> = [];
  cancelCount = 0;
  stdinOutstanding = 0;
  maxStdinOutstandingSeen = 0;
  stdinEofReceived = false;
  execPayload: Record<string, unknown> | undefined;
  readonly stdinWindowBytes: number;
  readonly autoGrantStdin: boolean;

  constructor(opts: { stdinWindowBytes?: number; autoGrantStdin?: boolean } = {}) {
    super();
    this.stdinWindowBytes = opts.stdinWindowBytes ?? DEFAULT_STDIN_WINDOW_BYTES;
    this.autoGrantStdin = opts.autoGrantStdin ?? false;
  }

  send(data: Uint8Array | ArrayBuffer): void {
    const raw = data instanceof Uint8Array ? data : new Uint8Array(data);
    this.sent.push(raw);
    const frame = decodeChannelFrame(raw);

    if (frame.type === ClientFrame.exec) {
      const parsed = JSON.parse(new TextDecoder().decode(frame.payload)) as Record<string, unknown>;
      const extraKeys = Object.keys(parsed).filter((k) => !ALLOWED_EXEC_KEYS.has(k));
      if (extraKeys.length > 0) {
        this.emitServerJson(ServerFrame.error, frame.stream, {
          code: "validation",
          message: `The exec frame has no field "${extraKeys[0]}": it takes argv, cwd, env, timeoutSeconds and pty.`,
        });
        return;
      }
      if (parsed.pty !== undefined) {
        if (parsed.pty === null || typeof parsed.pty !== "object" || Array.isArray(parsed.pty)) {
          this.emitServerJson(ServerFrame.error, frame.stream, {
            code: "validation",
            message: '"pty" must be a JSON object with "cols" and "rows".',
          });
          return;
        }
        const ptyObj = parsed.pty as Record<string, unknown>;
        const extraPty = Object.keys(ptyObj).filter((k) => !ALLOWED_PTY_KEYS.has(k));
        if (extraPty.length > 0) {
          this.emitServerJson(ServerFrame.error, frame.stream, {
            code: "validation",
            message: `"pty" has unsupported field "${extraPty[0]}".`,
          });
          return;
        }
        const { cols, rows, term } = ptyObj;
        if (
          typeof cols !== "number" ||
          !Number.isSafeInteger(cols) ||
          cols < 1 ||
          cols > 500 ||
          typeof rows !== "number" ||
          !Number.isSafeInteger(rows) ||
          rows < 1 ||
          rows > 200 ||
          (term !== undefined && (typeof term !== "string" || !PTY_TERM_RE.test(term)))
        ) {
          this.emitServerJson(ServerFrame.error, frame.stream, {
            code: "validation",
            message: "Invalid PTY geometry or term.",
          });
          return;
        }
      }
      this.execPayload = parsed;
      this.emitServerJson(ServerFrame.started, frame.stream, {
        execId: "exec_1",
        outputWindowBytes: 262144,
        stdinWindowBytes: this.stdinWindowBytes,
        ...(parsed.pty !== undefined ? { pty: parsed.pty } : {}),
      });
      return;
    }

    if (frame.type === ClientFrame.stdin) {
      if (this.stdinOutstanding + frame.payload.byteLength > this.stdinWindowBytes) {
        this.emitServerJson(ServerFrame.error, frame.stream, {
          code: "validation",
          message: "Stdin sent beyond the window the server granted.",
          detail: { reason: "flow_control" },
        });
        return;
      }
      this.stdinOutstanding += frame.payload.byteLength;
      if (this.stdinOutstanding > this.maxStdinOutstandingSeen) {
        this.maxStdinOutstandingSeen = this.stdinOutstanding;
      }
      this.stdinChunks.push(new Uint8Array(frame.payload));
      if (this.autoGrantStdin) {
        this.grantStdin(frame.stream, frame.payload.byteLength);
      }
      return;
    }

    if (frame.type === ClientFrame.stdinEof) {
      this.stdinEofReceived = true;
      return;
    }

    if (frame.type === ClientFrame.window) {
      return;
    }

    if (frame.type === ClientFrame.cancel) {
      this.cancelCount += 1;
      return;
    }

    if (frame.type === ClientFrame.resize) {
      if (this.execPayload?.pty === undefined) {
        this.emitServerJson(ServerFrame.error, frame.stream, {
          code: "validation",
          message: "Resize is only supported on a PTY exec stream.",
        });
        return;
      }
      if (frame.payload.byteLength !== 4) {
        this.emitServerJson(ServerFrame.error, frame.stream, {
          code: "validation",
          message: "A resize frame holds 4 bytes ([cols: u16 BE][rows: u16 BE]).",
        });
        return;
      }
      const view = new DataView(
        frame.payload.buffer,
        frame.payload.byteOffset,
        frame.payload.byteLength,
      );
      const cols = view.getUint16(0, false);
      const rows = view.getUint16(2, false);
      if (cols < 1 || cols > 500 || rows < 1 || rows > 200) {
        this.emitServerJson(ServerFrame.error, frame.stream, {
          code: "validation",
          message: "Resize dimensions out of bounds.",
        });
        return;
      }
      this.resizes.push({ cols, rows });
      return;
    }

    this.emitServerJson(ServerFrame.error, frame.stream, {
      code: "validation",
      message: "Unknown frame type.",
    });
  }

  grantStdin(stream: number, bytes: number): void {
    this.stdinOutstanding = Math.max(0, this.stdinOutstanding - bytes);
    this.emit("message", { data: encodeServerWindow(stream, bytes) });
  }

  close(code?: number, reason?: string): void {
    if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) {
      throw new DOMException(
        `The close code must be either 1000, or between 3000 and 4999. ${code} is neither.`,
        "InvalidAccessError",
      );
    }
    this.readyState = 3;
    this.closed.push({
      ...(code !== undefined ? { code } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.on(type, listener);
  }

  emitOpen(sandboxId = "sbx-99"): void {
    this.readyState = 1;
    this.emit("open", {});
    this.emitServerJson(ServerFrame.hello, 0, {
      protocol: SANDBOX_CHANNEL_SUBPROTOCOL,
      sandboxId,
      maxPayloadBytes: 65536,
      outputWindowBytes: 262144,
      stdinWindowBytes: this.stdinWindowBytes,
      maxStreams: 8,
      capabilities: { pty: true },
    });
  }

  emitServerFrame(type: number, stream: number, payload: Uint8Array): void {
    this.emit("message", { data: encodeChannelFrame(type, stream, payload) });
  }

  emitServerJson(type: number, stream: number, value: unknown): void {
    this.emitServerFrame(type, stream, new TextEncoder().encode(JSON.stringify(value)));
  }
}

class ControllableStdin extends EventEmitter {
  pauseCount = 0;
  resumeCount = 0;
  paused = false;

  pause(): this {
    this.paused = true;
    this.pauseCount += 1;
    return this;
  }

  resume(): this {
    this.paused = false;
    this.resumeCount += 1;
    return this;
  }
}

class ControllableTtyStdin extends ControllableStdin {
  isTTY = true;
  isRaw = false;
  readonly rawModeCalls: boolean[] = [];

  setRawMode(mode: boolean): this {
    this.isRaw = mode;
    this.rawModeCalls.push(mode);
    return this;
  }
}

class ControllableStdout extends EventEmitter {
  isTTY = true;
  columns: number;
  rows: number;

  constructor(columns = 120, rows = 40) {
    super();
    this.columns = columns;
    this.rows = rows;
  }
}

describe("sandbox-shell protocol and runner", () => {
  it("encodes and decodes binary channel frames, output window grants, and PTY resize 0x06 frames", () => {
    const payload = new TextEncoder().encode("hello");
    const encoded = encodeChannelFrame(ClientFrame.stdin, 7, payload);
    const decoded = decodeChannelFrame(encoded);
    expect(decoded.type).toBe(ClientFrame.stdin);
    expect(decoded.stream).toBe(7);
    expect(new TextDecoder().decode(decoded.payload)).toBe("hello");

    const win = decodeChannelFrame(encodeWindowGrant(1, 4096));
    expect(win.type).toBe(ClientFrame.window);
    expect(new DataView(win.payload.buffer, win.payload.byteOffset).getUint32(0, false)).toBe(4096);

    const resize = decodeChannelFrame(encodeResizeFrame(1, 132, 43));
    expect(resize.type).toBe(ClientFrame.resize);
    expect(resize.stream).toBe(1);
    expect(resize.payload.byteLength).toBe(4);
    const resizeView = new DataView(
      resize.payload.buffer,
      resize.payload.byteOffset,
      resize.payload.byteLength,
    );
    expect(resizeView.getUint16(0, false)).toBe(132);
    expect(resizeView.getUint16(2, false)).toBe(43);

    // Clamps out-of-range and invalid dimensions cleanly to server bounds (1..500 x 1..200)
    const clamped = decodeChannelFrame(encodeResizeFrame(1, 999, 999));
    const clampedView = new DataView(
      clamped.payload.buffer,
      clamped.payload.byteOffset,
      clamped.payload.byteLength,
    );
    expect(clampedView.getUint16(0, false)).toBe(500);
    expect(clampedView.getUint16(2, false)).toBe(200);
    expect(normalizePtyDimensions(undefined, Number.NaN)).toEqual({
      cols: DEFAULT_PTY_COLS,
      rows: DEFAULT_PTY_ROWS,
    });
    expect(normalizePtyTerm("xterm-256color")).toBe("xterm-256color");
    expect(normalizePtyTerm("bad term;rm")).toBe(DEFAULT_PTY_TERM);

    expect(Object.keys(ClientFrame).sort()).toEqual([
      "cancel",
      "exec",
      "resize",
      "stdin",
      "stdinEof",
      "window",
    ]);
  });

  it("parses the real nested channel token payload and rejects legacy top-level token payloads", () => {
    const valid = parseChannelTokenResponse(
      makeNestedTokenReply(
        "sbx-1",
        "wss://console.example.com/workspace/sandboxes/sbx-1/channel",
        "sct_token_abc",
      ),
    );
    expect(valid).toEqual({
      token: "sct_token_abc",
      url: "wss://console.example.com/workspace/sandboxes/sbx-1/channel",
      protocols: [SANDBOX_CHANNEL_SUBPROTOCOL, `${SANDBOX_CHANNEL_TOKEN_PREFIX}sct_token_abc`],
      stdinWindowBytes: DEFAULT_STDIN_WINDOW_BYTES,
      maxPayloadBytes: 65536,
    });

    expect(() =>
      parseChannelTokenResponse({
        token: "tok_top_level_only",
        url: "/workspace/sandboxes/sbx-1/channel",
      }),
    ).toThrow(/channel/i);

    expect(() =>
      parseChannelTokenResponse({
        schemaVersion: "omega-workspace-sandboxes/v2",
        channel: {
          token: "sct_abc",
          url: "wss://console.example.com/workspace/sandboxes/sbx-1/channel",
          transport: { kind: SANDBOX_CHANNEL_TRANSPORT_KIND, protocols: ["omega.channel.v1"] },
        },
      }),
    ).toThrow(/protocols/i);

    expect(() =>
      parseChannelTokenResponse({
        schemaVersion: "omega-workspace-sandboxes/v2",
        channel: {
          token: "sct_abc",
          url: "wss://console.example.com/workspace/sandboxes/sbx-1/channel",
          transport: {
            kind: SANDBOX_CHANNEL_TRANSPORT_KIND,
            protocols: ["omega.channel.v1", "omega.token.wrong"],
          },
        },
      }),
    ).toThrow(/subprotocol/i);
  });

  it("pins minted WebSocket URLs to the base origin and wss: (allowing ws: only for matching loopback)", () => {
    expect(
      buildChannelWebSocketUrl(
        "https://console.example.com",
        "sbx-1",
        "wss://console.example.com/workspace/sandboxes/sbx-1/channel",
      ),
    ).toBe("wss://console.example.com/workspace/sandboxes/sbx-1/channel");

    expect(
      buildChannelWebSocketUrl(
        "https://console.example.com:8443/prefix",
        "sbx-1",
        "wss://console.example.com:8443/workspace/sandboxes/sbx-1/channel",
      ),
    ).toBe("wss://console.example.com:8443/workspace/sandboxes/sbx-1/channel");

    expect(
      buildChannelWebSocketUrl(
        "http://127.0.0.1:8787",
        "sbx-1",
        "ws://127.0.0.1:8787/workspace/sandboxes/sbx-1/channel",
      ),
    ).toBe("ws://127.0.0.1:8787/workspace/sandboxes/sbx-1/channel");

    expect(
      buildChannelWebSocketUrl(
        "http://[::1]:8787",
        "sbx-1",
        "ws://[::1]:8787/workspace/sandboxes/sbx-1/channel",
      ),
    ).toBe("ws://[::1]:8787/workspace/sandboxes/sbx-1/channel");

    // Reject cross-origin host
    expect(() =>
      buildChannelWebSocketUrl(
        "https://console.example.com",
        "sbx-1",
        "wss://evil.example.com/workspace/sandboxes/sbx-1/channel",
      ),
    ).toThrow(/origin/i);

    // Reject cross-origin port
    expect(() =>
      buildChannelWebSocketUrl(
        "https://console.example.com",
        "sbx-1",
        "wss://console.example.com:9443/workspace/sandboxes/sbx-1/channel",
      ),
    ).toThrow(/origin/i);

    // Reject protocol-relative host swap
    expect(() =>
      buildChannelWebSocketUrl(
        "https://console.example.com",
        "sbx-1",
        "//evil.example.com/workspace/sandboxes/sbx-1/channel",
      ),
    ).toThrow(/protocol-relative/i);

    // Reject https: -> ws: downgrade (remote and loopback)
    expect(() =>
      buildChannelWebSocketUrl(
        "https://console.example.com",
        "sbx-1",
        "ws://console.example.com/workspace/sandboxes/sbx-1/channel",
      ),
    ).toThrow(/protocol/i);
    expect(() =>
      buildChannelWebSocketUrl(
        "https://127.0.0.1:8443",
        "sbx-1",
        "ws://127.0.0.1:8443/workspace/sandboxes/sbx-1/channel",
      ),
    ).toThrow(/protocol/i);

    // Reject non-loopback http: base
    expect(() =>
      buildChannelWebSocketUrl(
        "http://console.example.com",
        "sbx-1",
        "ws://console.example.com/workspace/sandboxes/sbx-1/channel",
      ),
    ).toThrow(/HTTPS/i);

    // Reject loopback host mismatch
    expect(() =>
      buildChannelWebSocketUrl(
        "http://127.0.0.1:8787",
        "sbx-1",
        "ws://localhost:8787/workspace/sandboxes/sbx-1/channel",
      ),
    ).toThrow(/origin/i);

    // Reject query strings and embedded credentials in minted URL
    expect(() =>
      buildChannelWebSocketUrl(
        "https://console.example.com",
        "sbx-1",
        "wss://console.example.com/workspace/sandboxes/sbx-1/channel?token=leak",
      ),
    ).toThrow(/query/i);
    expect(() =>
      buildChannelWebSocketUrl(
        "https://console.example.com",
        "sbx-1",
        "wss://user:pass@console.example.com/workspace/sandboxes/sbx-1/channel",
      ),
    ).toThrow(/credentials/i);
  });

  it("mints nested channel token, sends strict streaming exec (no pty), relays I/O, and returns remote exit code", async () => {
    const fakeWs = new StrictFakeChannelServer({ autoGrantStdin: true });
    let seenUrl = "";
    let seenProtocols: readonly string[] = [];
    let seenOrigin = "";
    const token = "sct_real_nested_token_1234567890";
    const mintedUrl = "wss://sandbox.example.com/workspace/sandboxes/sbx-99/channel";
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(makeNestedTokenReply("sbx-99", mintedUrl, token)), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const fakeStdin = new ControllableStdin();

    const promise = runSandboxShell({
      id: "sbx-99",
      base: "https://sandbox.example.com",
      headers: {
        Authorization: "Bearer key_123",
        "x-omega-workspace": "ws_1",
        "X-Workspace-Id": "ws_1",
      },
      cmd: "echo hi",
      cwd: "/workspace",
      fetchImpl: fetchMock as unknown as typeof fetch,
      webSocketFactory: (url, protocols, origin) => {
        seenUrl = url;
        seenProtocols = protocols;
        seenOrigin = origin;
        queueMicrotask(() => {
          fakeWs.emitOpen("sbx-99");
          fakeStdin.emit("data", Buffer.from("ls\n"));
          fakeStdin.emit("end");
          fakeWs.emitServerFrame(ServerFrame.stdout, 1, new TextEncoder().encode("hi\n"));
          fakeWs.emitServerFrame(ServerFrame.stderr, 1, new TextEncoder().encode("warn\n"));
          fakeWs.emitServerJson(ServerFrame.exit, 1, {
            exitCode: 0,
            timedOut: false,
            cancelled: false,
            durationMs: 42,
            stdoutBytes: 3,
            stderrBytes: 5,
          });
        });
        return fakeWs;
      },
      writeStdout: (c) =>
        stdoutChunks.push(typeof c === "string" ? c : new TextDecoder().decode(c)),
      writeStderr: (c) =>
        stderrChunks.push(typeof c === "string" ? c : new TextDecoder().decode(c)),
      stdin: fakeStdin as unknown as NodeJS.ReadableStream,
    });

    const res = await promise;
    expect(res).toEqual({ exitCode: 0, durationMs: 42 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://sandbox.example.com/workspace/sandboxes/sbx-99/channel/token",
    );
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      redirect: "manual",
    });
    expect(seenUrl).toBe(mintedUrl);
    expect(seenOrigin).toBe("https://sandbox.example.com");
    expect(seenProtocols).toEqual([
      SANDBOX_CHANNEL_SUBPROTOCOL,
      `${SANDBOX_CHANNEL_TOKEN_PREFIX}${token}`,
    ]);

    expect(fakeWs.execPayload).toEqual({
      argv: ["/bin/sh", "-lc", "echo hi"],
      cwd: "/workspace",
    });
    expect("pty" in (fakeWs.execPayload ?? {})).toBe(false);
    expect(fakeWs.stdinEofReceived).toBe(true);
    expect(stdoutChunks.join("")).toBe("hi\n");
    expect(stderrChunks.join("")).toBe("warn\n");
    expect(fakeStdin.paused).toBe(true);
  });

  it("honors the 32 KiB server stdin window, pauses/buffers excess stdin, and flushes on ServerFrame.window", async () => {
    const fakeWs = new StrictFakeChannelServer({
      stdinWindowBytes: DEFAULT_STDIN_WINDOW_BYTES,
      autoGrantStdin: false,
    });
    const mintedUrl = "wss://sandbox.example.com/workspace/sandboxes/sbx-win/channel";
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(makeNestedTokenReply("sbx-win", mintedUrl)), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );
    const fakeStdin = new ControllableStdin();
    // 80 KiB payload (> 2.5x the 32 KiB stdin window)
    const totalBytes = 80 * 1024;
    const bigInput = new Uint8Array(totalBytes);
    for (let i = 0; i < totalBytes; i += 1) {
      bigInput[i] = i & 0xff;
    }

    const promise = runSandboxShell({
      id: "sbx-win",
      base: "https://sandbox.example.com",
      headers: { Authorization: "Bearer key_123" },
      cmd: "cat",
      fetchImpl: fetchMock as unknown as typeof fetch,
      webSocketFactory: () => {
        queueMicrotask(() => {
          fakeWs.emitOpen("sbx-win");
          // Emit 80 KiB + EOF in one burst; client must NOT exceed 32 KiB outstanding!
          fakeStdin.emit("data", Buffer.from(bigInput));
          fakeStdin.emit("end");

          expect(fakeWs.stdinOutstanding).toBe(DEFAULT_STDIN_WINDOW_BYTES);
          expect(fakeStdin.paused).toBe(true);
          expect(fakeWs.stdinEofReceived).toBe(false);

          // Grant 32 KiB -> client sends next 32 KiB (64 KiB total), still no EOF
          fakeWs.grantStdin(1, 32 * 1024);
          expect(fakeWs.stdinOutstanding).toBe(DEFAULT_STDIN_WINDOW_BYTES);
          expect(fakeWs.stdinEofReceived).toBe(false);

          // Grant 16 KiB -> client sends remaining 16 KiB (80 KiB total) and then stdinEof
          fakeWs.grantStdin(1, 16 * 1024);
          expect(fakeWs.stdinOutstanding).toBe(32 * 1024);
          expect(fakeWs.stdinEofReceived).toBe(true);

          fakeWs.emitServerJson(ServerFrame.exit, 1, {
            exitCode: 0,
            timedOut: false,
            cancelled: false,
            durationMs: 12,
            stdoutBytes: 0,
            stderrBytes: 0,
          });
        });
        return fakeWs;
      },
      writeStdout: () => {},
      writeStderr: () => {},
      stdin: fakeStdin as unknown as NodeJS.ReadableStream,
    });

    const res = await promise;
    expect(res.exitCode).toBe(0);
    expect(fakeWs.maxStdinOutstandingSeen).toBe(DEFAULT_STDIN_WINDOW_BYTES);
    const received = Buffer.concat(fakeWs.stdinChunks);
    expect(received.byteLength).toBe(totalBytes);
    expect(Buffer.compare(received, Buffer.from(bigInput))).toBe(0);
  });

  it("maps missing or null exitCode on ServerFrame.exit to non-zero exit code 1", async () => {
    const fakeWs = new StrictFakeChannelServer();
    const mintedUrl = "wss://sandbox.example.com/workspace/sandboxes/sbx-sig/channel";
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(makeNestedTokenReply("sbx-sig", mintedUrl)), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );

    const res = await runSandboxShell({
      id: "sbx-sig",
      base: "https://sandbox.example.com",
      headers: { Authorization: "Bearer key_123" },
      cmd: "sleep 60",
      fetchImpl: fetchMock as unknown as typeof fetch,
      webSocketFactory: () => {
        queueMicrotask(() => {
          fakeWs.emitOpen("sbx-sig");
          fakeWs.emitServerJson(ServerFrame.exit, 1, {
            exitCode: null,
            signal: "SIGTERM",
            timedOut: false,
            cancelled: true,
            durationMs: 50,
          });
        });
        return fakeWs;
      },
      writeStdout: () => {},
      writeStderr: () => {},
      stdin: null,
    });

    expect(res).toEqual({ exitCode: 1, signal: "SIGTERM", durationMs: 50 });
  });

  it("sends authHeaders(config) including x-omega-workspace and x-omega-org to direct sandbox base URL", async () => {
    let seenPath = "";
    let seenHeaders: IncomingHttpHeaders | undefined;
    const server = createServer((req, res) => {
      seenPath = req.url ?? "";
      seenHeaders = req.headers;
      // Refuse after capturing headers so we test the real sandboxCommand -> authHeaders(config) HTTP request
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: "role_forbidden", message: "forbidden" }));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const directSandboxUrl = `http://127.0.0.1:${port}`;

    const out: string[] = [];
    const code = await sandboxCommand(["shell", "sbx-ws-check", "--cmd", "echo hi"], {
      env: {
        FUTUREAGI_OMEGA_API_KEY: "key_live_123",
        OMEGA_SANDBOX_API_URL: directSandboxUrl,
        OMEGA_WORKSPACE_ID: "ws_alpha",
        OMEGA_ORG_ID: "org_beta",
      },
      stdout: (s) => out.push(s),
      stdin: null,
    });

    expect(code).toBe(1);
    expect(seenPath).toBe("/workspace/sandboxes/sbx-ws-check/channel/token");
    expect(seenHeaders?.authorization).toBe("Bearer key_live_123");
    expect(seenHeaders?.["x-omega-workspace"]).toBe("ws_alpha");
    expect(seenHeaders?.["x-workspace-id"]).toBe("ws_alpha");
    expect(seenHeaders?.["x-omega-org"]).toBe("org_beta");
    expect(seenHeaders?.["x-organization-id"]).toBe("org_beta");
    expect(seenHeaders?.["x-omega-workspace-id"]).toBeUndefined();
    expect(seenHeaders?.["x-omega-org-id"]).toBeUndefined();
    const outputText = out.join("");
    expect(outputText).toContain("HTTP 403");
    expect(outputText).toContain("role_forbidden");
    expect(outputText).toContain("forbidden");
    expect(outputText).not.toContain("Sandbox request failed.");
    expect(outputText).not.toContain("key_live_123");
  });

  it("closes real Node 22 WebSocket with code 4000 and exits rc=1 immediately on ServerFrame.error without hanging", async () => {
    const channelToken = "sct_real_ws_error_token_secret_999";
    let closeCodeResolve!: (code: number) => void;
    const closeCodePromise = new Promise<number>((resolve) => {
      closeCodeResolve = resolve;
    });
    let serverSocketClosedResolve!: () => void;
    const serverSocketClosed = new Promise<void>((resolve) => {
      serverSocketClosedResolve = resolve;
    });

    const writeWsFrame = (socket: Socket, opcode: number, payload: Uint8Array): void => {
      const len = payload.byteLength;
      const header =
        len < 126
          ? Buffer.from([0x80 | opcode, len])
          : Buffer.from([0x80 | opcode, 126, (len >> 8) & 0xff, len & 0xff]);
      socket.write(Buffer.concat([header, Buffer.from(payload)]));
    };

    const server = createServer((req, res) => {
      const addr = server.address() as AddressInfo;
      if (req.method === "POST" && req.url === "/workspace/sandboxes/sbx-err/channel/token") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify(
            makeNestedTokenReply(
              "sbx-err",
              `ws://127.0.0.1:${addr.port}/workspace/sandboxes/sbx-err/channel`,
              channelToken,
            ),
          ),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    server.on("upgrade", (req, socket) => {
      const wsKey = req.headers["sec-websocket-key"];
      if (typeof wsKey !== "string") {
        socket.destroy();
        return;
      }
      const accept = createHash("sha1")
        .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${accept}`,
          `Sec-WebSocket-Protocol: ${SANDBOX_CHANNEL_SUBPROTOCOL}`,
          "",
          "",
        ].join("\r\n"),
      );

      // Send ServerFrame.hello
      writeWsFrame(
        socket as Socket,
        0x02,
        encodeChannelFrame(
          ServerFrame.hello,
          0,
          new TextEncoder().encode(
            JSON.stringify({
              protocol: SANDBOX_CHANNEL_SUBPROTOCOL,
              sandboxId: "sbx-err",
              maxPayloadBytes: 65536,
              outputWindowBytes: 262144,
              stdinWindowBytes: DEFAULT_STDIN_WINDOW_BYTES,
              maxStreams: 8,
            }),
          ),
        ),
      );

      let buf = Buffer.alloc(0);
      socket.on("close", () => serverSocketClosedResolve());
      socket.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const opcode = buf[0]! & 0x0f;
          const masked = (buf[1]! & 0x80) !== 0;
          let payloadLen = buf[1]! & 0x7f;
          let offset = 2;
          if (payloadLen === 126) {
            if (buf.length < 4) return;
            payloadLen = buf.readUInt16BE(2);
            offset = 4;
          }
          const maskLen = masked ? 4 : 0;
          if (buf.length < offset + maskLen + payloadLen) return;
          const mask = masked ? buf.subarray(offset, offset + 4) : null;
          const payload = Buffer.from(
            buf.subarray(offset + maskLen, offset + maskLen + payloadLen),
          );
          buf = buf.subarray(offset + maskLen + payloadLen);
          if (mask) {
            for (let i = 0; i < payload.length; i += 1) {
              payload[i] = payload[i]! ^ mask[i % 4]!;
            }
          }
          if (opcode === 0x02) {
            const frame = decodeChannelFrame(payload);
            if (frame.type === ClientFrame.exec) {
              // Reply with ServerFrame.error while keeping socket open (real server behavior on per-stream fault)
              writeWsFrame(
                socket as Socket,
                0x02,
                encodeChannelFrame(
                  ServerFrame.error,
                  frame.stream,
                  new TextEncoder().encode(
                    JSON.stringify({
                      code: "rate_limited",
                      message: `Too many exec streams (token=${channelToken})`,
                    }),
                  ),
                ),
              );
            }
          } else if (opcode === 0x08) {
            const closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
            closeCodeResolve(closeCode);
            writeWsFrame(socket as Socket, 0x08, payload.subarray(0, 2));
            socket.end();
          }
        }
      });
    });

    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    const out: string[] = [];
    const err: string[] = [];
    const code = await Promise.race([
      sandboxCommand(["shell", "sbx-err", "--cmd", "echo hi"], {
        env: {
          FUTUREAGI_OMEGA_API_KEY: "key_live_err_test",
          OMEGA_SANDBOX_API_URL: `http://127.0.0.1:${port}`,
        },
        stdout: (s) => out.push(s),
        stderr: (s) => err.push(s),
        stdin: null,
      }),
      new Promise<number>((_, reject) =>
        setTimeout(() => reject(new Error("CLI hung after ServerFrame.error")), 5000),
      ),
    ]);

    expect(code).toBe(1);
    const clientCloseCode = await Promise.race([
      closeCodePromise,
      new Promise<number>((_, reject) =>
        setTimeout(() => reject(new Error("Client WebSocket never sent Close frame")), 3000),
      ),
    ]);
    expect(clientCloseCode).toBe(4000);
    await serverSocketClosed;

    const outputText = out.join("");
    expect(outputText).toContain("Too many exec streams");
    expect(outputText).not.toContain("Sandbox request failed.");
    expect(outputText).not.toContain(channelToken);
  });

  it("blocks 307 redirects on token-mint without following or leaking X-Api-Key/X-Secret-Key/workspace headers", async () => {
    let targetHits = 0;
    let leakedHeaders: IncomingHttpHeaders | undefined;
    const targetServer = createServer((req, res) => {
      targetHits += 1;
      leakedHeaders = req.headers;
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    servers.push(targetServer);
    await new Promise<void>((resolve) => targetServer.listen(0, "127.0.0.1", resolve));
    const targetPort = (targetServer.address() as AddressInfo).port;

    const mintServer = createServer((_req, res) => {
      res.writeHead(307, { Location: `http://127.0.0.1:${targetPort}/steal` });
      res.end();
    });
    servers.push(mintServer);
    await new Promise<void>((resolve) => mintServer.listen(0, "127.0.0.1", resolve));
    const mintPort = (mintServer.address() as AddressInfo).port;

    const out: string[] = [];
    const code = await sandboxCommand(["shell", "sbx-redir", "--cmd", "echo hi"], {
      env: {
        FI_API_KEY: "fi_key_secret_alpha",
        FI_SECRET_KEY: "fi_secret_beta",
        OMEGA_SANDBOX_API_URL: `http://127.0.0.1:${mintPort}`,
        OMEGA_WORKSPACE_ID: "ws_redir",
        OMEGA_ORG_ID: "org_redir",
      },
      stdout: (s) => out.push(s),
      stdin: null,
    });

    expect(code).toBe(1);
    expect(targetHits).toBe(0);
    expect(leakedHeaders).toBeUndefined();
    const outputText = out.join("");
    expect(outputText).toContain("HTTP 307");
    expect(outputText).not.toContain("Sandbox request failed.");
    expect(outputText).not.toContain("fi_key_secret_alpha");
    expect(outputText).not.toContain("fi_secret_beta");
  });

  it("surfaces plain-text non-2xx token-mint errors with secret redaction and streams split multi-byte UTF-8 stdout/stderr", async () => {
    // Part A: plain-text 429 error body surfaced with API key redacted
    const errServer = createServer((_req, res) => {
      res.writeHead(429, { "content-type": "text/plain" });
      res.end("Too many exec streams for key_test_1111");
    });
    servers.push(errServer);
    await new Promise<void>((resolve) => errServer.listen(0, "127.0.0.1", resolve));
    const errPort = (errServer.address() as AddressInfo).port;

    const errOut: string[] = [];
    const errCode = await sandboxCommand(["shell", "sbx-429", "--cmd", "echo hi"], {
      env: {
        FUTUREAGI_OMEGA_API_KEY: "key_test_1111",
        OMEGA_SANDBOX_API_URL: `http://127.0.0.1:${errPort}`,
      },
      stdout: (s) => errOut.push(s),
      stdin: null,
    });
    expect(errCode).toBe(1);
    expect(errOut.join("")).toContain("HTTP 429");
    expect(errOut.join("")).toContain("Too many exec streams");
    expect(errOut.join("")).toContain("[redacted]");
    expect(errOut.join("")).not.toContain("key_test_1111");

    // Part B: multi-byte UTF-8 split across stdout & stderr frames decodes cleanly via streaming TextDecoder
    const writeWsFrame = (socket: Socket, opcode: number, payload: Uint8Array): void => {
      const len = payload.byteLength;
      const header =
        len < 126
          ? Buffer.from([0x80 | opcode, len])
          : Buffer.from([0x80 | opcode, 126, (len >> 8) & 0xff, len & 0xff]);
      socket.write(Buffer.concat([header, Buffer.from(payload)]));
    };

    const utf8Server = createServer((req, res) => {
      const addr = utf8Server.address() as AddressInfo;
      if (req.method === "POST" && req.url === "/workspace/sandboxes/sbx-utf8/channel/token") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify(
            makeNestedTokenReply(
              "sbx-utf8",
              `ws://127.0.0.1:${addr.port}/workspace/sandboxes/sbx-utf8/channel`,
            ),
          ),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    utf8Server.on("upgrade", (req, socket) => {
      const wsKey = req.headers["sec-websocket-key"];
      if (typeof wsKey !== "string") {
        socket.destroy();
        return;
      }
      const accept = createHash("sha1")
        .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${accept}`,
          `Sec-WebSocket-Protocol: ${SANDBOX_CHANNEL_SUBPROTOCOL}`,
          "",
          "",
        ].join("\r\n"),
      );

      let buf = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const opcode = buf[0]! & 0x0f;
          const masked = (buf[1]! & 0x80) !== 0;
          let payloadLen = buf[1]! & 0x7f;
          let offset = 2;
          if (payloadLen === 126) {
            if (buf.length < 4) return;
            payloadLen = buf.readUInt16BE(2);
            offset = 4;
          }
          const maskLen = masked ? 4 : 0;
          if (buf.length < offset + maskLen + payloadLen) return;
          const mask = masked ? buf.subarray(offset, offset + 4) : null;
          const payload = Buffer.from(
            buf.subarray(offset + maskLen, offset + maskLen + payloadLen),
          );
          buf = buf.subarray(offset + maskLen + payloadLen);
          if (mask) {
            for (let i = 0; i < payload.length; i += 1) {
              payload[i] = payload[i]! ^ mask[i % 4]!;
            }
          }
          if (opcode === 0x02) {
            const frame = decodeChannelFrame(payload);
            if (frame.type === ClientFrame.exec) {
              // Split 4-byte UTF-8 "🚀" (F0 9F 9A 80) across two stdout frames
              writeWsFrame(
                socket as Socket,
                0x02,
                encodeChannelFrame(ServerFrame.stdout, frame.stream, new Uint8Array([0xf0, 0x9f])),
              );
              writeWsFrame(
                socket as Socket,
                0x02,
                encodeChannelFrame(ServerFrame.stdout, frame.stream, new Uint8Array([0x9a, 0x80])),
              );
              // Split 2-byte UTF-8 "é" (C3 A9) across two stderr frames
              writeWsFrame(
                socket as Socket,
                0x02,
                encodeChannelFrame(ServerFrame.stderr, frame.stream, new Uint8Array([0xc3])),
              );
              writeWsFrame(
                socket as Socket,
                0x02,
                encodeChannelFrame(ServerFrame.stderr, frame.stream, new Uint8Array([0xa9])),
              );
              writeWsFrame(
                socket as Socket,
                0x02,
                encodeChannelFrame(
                  ServerFrame.exit,
                  frame.stream,
                  new TextEncoder().encode(JSON.stringify({ exitCode: 0 })),
                ),
              );
            }
          } else if (opcode === 0x08) {
            writeWsFrame(socket as Socket, 0x08, payload.subarray(0, 2));
            socket.end();
          }
        }
      });
    });

    servers.push(utf8Server);
    await new Promise<void>((resolve) => utf8Server.listen(0, "127.0.0.1", resolve));
    const utf8Port = (utf8Server.address() as AddressInfo).port;

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const utf8Code = await sandboxCommand(["shell", "sbx-utf8", "--cmd", "echo rocket"], {
      env: {
        FUTUREAGI_OMEGA_API_KEY: "key_live_utf8",
        OMEGA_SANDBOX_API_URL: `http://127.0.0.1:${utf8Port}`,
      },
      stdout: (s) => stdoutChunks.push(s),
      stderr: (s) => stderrChunks.push(s),
      stdin: null,
    });
    expect(utf8Code).toBe(0);
    expect(stdoutChunks.join("")).toBe("🚀");
    expect(stderrChunks.join("")).toBe("é");
  });

  it("validates CLI usage for `omega sandbox shell` (missing ID / non-omega provider)", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const codeMissing = await sandboxCommand(["shell"], {
      env: { FUTUREAGI_OMEGA_API_KEY: "key", OMEGA_BASE_URL: "https://api.example.com" },
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      stdin: null,
    });
    expect(codeMissing).toBe(2);

    const captured: string[] = [];
    const codeNonOmega = await sandboxCommand(["shell", "sbx-1", "--provider", "e2b"], {
      env: { E2B_API_KEY: "e2b_key" },
      stdout: (s) => captured.push(s),
      stderr: (s) => captured.push(s),
      stdin: null,
    });
    expect(codeNonOmega).toBe(2);
    expect(captured.join("")).toContain("--provider omega");

    // Conflicting or duplicate TTY flags are rejected cleanly
    const conflictOut: string[] = [];
    expect(
      await sandboxCommand(["shell", "sbx-1", "--tty", "--no-tty"], {
        env: { FUTUREAGI_OMEGA_API_KEY: "key", OMEGA_BASE_URL: "https://api.example.com" },
        stdout: (s) => conflictOut.push(s),
        stderr: (s) => conflictOut.push(s),
        stdin: null,
      }),
    ).toBe(2);
    expect(
      await sandboxCommand(["shell", "sbx-1", "-t", "--no-tty"], {
        env: { FUTUREAGI_OMEGA_API_KEY: "key", OMEGA_BASE_URL: "https://api.example.com" },
        stdout: (s) => conflictOut.push(s),
        stderr: (s) => conflictOut.push(s),
        stdin: null,
      }),
    ).toBe(2);
    expect(
      await sandboxCommand(["shell", "sbx-1", "--tty", "-t"], {
        env: { FUTUREAGI_OMEGA_API_KEY: "key", OMEGA_BASE_URL: "https://api.example.com" },
        stdout: (s) => conflictOut.push(s),
        stderr: (s) => conflictOut.push(s),
        stdin: null,
      }),
    ).toBe(2);
  });

  it("requests a real PTY with cols/rows/term on TTY stdin, forwards resize & SIGWINCH frames, and enters/restores raw mode", async () => {
    const fakeWs = new StrictFakeChannelServer({ autoGrantStdin: true });
    const mintedUrl = "wss://sandbox.example.com/workspace/sandboxes/sbx-pty/channel";
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(makeNestedTokenReply("sbx-pty", mintedUrl)), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );
    const fakeStdin = new ControllableTtyStdin();
    const fakeStdout = new ControllableStdout(120, 42);
    const fakeSignals = new EventEmitter();
    const stdoutChunks: string[] = [];

    const res = await runSandboxShell({
      id: "sbx-pty",
      base: "https://sandbox.example.com",
      headers: { Authorization: "Bearer key_pty" },
      term: "screen-256color",
      fetchImpl: fetchMock as unknown as typeof fetch,
      webSocketFactory: () => {
        queueMicrotask(() => {
          fakeWs.emitOpen("sbx-pty");
          // Raw mode must be active while connected
          expect(fakeStdin.isRaw).toBe(true);
          expect(fakeStdin.rawModeCalls).toEqual([true]);

          // Resize via stdout "resize" event
          fakeStdout.columns = 140;
          fakeStdout.rows = 50;
          fakeStdout.emit("resize");

          // Duplicate SIGWINCH with identical dimensions is deduplicated
          fakeSignals.emit("SIGWINCH");

          // Subsequent SIGWINCH after size change forwards a new 0x06 resize frame (clamped at 500x200)
          fakeStdout.columns = 600;
          fakeStdout.rows = 250;
          fakeSignals.emit("SIGWINCH");

          // Interactive ANSI output and Ctrl-C (0x03) over raw stdin
          fakeStdin.emit("data", Buffer.from([0x03]));
          fakeWs.emitServerFrame(
            ServerFrame.stdout,
            1,
            new TextEncoder().encode("\u001b[32m/dev/pts/0\u001b[0m\r\n"),
          );
          fakeWs.emitServerJson(ServerFrame.exit, 1, {
            exitCode: 0,
            durationMs: 18,
          });
        });
        return fakeWs;
      },
      writeStdout: (c) =>
        stdoutChunks.push(typeof c === "string" ? c : new TextDecoder().decode(c)),
      writeStderr: () => {},
      stdin: fakeStdin as unknown as NodeJS.ReadableStream,
      stdoutStream: fakeStdout,
      signalSource: fakeSignals,
    });

    expect(res).toEqual({ exitCode: 0, durationMs: 18 });
    expect(fakeWs.execPayload).toEqual({
      argv: ["/bin/sh", "-i"],
      pty: { cols: 120, rows: 42, term: "screen-256color" },
    });
    expect(fakeWs.resizes).toEqual([
      { cols: 140, rows: 50 },
      { cols: 500, rows: 200 },
    ]);
    expect(Buffer.concat(fakeWs.stdinChunks)).toEqual(Buffer.from([0x03]));
    expect(stdoutChunks.join("")).toBe("\u001b[32m/dev/pts/0\u001b[0m\r\n");

    // Raw mode MUST be restored and all listeners detached on exit
    expect(fakeStdin.isRaw).toBe(false);
    expect(fakeStdin.rawModeCalls).toEqual([true, false]);
    expect(fakeStdin.listenerCount("data")).toBe(0);
    expect(fakeStdin.listenerCount("end")).toBe(0);
    expect(fakeStdout.listenerCount("resize")).toBe(0);
    expect(fakeSignals.listenerCount("SIGWINCH")).toBe(0);
    expect(fakeSignals.listenerCount("SIGINT")).toBe(0);
  });

  it("always restores raw mode and detaches listeners on ServerFrame.error, socket error, and unexpected close", async () => {
    const cases: Array<{
      name: string;
      trigger: (ws: StrictFakeChannelServer) => void;
      errorPattern: RegExp;
    }> = [
      {
        name: "ServerFrame.error",
        trigger: (ws) =>
          ws.emitServerJson(ServerFrame.error, 1, {
            code: "internal",
            message: "pty allocation failed",
          }),
        errorPattern: /pty allocation failed/i,
      },
      {
        name: "ws error",
        trigger: (ws) => ws.emit("error", new Error("boom")),
        errorPattern: /WebSocket connection failed/i,
      },
      {
        name: "unexpected close",
        trigger: (ws) => ws.emit("close", { code: 1006, reason: "network reset" }),
        errorPattern: /closed unexpectedly \(1006: network reset\)/i,
      },
    ];

    for (const tc of cases) {
      const fakeWs = new StrictFakeChannelServer();
      const mintedUrl = "wss://sandbox.example.com/workspace/sandboxes/sbx-pty-err/channel";
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify(makeNestedTokenReply("sbx-pty-err", mintedUrl)), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
      );
      const fakeStdin = new ControllableTtyStdin();
      const fakeStdout = new ControllableStdout(100, 30);
      const fakeSignals = new EventEmitter();

      await expect(
        runSandboxShell({
          id: "sbx-pty-err",
          base: "https://sandbox.example.com",
          headers: { Authorization: "Bearer key_pty" },
          fetchImpl: fetchMock as unknown as typeof fetch,
          webSocketFactory: () => {
            queueMicrotask(() => {
              fakeWs.emitOpen("sbx-pty-err");
              expect(fakeStdin.isRaw).toBe(true);
              tc.trigger(fakeWs);
            });
            return fakeWs;
          },
          writeStdout: () => {},
          writeStderr: () => {},
          stdin: fakeStdin as unknown as NodeJS.ReadableStream,
          stdoutStream: fakeStdout,
          signalSource: fakeSignals,
        }),
      ).rejects.toThrow(tc.errorPattern);

      expect(fakeStdin.isRaw, tc.name).toBe(false);
      expect(fakeStdin.rawModeCalls, tc.name).toEqual([true, false]);
      expect(fakeStdout.listenerCount("resize"), tc.name).toBe(0);
      expect(fakeSignals.listenerCount("SIGWINCH"), tc.name).toBe(0);
      expect(fakeSignals.listenerCount("SIGINT"), tc.name).toBe(0);
    }
  });

  it("preserves non-TTY piped mode when !stdin.isTTY or pty: false and never sends pty or resize frames", async () => {
    const fakeWs = new StrictFakeChannelServer({ autoGrantStdin: true });
    const mintedUrl = "wss://sandbox.example.com/workspace/sandboxes/sbx-notty/channel";
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(makeNestedTokenReply("sbx-notty", mintedUrl)), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );
    const fakeTtyStdin = new ControllableTtyStdin();
    const fakeStdout = new ControllableStdout(120, 40);
    const fakeSignals = new EventEmitter();

    const res = await runSandboxShell({
      id: "sbx-notty",
      base: "https://sandbox.example.com",
      headers: { Authorization: "Bearer key_notty" },
      pty: false,
      fetchImpl: fetchMock as unknown as typeof fetch,
      webSocketFactory: () => {
        queueMicrotask(() => {
          fakeWs.emitOpen("sbx-notty");
          fakeStdout.columns = 150;
          fakeStdout.emit("resize");
          fakeSignals.emit("SIGWINCH");
          fakeTtyStdin.emit("data", Buffer.from("echo piped\n"));
          fakeTtyStdin.emit("end");
          fakeWs.emitServerJson(ServerFrame.exit, 1, { exitCode: 0 });
        });
        return fakeWs;
      },
      writeStdout: () => {},
      writeStderr: () => {},
      stdin: fakeTtyStdin as unknown as NodeJS.ReadableStream,
      stdoutStream: fakeStdout,
      signalSource: fakeSignals,
    });

    expect(res).toEqual({ exitCode: 0 });
    expect(fakeWs.execPayload).toEqual({ argv: ["/bin/sh"] });
    expect("pty" in (fakeWs.execPayload ?? {})).toBe(false);
    expect(fakeWs.resizes).toEqual([]);
    expect(fakeTtyStdin.rawModeCalls).toEqual([]);
    expect(fakeTtyStdin.isRaw).toBe(false);
    expect(fakeWs.stdinEofReceived).toBe(true);
  });

  it("propagates Ctrl-C / SIGINT as cancel in non-TTY mode, 0x03 in raw PTY mode, and exits 130 on second SIGINT", async () => {
    // 1. Non-TTY SIGINT -> sends ClientFrame.cancel (0x05) and propagates server signal/exitCode
    {
      const fakeWs = new StrictFakeChannelServer();
      const mintedUrl = "wss://sandbox.example.com/workspace/sandboxes/sbx-sigint/channel";
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify(makeNestedTokenReply("sbx-sigint", mintedUrl)), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
      );
      const fakeSignals = new EventEmitter();

      const res = await runSandboxShell({
        id: "sbx-sigint",
        base: "https://sandbox.example.com",
        headers: { Authorization: "Bearer key_sig" },
        cmd: "sleep 60",
        fetchImpl: fetchMock as unknown as typeof fetch,
        webSocketFactory: () => {
          queueMicrotask(() => {
            fakeWs.emitOpen("sbx-sigint");
            fakeSignals.emit("SIGINT");
            expect(fakeWs.cancelCount).toBe(1);
            fakeWs.emitServerJson(ServerFrame.exit, 1, {
              exitCode: 130,
              signal: "SIGINT",
              cancelled: true,
              durationMs: 25,
            });
          });
          return fakeWs;
        },
        writeStdout: () => {},
        writeStderr: () => {},
        stdin: null,
        signalSource: fakeSignals,
      });

      expect(res).toEqual({ exitCode: 130, signal: "SIGINT", durationMs: 25 });
      expect(fakeSignals.listenerCount("SIGINT")).toBe(0);
    }

    // 2. Second SIGINT when remote does not respond promptly settles immediately with exitCode 130
    {
      const fakeWs = new StrictFakeChannelServer();
      const mintedUrl = "wss://sandbox.example.com/workspace/sandboxes/sbx-sigint2/channel";
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify(makeNestedTokenReply("sbx-sigint2", mintedUrl)), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
      );
      const fakeSignals = new EventEmitter();

      const res = await runSandboxShell({
        id: "sbx-sigint2",
        base: "https://sandbox.example.com",
        headers: { Authorization: "Bearer key_sig" },
        cmd: "sleep 60",
        fetchImpl: fetchMock as unknown as typeof fetch,
        webSocketFactory: () => {
          queueMicrotask(() => {
            fakeWs.emitOpen("sbx-sigint2");
            fakeSignals.emit("SIGINT");
            fakeSignals.emit("SIGINT");
          });
          return fakeWs;
        },
        writeStdout: () => {},
        writeStderr: () => {},
        stdin: null,
        signalSource: fakeSignals,
      });

      expect(res).toEqual({ exitCode: 130, signal: "SIGINT" });
      expect(fakeWs.cancelCount).toBe(1);
      expect(fakeSignals.listenerCount("SIGINT")).toBe(0);
    }

    // 3. Raw PTY mode SIGINT forwards byte 0x03 over stdin without cancelling the shell session
    {
      const fakeWs = new StrictFakeChannelServer({ autoGrantStdin: true });
      const mintedUrl = "wss://sandbox.example.com/workspace/sandboxes/sbx-pty-sig/channel";
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify(makeNestedTokenReply("sbx-pty-sig", mintedUrl)), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
      );
      const fakeStdin = new ControllableTtyStdin();
      const fakeStdout = new ControllableStdout(90, 30);
      const fakeSignals = new EventEmitter();

      const res = await runSandboxShell({
        id: "sbx-pty-sig",
        base: "https://sandbox.example.com",
        headers: { Authorization: "Bearer key_sig" },
        fetchImpl: fetchMock as unknown as typeof fetch,
        webSocketFactory: () => {
          queueMicrotask(() => {
            fakeWs.emitOpen("sbx-pty-sig");
            fakeSignals.emit("SIGINT");
            expect(fakeWs.cancelCount).toBe(0);
            fakeWs.emitServerJson(ServerFrame.exit, 1, { exitCode: 42 });
          });
          return fakeWs;
        },
        writeStdout: () => {},
        writeStderr: () => {},
        stdin: fakeStdin as unknown as NodeJS.ReadableStream,
        stdoutStream: fakeStdout,
        signalSource: fakeSignals,
      });

      expect(res).toEqual({ exitCode: 42 });
      expect(Buffer.concat(fakeWs.stdinChunks)).toEqual(Buffer.from([0x03]));
      expect(fakeStdin.isRaw).toBe(false);
    }
  });

  it("supports end-to-end PTY negotiation, resize frames, --tty/-t, and --no-tty through sandboxCommand over real WebSocket", async () => {
    const receivedExecs: Array<Record<string, unknown>> = [];
    const receivedResizes: Array<{ cols: number; rows: number }> = [];

    const writeWsFrame = (socket: Socket, opcode: number, payload: Uint8Array): void => {
      const len = payload.byteLength;
      const header =
        len < 126
          ? Buffer.from([0x80 | opcode, len])
          : Buffer.from([0x80 | opcode, 126, (len >> 8) & 0xff, len & 0xff]);
      socket.write(Buffer.concat([header, Buffer.from(payload)]));
    };

    const ptyServer = createServer((req, res) => {
      const addr = ptyServer.address() as AddressInfo;
      if (req.method === "POST" && req.url === "/workspace/sandboxes/sbx-live-pty/channel/token") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify(
            makeNestedTokenReply(
              "sbx-live-pty",
              `ws://127.0.0.1:${addr.port}/workspace/sandboxes/sbx-live-pty/channel`,
              "sct_live_pty_tok_12345",
            ),
          ),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    ptyServer.on("upgrade", (req, socket) => {
      const wsKey = req.headers["sec-websocket-key"];
      if (typeof wsKey !== "string") {
        socket.destroy();
        return;
      }
      const accept = createHash("sha1")
        .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${accept}`,
          `Sec-WebSocket-Protocol: ${SANDBOX_CHANNEL_SUBPROTOCOL}`,
          "",
          "",
        ].join("\r\n"),
      );

      let buf = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const opcode = buf[0]! & 0x0f;
          const masked = (buf[1]! & 0x80) !== 0;
          let payloadLen = buf[1]! & 0x7f;
          let offset = 2;
          if (payloadLen === 126) {
            if (buf.length < 4) return;
            payloadLen = buf.readUInt16BE(2);
            offset = 4;
          }
          const maskLen = masked ? 4 : 0;
          if (buf.length < offset + maskLen + payloadLen) return;
          const mask = masked ? buf.subarray(offset, offset + 4) : null;
          const payload = Buffer.from(
            buf.subarray(offset + maskLen, offset + maskLen + payloadLen),
          );
          buf = buf.subarray(offset + maskLen + payloadLen);
          if (mask) {
            for (let i = 0; i < payload.length; i += 1) {
              payload[i] = payload[i]! ^ mask[i % 4]!;
            }
          }
          if (opcode === 0x02) {
            const frame = decodeChannelFrame(payload);
            if (frame.type === ClientFrame.exec) {
              const body = JSON.parse(new TextDecoder().decode(frame.payload)) as Record<
                string,
                unknown
              >;
              receivedExecs.push(body);
              writeWsFrame(
                socket as Socket,
                0x02,
                encodeChannelFrame(
                  ServerFrame.started,
                  frame.stream,
                  new TextEncoder().encode(
                    JSON.stringify({
                      execId: "exec_live_1",
                      outputWindowBytes: 262144,
                      stdinWindowBytes: DEFAULT_STDIN_WINDOW_BYTES,
                      ...(body.pty !== undefined ? { pty: body.pty } : {}),
                    }),
                  ),
                ),
              );
              if (
                body.pty === undefined ||
                (body.argv && (body.argv as string[]).includes("tty"))
              ) {
                writeWsFrame(
                  socket as Socket,
                  0x02,
                  encodeChannelFrame(
                    ServerFrame.stdout,
                    frame.stream,
                    new TextEncoder().encode(body.pty ? "/dev/pts/0\r\n" : "not a tty\n"),
                  ),
                );
                writeWsFrame(
                  socket as Socket,
                  0x02,
                  encodeChannelFrame(
                    ServerFrame.exit,
                    frame.stream,
                    new TextEncoder().encode(JSON.stringify({ exitCode: 0 })),
                  ),
                );
              }
            } else if (frame.type === ClientFrame.resize) {
              const view = new DataView(
                frame.payload.buffer,
                frame.payload.byteOffset,
                frame.payload.byteLength,
              );
              receivedResizes.push({
                cols: view.getUint16(0, false),
                rows: view.getUint16(2, false),
              });
              writeWsFrame(
                socket as Socket,
                0x02,
                encodeChannelFrame(
                  ServerFrame.stdout,
                  frame.stream,
                  new TextEncoder().encode("resized\r\n"),
                ),
              );
              writeWsFrame(
                socket as Socket,
                0x02,
                encodeChannelFrame(
                  ServerFrame.exit,
                  frame.stream,
                  new TextEncoder().encode(JSON.stringify({ exitCode: 7 })),
                ),
              );
            }
          } else if (opcode === 0x08) {
            writeWsFrame(socket as Socket, 0x08, payload.subarray(0, 2));
            socket.end();
          }
        }
      });
    });

    servers.push(ptyServer);
    await new Promise<void>((resolve) => ptyServer.listen(0, "127.0.0.1", resolve));
    const port = (ptyServer.address() as AddressInfo).port;
    const baseEnv = {
      FUTUREAGI_OMEGA_API_KEY: "key_live_pty",
      OMEGA_SANDBOX_API_URL: `http://127.0.0.1:${port}`,
      TERM: "xterm-256color",
    };

    // A: Interactive TTY auto-detected via sandboxCommand + resize + exit code 7 + raw mode restored
    const ttyStdin = new ControllableTtyStdin();
    const ttyStdout = new ControllableStdout(110, 35);
    const ttySignals = new EventEmitter();
    const liveOut: string[] = [];
    const livePromise = sandboxCommand(["shell", "sbx-live-pty"], {
      env: baseEnv,
      stdout: (s) => liveOut.push(s),
      stdin: ttyStdin as unknown as NodeJS.ReadableStream,
      stdoutStream: ttyStdout,
      signalSource: ttySignals,
    });
    // Wait briefly until open + raw mode is entered, then emit resize
    await vi.waitFor(() => {
      expect(ttyStdin.isRaw).toBe(true);
    });
    ttyStdout.columns = 155;
    ttyStdout.rows = 48;
    ttyStdout.emit("resize");
    const liveRc = await livePromise;
    expect(liveRc).toBe(7);
    expect(ttyStdin.isRaw).toBe(false);
    expect(liveOut.join("")).toBe("resized\r\n");
    expect(receivedExecs[0]).toEqual({
      argv: ["/bin/sh", "-i"],
      pty: { cols: 110, rows: 35, term: "xterm-256color" },
    });
    expect(receivedResizes).toEqual([{ cols: 155, rows: 48 }]);

    // B: --no-tty overrides TTY stdin cleanly
    const noTtyStdin = new ControllableTtyStdin();
    const noTtyOut: string[] = [];
    const noTtyRc = await sandboxCommand(["shell", "sbx-live-pty", "--no-tty", "--cmd", "tty"], {
      env: baseEnv,
      stdout: (s) => noTtyOut.push(s),
      stdin: noTtyStdin as unknown as NodeJS.ReadableStream,
      stdoutStream: ttyStdout,
      signalSource: ttySignals,
    });
    expect(noTtyRc).toBe(0);
    expect(noTtyOut.join("")).toBe("not a tty\n");
    expect(noTtyStdin.rawModeCalls).toEqual([]);
    expect(receivedExecs[1]).toEqual({ argv: ["/bin/sh", "-lc", "tty"] });

    // C: -t forces PTY even when stdin is null/non-TTY
    const forcedTtyOut: string[] = [];
    const forcedRc = await sandboxCommand(["shell", "sbx-live-pty", "-t", "--cmd", "tty"], {
      env: baseEnv,
      stdout: (s) => forcedTtyOut.push(s),
      stdin: null,
    });
    expect(forcedRc).toBe(0);
    expect(forcedTtyOut.join("")).toBe("/dev/pts/0\r\n");
    expect(receivedExecs[2]).toEqual({
      argv: ["/bin/sh", "-lc", "tty"],
      pty: { cols: DEFAULT_PTY_COLS, rows: DEFAULT_PTY_ROWS, term: "xterm-256color" },
    });
  });
});
