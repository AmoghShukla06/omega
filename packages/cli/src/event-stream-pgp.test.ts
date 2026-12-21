import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createEventStream } from "./event-stream.js";

it("masks a PGP private key across model callbacks and resumes after the split footer", () => {
  const home = mkdtempSync(path.join(tmpdir(), "omega-event-pgp-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("OMEGA_HOME", path.join(home, ".omega"));
  const deltas: string[] = [];
  const stream = createEventStream(line => {
    const row = JSON.parse(line);
    if (row.type === "model.delta") deltas.push(row.text);
  });
  try {
    stream.trace({ id: "start", kind: "run.started", traceId: "trace-1", runId: "run-1", timestamp: "2026-01-01T00:00:00Z", data: {} });
    const body = Buffer.from("fictional fixture bytes, not a private key").toString("base64");
    const suffix = "\nOrdinary text resumes.";
    for (const content of [
      "-----BE", "GIN PGP PRIVATE ", "KEY BLOCK-----\n\n",
      body.slice(0, 24), "\n" + body.slice(24) + "\n",
      "-----END PGP PRIVATE KEY BL", "OCK-----" + suffix
    ]) {
      stream.model({ kind: "model.stream.delta", content });
    }
    stream.finish("completed");
    // Join every emitted delta, not just the last one: a later mask cannot undo a leak.
    expect(deltas.join("")).toMatch(/^\[redacted(?: private key)?\]\nOrdinary text resumes\.$/i);
  } finally {
    stream.close();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

const footer = "-----END PGP PRIVATE KEY BLOCK-----";
const suffix = "\nOrdinary text resumes.";
const body = Buffer.from("generated placeholder bytes for a test").toString("base64");
const header = "-----BEGIN PGP PRIVATE KEY BLOCK-----";

function withEventRows(check: (stream: ReturnType<typeof createEventStream>, rows: { type: string; text?: string; output?: string }[]) => void) {
  const home = mkdtempSync(path.join(tmpdir(), "omega-event-pgp-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("OMEGA_HOME", path.join(home, ".omega"));
  const rows: { type: string; text?: string; output?: string }[] = [];
  const stream = createEventStream(line => rows.push(JSON.parse(line)));
  try {
    stream.trace({ id: "start", kind: "run.started", traceId: "trace-1", runId: "run-1", timestamp: "2026-01-01T00:00:00Z", data: {} });
    check(stream, rows);
  } finally {
    stream.close();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
}

it("keeps the whole streamed PGP frame private when a comment mentions the footer", () => {
  withEventRows((stream, rows) => {
    for (const content of [header + "\n", `Comment: the ${footer} delimiter closes this fixture.\n\n`, body + "\n", footer + suffix]) {
      stream.model({ kind: "model.stream.delta", content });
    }
    stream.finish("completed");
    expect(rows.filter(row => row.type === "model.delta").map(row => row.text).join(""))
      .toMatch(/^\[redacted(?: private key)?\]\nOrdinary text resumes\.$/i);
  });
});

it("masks the PGP body and preserves the suffix in completed terminal output", () => {
  withEventRows((stream, rows) => {
    const originalContent = `${header}\n\n${body}\n${footer}${suffix}`;
    stream.finish("completed", originalContent);
    // The shared secret screen now names PGP armor too, so its marker may be the one that masks the block.
    expect(rows.find(row => row.type === "run.finished")?.output)
      .toMatch(/^\[redacted(?: private key|:secret\.pem-private-key)?\]\nOrdinary text resumes\.$/i);
  });
});
