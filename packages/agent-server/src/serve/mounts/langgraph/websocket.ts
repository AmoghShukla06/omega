// The server side of RFC 6455 WebSocket framing, as much as the v3 thread stream's WebSocket transport needs: the
// handshake's accept key, a reader of client frames (masked, as RFC 6455 requires of a client; text, binary, continuation, close,
// ping and pong; no extensions, so every RSV bit is 0) with a bound on one message, and a writer of server frames (unmasked, FIN).
// No dependency: the agent server ships none for this.
import { createHash } from "node:crypto";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** `Sec-WebSocket-Accept` for a client's `Sec-WebSocket-Key`. */
export const websocketAccept = (key: string): string => createHash("sha1").update(key + GUID, "latin1").digest("base64");

/** A `Sec-WebSocket-Key` as RFC 6455 has it: the base64 of 16 bytes. */
export const isWebSocketKey = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9+/]{22}==$/.test(value) && Buffer.from(value, "base64").length === 16;

export const OPCODE = { continuation: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa } as const;

/** A broken frame or message: the connection ends with this close code (1002 protocol error, 1007 bad UTF-8, 1009 too big). */
export class WebSocketProtocolError extends Error {
  constructor(readonly closeCode: 1002 | 1007 | 1009, message: string) { super(message); this.name = "WebSocketProtocolError"; }
}

export type WebSocketMessage =
  | { readonly kind: "text"; readonly data: string }
  | { readonly kind: "binary"; readonly data: Buffer }
  | { readonly kind: "ping"; readonly data: Buffer }
  | { readonly kind: "pong"; readonly data: Buffer }
  | { readonly kind: "close"; readonly code?: number; readonly reason: string };

const decoder = () => new TextDecoder("utf-8", { fatal: true });
/** Close codes a peer may send (RFC 6455 7.4): 1000-1003, 1007-1014, and 3000-4999. 1004-1006 and 1015 are never on the wire. */
const sendableCloseCode = (code: number) => (code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999);

/**
 * An incremental reader of one client's frames. `push` takes the bytes as they arrive (any chunking) and returns the complete
 * messages; a fragmented message is assembled (control frames may come between its fragments). A declared frame length or an
 * assembled message over `maxMessageBytes` is refused before its payload is buffered. It throws {@link WebSocketProtocolError}.
 */
/** The most frames one fragmented message may have: empty continuations must not grow the fragment list for free. */
export const MAX_MESSAGE_FRAGMENTS = 1024;

export class WebSocketFrameReader {
  readonly #max: number;
  /** A refused frame ends the reader: what follows is never buffered or parsed. */
  #failed = false;
  #buffer: Buffer = Buffer.alloc(0);
  #fragments: Buffer[] = [];
  #fragmentBytes = 0;
  #fragmentKind: "text" | "binary" | undefined;

