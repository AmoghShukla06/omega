/**
 * @module sandbox-output-capture
 *
 * The bounded buffer behind `LocalSandbox.run`'s `stdout` and `stderr` (and so `DockerSandbox.run`'s,
 * which runs the Docker CLI through a local sandbox).
 *
 * ## Why this module exists
 *
 * `run()` used to append every chunk a command wrote to one string. A command that prints a lot
 * (`cat` of a large log, a test runner in a loop, `yes`) grew that string without limit: at a 48 MB
 * heap the agent process died of heap exhaustion, and with Node's default heap 700 MB of stdout threw
 * `RangeError: Invalid string length` inside the stream handler, an uncaught exception that ended the
 * whole agent process while `run()` never settled.
 *
 * ## What it keeps
 *
 * Each stream keeps at most `maxOutputBytes` bytes of what the command wrote: the first half and the
 * last half, because a command's last lines (a test summary, an error) matter as much as its first.
 * Everything in between is dropped as it arrives, so memory stays bounded whatever the command
 * prints, and the result says so: the kept text has a marker line where bytes were dropped, and the
 * result carries `truncated: true` with the stream's total byte count. Output that fits is returned
 * byte for byte as before. The `onStdoutChunk`/`onStderrChunk` observers still see every chunk as it
 * arrives.
 */
import { execFileSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { SandboxOutputEncoding } from "./types.js";

/** Detects the legacy Windows console code page through the Windows command interpreter. */
export function detectWindowsSandboxOutputEncoding(): LegacySandboxOutputEncoding | undefined {
  if (process.platform !== "win32") return undefined;
  try {
    const output = execFileSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", "chcp"], { encoding: "ascii", stdio: ["ignore", "pipe", "ignore"], timeout: 1_000, windowsHide: true });
    const codePage = /(?:code page|codepage)[:\s]+(\d+)/i.exec(output)?.[1] ?? /\b(\d{3,5})\b/.exec(output)?.[1];
    return codePage === "437" ? "cp437" : codePage === "850" ? "cp850" : codePage === "1252" ? "windows-1252" : undefined;
  } catch {
    return undefined;
  }
}

/** A single-byte Windows code page a command's output can be decoded with. */
export type LegacySandboxOutputEncoding = Exclude<SandboxOutputEncoding, "utf8">;

/**
 * How one command's output is decoded. `"auto"` is the default when neither the command nor the
 * policy names an encoding: UTF-8, which Git Bash, rg, grep, git, node and Python write to a pipe
 * whatever the console page is. Only a stream whose bytes are not valid UTF-8 falls back to the
 * console's legacy code page on Windows (elsewhere it keeps the U+FFFD replacement it always had).
 */
export type SandboxOutputDecoding = SandboxOutputEncoding | "auto";

let consoleEncoding: { readonly value: LegacySandboxOutputEncoding | undefined } | undefined;

/** The console code page, asked for once per process and only when a stream needs it. */
function consoleFallbackEncoding(): LegacySandboxOutputEncoding | undefined {
  consoleEncoding ??= { value: detectWindowsSandboxOutputEncoding() };
  return consoleEncoding.value;
}

const CP437 = "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ";
const CP850 = "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜø£Ø×ƒáíóúñÑªº¿®¬½¼¡«»░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐└┴┬├─┼ãÃ╚╔╩╦╠═╬¤ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀ÓßÔÒõÕµþÞÚÛÙýÝ¯´­±‗¾¶§÷¸°¨·¹³²■ ";
const WINDOWS_1252 = "€�‚ƒ„…†‡ˆ‰Š‹Œ�Ž��‘’“”•–—˜™š›œ�žŸ ¡¢£¤¥¦§¨©ª«¬­®¯°±²³´µ¶·¸¹º»¼½¾¿ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖ×ØÙÚÛÜÝÞßàáâãäåæçèéêëìíîïðñòóôõö÷øùúûüýþÿ";

const LEGACY_CODE_PAGE: Readonly<Record<LegacySandboxOutputEncoding, string>> = {
  "cp437": CP437,
  "cp850": CP850,
  "windows-1252": WINDOWS_1252
};

function decodeLegacy(bytes: Uint8Array, encoding: LegacySandboxOutputEncoding): string {
  const table = LEGACY_CODE_PAGE[encoding];
  let text = "";
  for (const byte of bytes) text += byte < 0x80 ? String.fromCharCode(byte) : table[byte - 0x80]!;
  return text;
}

/** The bytes at the end of `bytes` that start a UTF-8 character the next chunk has to finish. */
function incompleteUtf8Tail(bytes: Buffer): Buffer {
  for (let back = 1; back <= Math.min(3, bytes.length); back += 1) {
    const byte = bytes[bytes.length - back]!;
    if ((byte & 0xc0) === 0x80) continue;
    if ((byte & 0xc0) !== 0xc0) break;
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : 2;
    return length > back ? bytes.subarray(bytes.length - back) : Buffer.alloc(0);
  }
  return Buffer.alloc(0);
}

class OutputDecoder {
  private utf8: StringDecoder | undefined;
  private strict: TextDecoder | undefined;
  private legacy: LegacySandboxOutputEncoding | undefined;
  /** Auto mode: the undecoded start of a character, replayed if the stream turns out not to be UTF-8. */
  private held: Buffer = Buffer.alloc(0);

  constructor(encoding: SandboxOutputDecoding) {
    if (encoding === "utf8") this.utf8 = new StringDecoder("utf8");
    else if (encoding === "auto") this.strict = new TextDecoder("utf-8", { fatal: true });
    else this.legacy = encoding;
  }

  write(bytes: Buffer): string {
    if (this.legacy !== undefined) return decodeLegacy(bytes, this.legacy);
    if (this.utf8 !== undefined) return this.utf8.write(bytes);
    try {
      const text = this.strict!.decode(bytes, { stream: true });
      this.held = incompleteUtf8Tail(Buffer.concat([this.held, bytes]));
      return text;
    } catch {
      return this.fallBack(Buffer.concat([this.held, bytes]));
    }
  }

  end(): string {
    if (this.legacy !== undefined) return "";
    if (this.utf8 !== undefined) return this.utf8.end();
    // A character cut at the end (the head limit, a killed command) is not a sign of another encoding.
    if (this.held.length > 0) {
      this.held = Buffer.alloc(0);
      this.strict = new TextDecoder("utf-8", { fatal: true });
      return "\uFFFD";
    }
    return this.strict!.decode();
  }

  /** The stream is not UTF-8: decode the rest with the console's code page, or as lossy UTF-8. */
  private fallBack(pending: Buffer): string {
    this.strict = undefined;
    this.held = Buffer.alloc(0);
    this.legacy = consoleFallbackEncoding();
    if (this.legacy !== undefined) return decodeLegacy(pending, this.legacy);
    this.utf8 = new StringDecoder("utf8");
    return this.utf8.write(pending);
  }
}

/** `value` when it is a supported output encoding, else an error naming `label`; `undefined` stays unset. */
export function validatedSandboxOutputEncoding(value: SandboxOutputEncoding | undefined, label: string): SandboxOutputEncoding | undefined {
  if (value === undefined) return undefined;
  if (value !== "utf8" && value !== "cp437" && value !== "cp850" && value !== "windows-1252") {
    throw new Error(`Sandbox ${label} must be one of utf8, cp437, cp850, or windows-1252; received ${String(value)}.`);
  }
  return value;
}

/** The command's encoding, else the policy's, else `auto` (UTF-8, with the console page for bytes that are not). */
export function effectiveSandboxOutputEncoding(commandValue: SandboxOutputEncoding | undefined, policyValue: SandboxOutputEncoding | undefined): SandboxOutputDecoding {
  return validatedSandboxOutputEncoding(commandValue, "the command's outputEncoding")
    ?? validatedSandboxOutputEncoding(policyValue, "the sandbox policy's outputEncoding")
    ?? "auto";
}

/** What `maxOutputBytes` is when neither the policy nor the command sets it: 16 MiB per stream. */
export const DEFAULT_SANDBOX_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/**
 * The largest `maxOutputBytes` a sandbox accepts: 256 MiB per stream. A string much past this risks
 * V8's string length limit (about 512 Mi UTF-16 units) once both streams and their copies exist.
 */
export const SANDBOX_MAX_OUTPUT_BYTES_LIMIT = 256 * 1024 * 1024;

/**
 * The cap that applies to one command: the smaller of the command's own and the policy's
 * `maxOutputBytes`, else {@link DEFAULT_SANDBOX_MAX_OUTPUT_BYTES}. Throws for a value that is not a
 * positive integer or is above {@link SANDBOX_MAX_OUTPUT_BYTES_LIMIT}, naming where it came from.
 */
export function effectiveSandboxMaxOutputBytes(commandValue: number | undefined, policyValue: number | undefined): number {
  const command = validatedMaxOutputBytes(commandValue, "the command's maxOutputBytes");
  const policy = validatedMaxOutputBytes(policyValue, "the sandbox policy's maxOutputBytes");
  if (command !== undefined && policy !== undefined) return Math.min(command, policy);
  return command ?? policy ?? DEFAULT_SANDBOX_MAX_OUTPUT_BYTES;
}

/**
 * Checks one `maxOutputBytes` value. Undefined passes through; anything else must be a whole number
 * from 1 to {@link SANDBOX_MAX_OUTPUT_BYTES_LIMIT}.
 */
export function validatedMaxOutputBytes(value: number | undefined, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > SANDBOX_MAX_OUTPUT_BYTES_LIMIT) {
    throw new Error(
      `Sandbox ${label} must be a whole number of bytes from 1 to ${SANDBOX_MAX_OUTPUT_BYTES_LIMIT}; received ${String(value)}.`
    );
  }
  return value;
}

