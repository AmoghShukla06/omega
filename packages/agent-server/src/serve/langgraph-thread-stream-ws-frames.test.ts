// Units of the v3 thread stream's WebSocket transport: the RFC 6455 handshake key, the server's frame reader (client
// frames must be masked; fragments, control frames, size and UTF-8 limits) and writer, and the per-connection outbound queue that
// stops reading the thread's event streams while the client's socket is behind (a slow reader cannot grow the server's memory).
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { encodeClose, encodeFrame, MAX_MESSAGE_FRAGMENTS, websocketAccept, WebSocketFrameReader, WebSocketProtocolError } from "./mounts/langgraph/websocket.js";
import { createThreadStreamOutbound, threadStreamSocketStats } from "./mounts/langgraph/thread-stream-ws.js";

/** A client frame: FIN unless told otherwise, masked with a fixed key unless `mask` is false. */
function clientFrame(opcode: number, payload: Buffer | string, options: { fin?: boolean; mask?: boolean; rsv?: number } = {}): Buffer {
  const data = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  const mask = options.mask ?? true, key = Buffer.from([0x37, 0xfa, 0x21, 0x3d]);
  const head: number[] = [((options.fin ?? true) ? 0x80 : 0) | (options.rsv ?? 0) << 4 | opcode];
  const bit = mask ? 0x80 : 0;
  if (data.length < 126) head.push(bit | data.length);
  else if (data.length < 65536) head.push(bit | 126, data.length >> 8, data.length & 0xff);
  else { head.push(bit | 127); const big = Buffer.alloc(8); big.writeBigUInt64BE(BigInt(data.length)); head.push(...big); }
  return Buffer.concat([Buffer.from(head), ...(mask ? [key, Buffer.from(data.map((byte, i) => byte ^ key[i % 4]!))] : [data])]);
}
const closeCode = (run: () => unknown): number => {
  try { run(); } catch (error) { if (error instanceof WebSocketProtocolError) return error.closeCode; throw error; }
  return 0;
};