  constructor(options: { readonly maxMessageBytes: number }) { this.#max = options.maxMessageBytes; }

  push(chunk: Buffer): WebSocketMessage[] {
    if (this.#failed) return [];
    try { return this.#read(chunk); }
    catch (error) { this.#failed = true; this.#buffer = Buffer.alloc(0); this.#fragments = []; throw error; }
  }

  #read(chunk: Buffer): WebSocketMessage[] {
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
    const out: WebSocketMessage[] = [];
    for (;;) {
      const buffer = this.#buffer;
      if (buffer.length < 2) break;
      const first = buffer[0]!, second = buffer[1]!;
      const fin = (first & 0x80) !== 0, opcode = first & 0x0f;
      if ((first & 0x70) !== 0) throw new WebSocketProtocolError(1002, "RSV bits are set with no extension");
      if ((second & 0x80) === 0) throw new WebSocketProtocolError(1002, "a client frame must be masked");
      const control = opcode >= 0x8;
      if (![0x0, 0x1, 0x2, 0x8, 0x9, 0xa].includes(opcode)) throw new WebSocketProtocolError(1002, "unknown opcode");
      let length = second & 0x7f, offset = 2;
      if (control && (!fin || length > 125)) throw new WebSocketProtocolError(1002, "a control frame must be one frame of at most 125 bytes");
      if (length === 126) {
        if (buffer.length < 4) break;
        length = buffer.readUInt16BE(2); offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) break;
        const big = buffer.readBigUInt64BE(2);
        if (big > BigInt(this.#max)) throw new WebSocketProtocolError(1009, "the message is too big");
        length = Number(big); offset = 10;
      }
      if (!control && (length > this.#max || this.#fragmentBytes + length > this.#max)) throw new WebSocketProtocolError(1009, "the message is too big");
      if (buffer.length < offset + 4 + length) break;
      const mask = buffer.subarray(offset, offset + 4);
      const payload = Buffer.allocUnsafe(length);
      for (let index = 0; index < length; index += 1) payload[index] = buffer[offset + 4 + index]! ^ mask[index & 3]!;
      this.#buffer = buffer.subarray(offset + 4 + length);
      if (control) { out.push(this.#control(opcode, payload)); continue; }
      if (opcode === OPCODE.continuation) {
        if (this.#fragmentKind === undefined) throw new WebSocketProtocolError(1002, "a continuation frame with no message to continue");
      } else {
        if (this.#fragmentKind !== undefined) throw new WebSocketProtocolError(1002, "a new message started inside a fragmented one");
        this.#fragmentKind = opcode === OPCODE.text ? "text" : "binary";
      }
      if (this.#fragments.length >= MAX_MESSAGE_FRAGMENTS) throw new WebSocketProtocolError(1009, "the message has too many fragments");
      this.#fragments.push(payload);
      this.#fragmentBytes += length;
      if (!fin) continue;
      const data = this.#fragments.length === 1 ? this.#fragments[0]! : Buffer.concat(this.#fragments);
      const kind = this.#fragmentKind;
      this.#fragments = []; this.#fragmentBytes = 0; this.#fragmentKind = undefined;
      if (kind === "binary") { out.push({ kind, data }); continue; }
      let text: string;
      try { text = decoder().decode(data); } catch { throw new WebSocketProtocolError(1007, "a text message is not valid UTF-8"); }
      out.push({ kind: "text", data: text });
    }
    return out;
  }

  #control(opcode: number, payload: Buffer): WebSocketMessage {
    if (opcode === OPCODE.ping) return { kind: "ping", data: payload };
    if (opcode === OPCODE.pong) return { kind: "pong", data: payload };
    if (payload.length === 0) return { kind: "close", reason: "" };
    if (payload.length === 1) throw new WebSocketProtocolError(1002, "a close payload of one byte");
    const code = payload.readUInt16BE(0);
    if (!sendableCloseCode(code)) throw new WebSocketProtocolError(1002, "a close code no peer may send");
    let reason: string;
    try { reason = decoder().decode(payload.subarray(2)); } catch { throw new WebSocketProtocolError(1007, "a close reason is not valid UTF-8"); }
    return { kind: "close", code, reason };
  }
}

/** One server frame: FIN, unmasked. */
export function encodeFrame(opcode: number, payload: Buffer | string): Buffer {
  const data = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  let head: Buffer;
  if (data.length < 126) head = Buffer.from([0x80 | opcode, data.length]);
  else if (data.length < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(data.length, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(data.length), 2); }
  return Buffer.concat([head, data]);
}

/** A close frame with its code and a reason cut (on a character boundary) to the 123 bytes a control frame leaves for it. */
export function encodeClose(code: number, reason: string): Buffer {
  let bytes = Buffer.from(reason, "utf8");
  if (bytes.length > 123) {
    let end = 123;
    while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
    bytes = bytes.subarray(0, end);
  }
  const payload = Buffer.alloc(2 + bytes.length);
  payload.writeUInt16BE(code, 0);
  bytes.copy(payload, 2);
  return encodeFrame(OPCODE.close, payload);
}