/** What one stream produced once the command ended. */
export interface SandboxCapturedOutput {
  /** The text kept: everything when it fit, else the head, a marker line and the tail. */
  readonly text: string;
  /** Every byte the command wrote to the stream, kept or not. */
  readonly totalBytes: number;
  /** `true` when bytes were dropped. */
  readonly truncated: boolean;
}

/**
 * One stream's bounded capture. {@link push} takes raw chunks and returns them decoded with the
 * selected output encoding (for the live observers); {@link finish} returns what was kept.
 */
export class SandboxOutputCapture {
  private readonly headLimit: number;
  private readonly tailLimit: number;
  private readonly headDecoder: OutputDecoder;
  private readonly liveDecoder: OutputDecoder;
  private head = "";
  private headBytes = 0;
  private headClosed = false;
  private tail: Buffer[] = [];
  private tailBytes = 0;
  private total = 0;

  /** `maxBytes` is the stream's cap, already validated ({@link effectiveSandboxMaxOutputBytes}). */
  constructor(private readonly stream: "stdout" | "stderr", private readonly maxBytes: number, private readonly encoding: SandboxOutputDecoding = "utf8") {
    this.headDecoder = new OutputDecoder(this.encoding);
    this.liveDecoder = new OutputDecoder(this.encoding);
    this.headLimit = Math.ceil(maxBytes / 2);
    this.tailLimit = maxBytes - this.headLimit;
  }

  /** Records one chunk and returns it decoded with the selected output encoding for the observer. */
  push(chunk: Buffer): string {
    this.total += chunk.length;
    let rest = chunk;
    if (!this.headClosed) {
      const room = this.headLimit - this.headBytes;
      const taken = rest.subarray(0, room);
      this.head += this.headDecoder.write(taken);
      this.headBytes += taken.length;
      rest = rest.subarray(taken.length);
      // A character cut by the head limit is finished by the tail, or ends as U+FFFD when the middle is dropped.
      if (this.headBytes >= this.headLimit) this.headClosed = true;
    }
    if (rest.length > 0 && this.tailLimit > 0) {
      this.tail.push(rest);
      this.tailBytes += rest.length;
      this.trimTail();
    }
    return this.liveDecoder.write(chunk);
  }

