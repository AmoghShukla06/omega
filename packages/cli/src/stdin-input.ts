const BYTES_PER_MEGABYTE = 1024 * 1024;

export const DEFAULT_STDIN_MAX_BYTES = 32 * BYTES_PER_MEGABYTE;
export const STDIN_MAX_BYTES_ENV = "OMEGA_MAX_STDIN_BYTES";

type StdinChunk = Buffer | string;

interface StdinEventSource {
  setEncoding(encoding: BufferEncoding): unknown;
  resume(): unknown;
  on(event: "data", listener: (chunk: StdinChunk) => void): unknown;
  once(event: "end", listener: () => void): unknown;
  once(event: "error", listener: (error: unknown) => void): unknown;
  destroy?: () => unknown;
}

type StdinInput = AsyncIterable<StdinChunk> | StdinEventSource;

export class StdinInputTooLargeError extends Error {
  readonly bytes: number;
  readonly limit: number;

  constructor(bytes: number, limit: number) {
    const inBytes = limit < BYTES_PER_MEGABYTE || megabytes(bytes) === megabytes(limit);
    const size = (value: number): string =>
      inBytes ? `${value.toLocaleString("en-US")} bytes` : `${megabytes(value)} MB`;
    super(
      `input too large (${size(bytes)}, limit ${size(limit)}); ` +
        `pass a file path or set ${STDIN_MAX_BYTES_ENV} to raise it.`,
    );
    this.name = "StdinInputTooLargeError";
    this.bytes = bytes;
    this.limit = limit;
  }
}

export function resolveStdinMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[STDIN_MAX_BYTES_ENV]?.trim();
  if (raw === undefined || raw === "") {
    return DEFAULT_STDIN_MAX_BYTES;
  }
  const limit = Number(raw);
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error(`${STDIN_MAX_BYTES_ENV} must be a positive integer number of bytes.`);
  }
  return limit;
}

export async function readStdinBounded(
  input: StdinInput,
  maxBytes: number = resolveStdinMaxBytes(),
): Promise<string> {
  assertLimit(maxBytes);
  if (isAsyncInput(input)) {
    return readAsyncInput(input, maxBytes);
  }
  return readEventInput(input, maxBytes);
}

export async function* readStdinLinesBounded(
  input: AsyncIterable<StdinChunk> = process.stdin,
  maxBytes: number = resolveStdinMaxBytes(),
): AsyncIterable<string> {
  assertLimit(maxBytes);
  let pending = Buffer.alloc(0);
  for await (const chunk of input) {
    const bytes = toBuffer(chunk);
    let start = 0;
    while (start < bytes.length) {
      const newline = bytes.indexOf(0x0a, start);
      const end = newline === -1 ? bytes.length : newline;
      const part = bytes.subarray(start, end);
      const lineBytes = pending.length + part.length;
      if (lineBytes > maxBytes) {
        throw new StdinInputTooLargeError(lineBytes, maxBytes);
      }
      if (part.length > 0) {
        pending = pending.length === 0 ? Buffer.from(part) : Buffer.concat([pending, part]);
      }
      if (newline === -1) {
        break;
      }
      yield pending.toString("utf8");
      pending = Buffer.alloc(0);
      start = newline + 1;
    }
  }
  if (pending.length > 0) {
    yield pending.toString("utf8");
  }
}

async function readAsyncInput(input: AsyncIterable<StdinChunk>, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of input) {
    const value = toBuffer(chunk);
    bytes += value.length;
    if (bytes > maxBytes) {
      throw new StdinInputTooLargeError(bytes, maxBytes);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function readEventInput(input: StdinEventSource, maxBytes: number): Promise<string> {
  input.setEncoding("utf8");
  input.resume();
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    input.on("data", (chunk) => {
      if (settled) return;
      const value = toBuffer(chunk);
      bytes += value.length;
      if (bytes > maxBytes) {
        settled = true;
        input.destroy?.();
        reject(new StdinInputTooLargeError(bytes, maxBytes));
        return;
      }
      chunks.push(value);
    });
    input.once("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    input.once("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

function isAsyncInput(input: StdinInput): input is AsyncIterable<StdinChunk> {
  return typeof (input as Partial<AsyncIterable<StdinChunk>>)[Symbol.asyncIterator] === "function";
}

function toBuffer(chunk: StdinChunk): Buffer {
  return Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
}

function assertLimit(maxBytes: number): void {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new Error("stdin input limit must be a positive integer number of bytes.");
  }
}

function megabytes(bytes: number): number {
  return Math.ceil(bytes / BYTES_PER_MEGABYTE);
}