describe("the WebSocket handshake and frames of the v3 thread stream", () => {
  it("THREAD-STREAM-WS-ACCEPT: the Sec-WebSocket-Accept of RFC 6455's example key", () => {
    expect(websocketAccept("dGhlIHNhbXBsZSBub25jZQ==")).toBe("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
  });

  it("THREAD-STREAM-WS-READ: masked text (RFC 6455's example bytes), fragments around a ping, any chunking, close with code and reason", () => {
    const reader = new WebSocketFrameReader({ maxMessageBytes: 1024 });
    expect(reader.push(Buffer.from([0x81, 0x85, 0x37, 0xfa, 0x21, 0x3d, 0x7f, 0x9f, 0x4d, 0x51, 0x58]))).toEqual([{ kind: "text", data: "Hello" }]);
    const bytes = Buffer.concat([clientFrame(1, "Hel", { fin: false }), clientFrame(9, "hb"), clientFrame(0, "lo, ", { fin: false }), clientFrame(0, "wörld"), clientFrame(8, Buffer.concat([Buffer.from([0x03, 0xe8]), Buffer.from("bye")]))]);
    const split = new WebSocketFrameReader({ maxMessageBytes: 1024 });
    const got = [...bytes].flatMap(byte => split.push(Buffer.from([byte])));
    expect(got).toEqual([{ kind: "ping", data: Buffer.from("hb") }, { kind: "text", data: "Hello, wörld" }, { kind: "close", code: 1000, reason: "bye" }]);
    expect(new WebSocketFrameReader({ maxMessageBytes: 1024 }).push(clientFrame(8, Buffer.alloc(0)))).toEqual([{ kind: "close", reason: "" }]);
    expect(new WebSocketFrameReader({ maxMessageBytes: 1024 }).push(clientFrame(2, Buffer.from([1, 2])))).toEqual([{ kind: "binary", data: Buffer.from([1, 2]) }]);
  });

  it("THREAD-STREAM-WS-READ-REFUSE: unmasked, RSV bits, unknown opcodes, long or fragmented control frames and stray continuations are 1002; too big is 1009 before it is buffered; bad UTF-8 is 1007", () => {
    const fresh = () => new WebSocketFrameReader({ maxMessageBytes: 1024 });
    expect(closeCode(() => fresh().push(clientFrame(1, "x", { mask: false })))).toBe(1002);
    expect(closeCode(() => fresh().push(clientFrame(1, "x", { rsv: 4 })))).toBe(1002);
    expect(closeCode(() => fresh().push(clientFrame(3, "x")))).toBe(1002);
    expect(closeCode(() => fresh().push(clientFrame(9, Buffer.alloc(126))))).toBe(1002);
    expect(closeCode(() => fresh().push(clientFrame(9, "x", { fin: false })))).toBe(1002);
    expect(closeCode(() => fresh().push(clientFrame(0, "x")))).toBe(1002);
    expect(closeCode(() => { const r = fresh(); r.push(clientFrame(1, "a", { fin: false })); r.push(clientFrame(1, "b")); })).toBe(1002);
    expect(closeCode(() => fresh().push(clientFrame(8, Buffer.from([0x03]))))).toBe(1002);
    expect(closeCode(() => fresh().push(clientFrame(8, Buffer.from([0x03, 0xed]))))).toBe(1002);
    // A header that declares 2^40 bytes is refused from the header alone.
    expect(closeCode(() => fresh().push(Buffer.from([0x81, 0xff, 0, 0, 1, 0, 0, 0, 0, 0])))).toBe(1009);
    expect(closeCode(() => { const r = fresh(); r.push(clientFrame(1, Buffer.alloc(600, 0x61), { fin: false })); r.push(clientFrame(0, Buffer.alloc(600, 0x61))); })).toBe(1009);
    expect(closeCode(() => fresh().push(clientFrame(1, Buffer.from([0xc3, 0x28]))))).toBe(1007);
  });

  it("THREAD-STREAM-WS-READ-BOUNDS: empty continuations cannot grow a message past its fragment cap (1009), and a refused reader buffers and parses nothing after", () => {
    const reader = new WebSocketFrameReader({ maxMessageBytes: 1024 });
    reader.push(clientFrame(1, "a", { fin: false }));
    const empties = Buffer.concat(Array.from({ length: MAX_MESSAGE_FRAGMENTS }, () => clientFrame(0, Buffer.alloc(0), { fin: false })));
    expect(closeCode(() => reader.push(empties))).toBe(1009);
    // After the refusal: a valid frame, or a header declaring 2^62 bytes, is neither parsed nor kept.
    expect(reader.push(clientFrame(1, "ignored"))).toEqual([]);
    expect(reader.push(Buffer.from([0x81, 0xff, 0x3f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]))).toEqual([]);
    expect(reader.push(Buffer.alloc(1024 * 1024))).toEqual([]);
  });

  it("THREAD-STREAM-WS-WRITE: server frames are unmasked, FIN, with the 7, 16 and 64 bit lengths; a close carries its code and a reason cut to 123 bytes", () => {
    expect([...encodeFrame(1, "hi")]).toEqual([0x81, 2, 0x68, 0x69]);
    expect([...encodeFrame(1, Buffer.alloc(126)).subarray(0, 4)]).toEqual([0x81, 126, 0, 126]);
    expect([...encodeFrame(2, Buffer.alloc(65536)).subarray(0, 10)]).toEqual([0x82, 127, 0, 0, 0, 0, 0, 1, 0, 0]);
    const close = encodeClose(4401, "Unauthorized");
    expect(close[0]).toBe(0x88);
    expect(close.readUInt16BE(2)).toBe(4401);
    expect(close.subarray(4).toString()).toBe("Unauthorized");
    expect(encodeClose(1011, "é".repeat(100)).length).toBeLessThanOrEqual(2 + 125);
  });
});

describe("the outbound queue of one WebSocket connection", () => {
  it("THREAD-STREAM-WS-OUTBOUND: past its high-water mark it pauses every source, resumes them on drain, and reports the most it ever queued", () => {
    const held: Array<() => void> = [];
    const socket = new Writable({ highWaterMark: 1024, write(_chunk, _encoding, callback) { held.push(() => callback()); } });
    const outbound = createThreadStreamOutbound(socket, 4096);
    const calls: string[] = [];
    const a = { pause: () => calls.push("a:pause"), resume: () => calls.push("a:resume") };
    const b = { pause: () => calls.push("b:pause"), resume: () => calls.push("b:resume") };
    outbound.add(a);
    outbound.add(b);
    for (let i = 0; i < 3; i += 1) outbound.send(Buffer.alloc(1000));
    expect(calls).toEqual([]);
    expect(outbound.paused).toBe(false);
    for (let i = 0; i < 3; i += 1) outbound.send(Buffer.alloc(1000));
    expect(calls).toEqual(["a:pause", "b:pause"]);
    expect(outbound.paused).toBe(true);
    // A source that joins while the queue is behind starts paused.
    const c = { pause: () => calls.push("c:pause"), resume: () => calls.push("c:resume") };
    outbound.add(c);
    expect(calls.at(-1)).toBe("c:pause");
    outbound.delete(b);
    for (const release of held.splice(0)) release();
    socket.emit("drain");
    expect(calls.filter(call => call.endsWith(":resume")).sort()).toEqual(["a:resume", "c:resume"]);
    expect(outbound.paused).toBe(false);
    expect(threadStreamSocketStats().maxQueuedBytes).toBeGreaterThanOrEqual(5000);
  });
});