  /** The observers' final characters, including an incomplete UTF-8 sequence as U+FFFD. */
  endLive(): string {
    return this.liveDecoder.end();
  }

  /** What was kept, with the marker where bytes were dropped. Call once, after the stream closed. */
  finish(): SandboxCapturedOutput {
    const tail = Buffer.concat(this.tail, this.tailBytes);
    const kept = this.headBytes + tail.length;
    if (kept >= this.total) {
      // Nothing dropped: the head and the tail are one contiguous byte run.
      const text = this.headClosed ? this.head + this.headDecoder.write(tail) + this.headDecoder.end() : this.head + this.headDecoder.end();
      return { text, totalBytes: this.total, truncated: false };
    }
    const omitted = this.total - kept;
    const marker =
      `\n[omega sandbox: ${omitted} bytes of ${this.stream} omitted here; kept the first ${this.headBytes} and the last ` +
      `${tail.length} of ${this.total} bytes (maxOutputBytes ${this.maxBytes})]\n`;
    const headText = this.head + this.headDecoder.end();
    return { text: headText + marker + decodeFromCharacterBoundary(tail, this.encoding), totalBytes: this.total, truncated: true };
  }

  /** Drops the oldest tail bytes past the tail limit, so memory stays bounded. */
  private trimTail(): void {
    while (this.tailBytes > this.tailLimit && this.tail.length > 0) {
      const excess = this.tailBytes - this.tailLimit;
      const first = this.tail[0]!;
      if (first.length <= excess) {
        this.tail.shift();
        this.tailBytes -= first.length;
      } else {
        this.tail[0] = first.subarray(excess);
        this.tailBytes -= excess;
      }
    }
  }
}

/** Decodes UTF-8 that may start in the middle of a character: leading continuation bytes are skipped. */
function decodeFromCharacterBoundary(bytes: Buffer, encoding: SandboxOutputDecoding = "utf8"): string {
  if (encoding !== "utf8" && encoding !== "auto") return decodeLegacy(bytes, encoding);
  let start = 0;
  while (start < bytes.length && start < 3 && (bytes[start]! & 0xc0) === 0x80) start += 1;
  if (encoding === "utf8") return bytes.subarray(start).toString("utf8");
  const decoder = new OutputDecoder("auto");
  return decoder.write(bytes.subarray(start)) + decoder.end();
}

/**
 * Applies `maxBytes` to a result that is already complete, as a remote sandbox's provider returns it:
 * each stream is kept exactly as {@link SandboxOutputCapture} would have kept it. A result within the
 * cap comes back unchanged; a provider's own `truncated: true` is kept.
 */
export function capSandboxCommandResult<T extends {
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated?: boolean;
  readonly stdoutTotalBytes?: number;
  readonly stderrTotalBytes?: number;
}>(result: T, maxBytes: number): T {
  const capture = (stream: "stdout" | "stderr", text: string): SandboxCapturedOutput => {
    const bytes = Buffer.from(text, "utf8");
    if (bytes.length <= maxBytes) return { text, totalBytes: bytes.length, truncated: false };
    const buffer = new SandboxOutputCapture(stream, maxBytes);
    buffer.push(bytes);
    return buffer.finish();
  };
  const out = capture("stdout", result.stdout);
  const err = capture("stderr", result.stderr);
  if (!out.truncated && !err.truncated) return result;
  return {
    ...result,
    stdout: out.text,
    stderr: err.text,
    truncated: true,
    stdoutTotalBytes: Math.max(out.totalBytes, result.stdoutTotalBytes ?? 0),
    stderrTotalBytes: Math.max(err.totalBytes, result.stderrTotalBytes ?? 0)
  };
}
