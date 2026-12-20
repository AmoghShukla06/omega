import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SANDBOX_MAX_OUTPUT_BYTES,
  LocalSandbox,
  SANDBOX_MAX_OUTPUT_BYTES_LIMIT,
  capSandboxCommandResult,
  createSandbox,
  registerRemoteSandboxProvider,
  validateAgentSpec,
  type SandboxRunCommand
} from "./index.js";

// Audit L05-F06: LocalSandbox.run appended every chunk to one string. 700 MB of stdout threw
// "RangeError: Invalid string length" inside the stream handler on Linux with Node's default heap (an
// uncaught exception that ended the agent process; run() never settled), and a 48 MB heap died of heap
// exhaustion. Each stream now keeps at most maxOutputBytes (16 MiB by default): the first and last halves,
// a marker line between, and truncated: true with the stream's byte total.

const created: string[] = [];
afterEach(async () => {
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function sandbox(extra: Record<string, unknown> = {}): Promise<LocalSandbox> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-f06-"));
  created.push(root);
  return new LocalSandbox({ mode: "local", root, ...extra });
}

/** Writes `count` bytes to stdout: "<" then "a" filler then ">" so the head and tail are recognizable. */
function emit(count: number, stream: "stdout" | "stderr" = "stdout"): SandboxRunCommand {
  return {
    command: process.execPath,
    args: [
      "-e",
      `const n = Number(process.argv[1]); const s = process.${stream}; const chunk = 'a'.repeat(65536);` +
        `s.write('<'); let left = n - 2; const pump = () => { while (left > 0) { const part = left >= chunk.length ? chunk : chunk.slice(0, left); left -= part.length; if (!s.write(part)) { s.once('drain', pump); return; } } s.write('>'); }; pump();`,
      String(count)
    ]
  };
}

describe("LocalSandbox output cap", () => {
  it("keeps the head and tail of a stream past maxOutputBytes and says it was cut", async () => {
    const result = await (await sandbox()).run({ ...emit(5_000_000), maxOutputBytes: 64 * 1024 });
    expect(result.exitCode).toBe(0);
    expect(result.truncated).toBe(true);
    expect(result.stdoutTotalBytes).toBe(5_000_000);
    expect(result.stderrTotalBytes).toBe(0);
    expect(result.stdout.startsWith("<")).toBe(true);
    expect(result.stdout.endsWith(">")).toBe(true);
    expect(result.stdout).toContain("[omega sandbox: 4934464 bytes of stdout omitted here; kept the first 32768 and the last 32768 of 5000000 bytes (maxOutputBytes 65536)]");
    expect(Buffer.byteLength(result.stdout)).toBeLessThan(64 * 1024 + 200);
  });

  it("returns output within the cap byte for byte, with no truncated flag", async () => {
    const result = await (await sandbox()).run({ command: process.execPath, args: ["-e", "process.stdout.write('héllo ✓ wörld'); process.stderr.write('e')"], maxOutputBytes: 1024 });
    expect(result.stdout).toBe("héllo ✓ wörld");
    expect(result.stderr).toBe("e");
    expect(result).not.toHaveProperty("truncated");
    expect(result).not.toHaveProperty("stdoutTotalBytes");
  });

  it("decodes legacy Windows console code pages when requested", async () => {
    const command = { command: process.execPath, args: ["-e", "process.stdout.write(Buffer.from([0x9b]))"] };
    expect((await (await sandbox()).run({ ...command, outputEncoding: "cp437" })).stdout).toBe("¢");
    expect((await (await sandbox()).run({ ...command, outputEncoding: "windows-1252" })).stdout).toBe("›");
    expect((await (await sandbox({ outputEncoding: "cp850" })).run(command)).stdout).toBe("ø");
    expect((await (await sandbox({ outputEncoding: "cp850" })).run({ ...command, outputEncoding: "cp437" })).stdout).toBe("¢");
  });

  it("caps stderr the same way, separately from stdout", async () => {
    const result = await (await sandbox()).run({ ...emit(200_000, "stderr"), maxOutputBytes: 1000 });
    expect(result.truncated).toBe(true);
    expect(result.stderrTotalBytes).toBe(200_000);
    expect(result.stdoutTotalBytes).toBe(0);
    expect(result.stderr).toContain("bytes of stderr omitted here");
  });

  it("caps at 16 MiB when neither the policy nor the command sets maxOutputBytes", async () => {
    expect(DEFAULT_SANDBOX_MAX_OUTPUT_BYTES).toBe(16 * 1024 * 1024);
    const result = await (await sandbox()).run(emit(17 * 1024 * 1024));
    expect(result.truncated).toBe(true);
    expect(result.stdoutTotalBytes).toBe(17 * 1024 * 1024);
    expect(Buffer.byteLength(result.stdout)).toBeLessThan(DEFAULT_SANDBOX_MAX_OUTPUT_BYTES + 200);
  });

  it("applies the smaller of the policy's and the command's maxOutputBytes", async () => {
    const policyWins = await (await sandbox({ maxOutputBytes: 100 })).run({ ...emit(10_000), maxOutputBytes: 5000 });
    expect(policyWins.stdout).toContain("(maxOutputBytes 100)");
    const commandWins = await (await sandbox({ maxOutputBytes: 5000 })).run({ ...emit(10_000), maxOutputBytes: 100 });
    expect(commandWins.stdout).toContain("(maxOutputBytes 100)");
  });

  it("still streams every chunk to onStdoutChunk", async () => {
    let seen = 0;
    const result = await (await sandbox()).run({
      ...emit(300_000),
      maxOutputBytes: 1000,
      onStdoutChunk: (chunk) => { seen += Buffer.byteLength(chunk); }
    });
    expect(result.truncated).toBe(true);
    expect(seen).toBe(300_000);
  });

  it("refuses a maxOutputBytes that is not a whole number from 1 to 256 MiB", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-f06-bad-"));
    created.push(root);
    expect(SANDBOX_MAX_OUTPUT_BYTES_LIMIT).toBe(256 * 1024 * 1024);
    expect(() => new LocalSandbox({ mode: "local", root, maxOutputBytes: 0 })).toThrow(/maxOutputBytes must be a whole number of bytes from 1 to 268435456/);
    expect(() => new LocalSandbox({ mode: "local", root, maxOutputBytes: SANDBOX_MAX_OUTPUT_BYTES_LIMIT + 1 })).toThrow(/maxOutputBytes/);
    await expect(new LocalSandbox({ mode: "local", root }).run({ command: "true", maxOutputBytes: 1.5 })).rejects.toThrow(/the command's maxOutputBytes/);
  });

  it("is validated in an agent spec's sandbox block", () => {
    const spec = (maxOutputBytes: number) => ({ id: "a", name: "a", instructions: "x", model: "openai:gpt-4o-mini", sandbox: { mode: "local", maxOutputBytes } });
    expect(validateAgentSpec(spec(4096)).ok).toBe(true);
    expect(validateAgentSpec(spec(0)).issues.map((issue) => issue.path)).toContain("$.sandbox.maxOutputBytes");
  });
});

describe("remote sandbox output cap", () => {
  it("cuts a provider's finished result to maxOutputBytes the same way", async () => {
    const remove = registerRemoteSandboxProvider("f06-fake", () => ({
      mode: "local" as const,
      run: async () => ({ exitCode: 0, stdout: `<${"a".repeat(9998)}>`, stderr: "", timedOut: false }),
      readFile: async () => "",
      writeFile: async () => undefined,
      listFiles: async () => []
    }));
    try {
      const remote = createSandbox({ mode: "remote", provider: "f06-fake", maxOutputBytes: 100 });
      const result = await remote.run({ command: "x" });
      expect(result.truncated).toBe(true);
      expect(result.stdoutTotalBytes).toBe(10_000);
      expect(result.stdout.startsWith("<")).toBe(true);
      expect(result.stdout.endsWith(">")).toBe(true);
    } finally {
      remove();
    }
  });

  it("leaves a result within the cap untouched", () => {
    const result = { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
    expect(capSandboxCommandResult(result, 10)).toBe(result);
  });
});
