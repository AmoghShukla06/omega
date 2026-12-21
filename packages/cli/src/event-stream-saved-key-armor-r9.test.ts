// r9 (census re-cut, site class d; owner): the --events stream's screen() cut free text at private key
// armor (PrivateFrameScreen at packages/cli/src/event-stream.ts:45, :50, :51 and :60) and by the tool screen's secret
// spans before any saved-key mask ran; maskKnownSecretValuesInJson in emit() runs after the cut, on text where the
// saved key is not whole. A saved connect-store key that spans an armor END line therefore showed its tail in a
// tool error, a run's output and a run's error.
// Keys are synthetic, drawn per case from crypto.randomBytes. Per case, the key alphabet is [A-Z0-9] and n-z (not t, o,
// k) without every character of the case's static output (the same case run with the key pieces empty and no key
// saved) and of the placeholders, so the assertion is: 0 key characters in the output. 3 keys per case. Assertion
// messages hold ids and counts only; no key or output text is printed.
// Control (passes before and after the fix): the model.delta path, where OutputMaskStream masks the saved key whole
// before the frame screen (packages/cli/src/event-stream.ts:137-143).
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectStorePath } from "./connect/store.js";
import { readStoredSecretValues } from "./connect/stored-secret-values.js";
import { createEventStream } from "./event-stream.js";

const KEY_LENGTH = 24;
const REPS = 3;
const DIGITS = "0123456789";
const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const KEY_LOWER = "npqrsuvwxyz";
/** Placeholder words the screens write in place of a secret (their characters do not count as key characters). */
const PLACEHOLDERS = "[redacted] [redacted private key] [REDACTED:secret.pem-private-key] [REDACTED:secret.pgp-private-key]";
/** Armor lines, built from parts so this file holds no literal armor (secret scanners read source). */
const PEM = ["PRIVATE", "KEY"].join(" ");
const PGP = ["PGP", "PRIVATE", "KEY", "BLOCK"].join(" ");
const armor = (edge: "BEGIN" | "END", label: string): string => `-----${edge} ${label}-----`;

/** `length` characters drawn uniformly from `alphabet` (rejection sampling over crypto.randomBytes). */
function draw(alphabet: string, length: number): string {
  let out = "";
  const limit = 256 - (256 % alphabet.length);
  while (out.length < length) {
    for (const byte of randomBytes(64)) if (byte < limit && out.length < length) out += alphabet[byte % alphabet.length];
  }
  return out;
}

/** One key piece: a letter and a digit at least, so the connect store's read scope takes the saved key. */
function piece(alphabet: string): string {
  for (;;) {
    const drawn = draw(alphabet, KEY_LENGTH);
    if (/[0-9]/.test(drawn) && /[A-Za-z]/.test(drawn)) return drawn;
  }
}

type Shape = { readonly id: string; readonly pieces: number; readonly key: (p: readonly string[]) => string; readonly text: (key: string) => string };
const SHAPES: readonly Shape[] = [
  {
    id: "pem-end",
    pieces: 2,
    key: ([a, b]) => `${a}\n${armor("END", PEM)}\n${b}`,
    text: (key) => `${armor("BEGIN", PEM)}\nMIIE\n${key} tail`
  },
  {
    id: "pgp-end",
    pieces: 2,
    key: ([a, b]) => `${a}\n${armor("END", PGP)}\n${b}`,
    text: (key) => `${armor("BEGIN", PGP)}\nmmmm\n${key} tail`
  },
  {
    id: "pem-whole",
    pieces: 3,
    key: ([a, b, c]) => `${a}${armor("BEGIN", PEM)}\n${b}\n${armor("END", PEM)}\n${c}`,
    text: (key) => `head ${key} tail`
  }
];

type Sink = { readonly id: string; readonly run: (text: string) => string };
type ModelEvent = Parameters<ReturnType<typeof createEventStream>["model"]>[0];
const at = "2026-01-01T00:00:00Z";
function stream(drive: (s: ReturnType<typeof createEventStream>) => void): string {
  const lines: string[] = [];
  const s = createEventStream((line) => lines.push(line));
  s.trace({ id: "s", kind: "run.started", traceId: "trace-1", runId: "run-1", timestamp: at, data: {} });
  drive(s);
  return lines.join("").replace(/"at":"[^"]*"/g, "\"at\":\"<at>\"");
}
const SINKS: readonly Sink[] = [
  { id: "tool-error", run: (text) => stream((s) => { s.trace({ id: "t", kind: "tool.finished", traceId: "trace-1", runId: "run-1", timestamp: at, data: { callId: "call-1", name: "shell", error: text } }); s.finish("completed"); }) },
  { id: "run-output", run: (text) => stream((s) => s.finish("completed", text)) },
  { id: "run-error", run: (text) => stream((s) => s.finish("failed", undefined, text)) }
];
const CONTROL: Sink = {
  id: "model-delta",
  run: (text) => stream((s) => {
    s.model({ kind: "model.stream.delta", content: text } as unknown as ModelEvent);
    s.model({ kind: "model.stream.completed" } as unknown as ModelEvent);
    s.finish("completed");
  })
};

let home = "";
function save(key: string | undefined): void {
  const store = connectStorePath(process.env);
  rmSync(path.dirname(store), { recursive: true, force: true });
  if (key === undefined) return;
  mkdirSync(path.dirname(store), { recursive: true });
  writeFileSync(store, JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { mistral: { vendor: "mistral", authMode: "apiKey", secret: key } } }), { mode: 0o600 });
  const read = readStoredSecretValues(process.env);
  if (read.unreadable || read.values.length !== 1 || read.values[0] !== key) throw new Error("the saved key was not read back from the connect store");
}

/** Key characters in `out` for one case: 0 when no character of a key piece shows. */
function keyCharacters(shape: Shape, sink: Sink): { readonly count: number; readonly alphabet: number } {
  save(undefined);
  const empty = Array.from({ length: shape.pieces }, () => "");
  const statics = `${sink.run(shape.text(shape.key(empty)))}${PLACEHOLDERS}`;
  const alphabet = [...`${UPPER}${DIGITS}${KEY_LOWER}`].filter((c) => !statics.includes(c)).join("");
  if (alphabet.length < 8 || !/[0-9]/.test(alphabet) || !/[A-Z]/.test(alphabet)) throw new Error(`${shape.id}/${sink.id}: key alphabet too small (${alphabet.length})`);
  let count = 0;
  for (let rep = 0; rep < REPS; rep += 1) {
    const pieces = Array.from({ length: shape.pieces }, () => piece(alphabet));
    const key = shape.key(pieces);
    save(key);
    const out = sink.run(shape.text(key));
    count += [...out].filter((c) => alphabet.includes(c)).length;
  }
  return { count, alphabet: alphabet.length };
}

describe("r9: a saved key that spans private key armor shows no key character in the --events stream", () => {
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-r9-armor-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("OMEGA_HOME", path.join(home, ".omega"));
    vi.stubEnv("OMEGA_PROFILE", undefined as unknown as string);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  for (const shape of SHAPES) {
    for (const sink of SINKS) {
      it(`${shape.id} via ${sink.id}: 0 key characters`, () => {
        const { count } = keyCharacters(shape, sink);
        expect(count, `${shape.id}/${sink.id}: key characters in the output`).toBe(0);
      });
    }
    it(`control: ${shape.id} via ${CONTROL.id} (OutputMaskStream masks the key first): 0 key characters`, () => {
      const { count } = keyCharacters(shape, CONTROL);
      expect(count, `${shape.id}/${CONTROL.id}: key characters in the output`).toBe(0);
    });
  }
});
