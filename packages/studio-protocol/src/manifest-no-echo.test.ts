// an omega.studio.json (or adapter manifest) refusal names the field and the shape it expects. A key, id or
// value that failed its check, or that looks like a credential, is never in the message or the error's path: only its
// length. Every bad key and value below holds the marker; a safe-shaped key is still named.
import { describe, expect, it } from "vitest";
import { parseStudioManifest, parseStudioProjectManifest, StudioProtocolError, studioHostEnvWriteProblem } from "./index.js";

const MARK = "REF1286";
const DOTENV_KEY = `OPENAI_API_KEY=sk-live-${MARK}abcdefghijklmnop`;
const TOKEN_NAME = `ghp_${MARK}abcdefghijklmnopqrstuvwx`;
const entry = (extra: Record<string, unknown> = {}) => ({ id: "wf", kind: "workflow", module: "./wf.ts", export: "workflow", ...extra });

function refusal(parse: () => unknown): StudioProtocolError {
  try { parse(); } catch (error) { if (error instanceof StudioProtocolError) return error; throw error; }
  throw new Error("expected the manifest to be refused");
}

/** The whole refusal as a deploy prints it: the message and its path. */
function shown(error: StudioProtocolError): string {
  return `${error.message} (at ${String(error.details?.path ?? "$")})`;
}

/** [label, manifest]: parseStudioProjectManifest refuses each. */
const REFUSED: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ["a dotenv line used as a top-level key", { entries: [], [DOTENV_KEY]: "x" }],
  ["a token-shaped top-level key", { entries: [], [TOKEN_NAME]: "x" }],
  ["a dotenv line used as an env key", { entries: [], env: { [DOTENV_KEY]: "x" } }],
  ["an env key with a space", { entries: [], env: { [`${MARK} key`]: "x" } }],
  ["a token-shaped env key with a non-string value", { entries: [], env: { [TOKEN_NAME]: 1 } }],
  ["a reserved env name that looks like a token", { entries: [], env: { [`LD_${TOKEN_NAME}`]: "x" } }],
  ["an unknown threads key", { entries: [], threads: { [DOTENV_KEY]: 1 } }],
  ["a duplicate token-shaped entry id", { entries: [entry({ id: TOKEN_NAME }), entry({ id: TOKEN_NAME })] }],
  ["an unknown bridge key", { entries: [], bridge: { command: ["./agent"], [DOTENV_KEY]: "x" } }],
  ["a refused bridge.env name that looks like a token", { entries: [], bridge: { command: ["./agent"], env: [`OMEGA_${MARK}abcdef0123456789ABCDEF0123456789`] } }]
];

describe("omega.studio.json refusals show no key or value from the file", () => {
  it.each(REFUSED)("%s", (_label, manifest) => {
    const error = refusal(() => parseStudioProjectManifest(manifest));
    expect(error.code).toBe("invalid_manifest");
    expect(shown(error)).not.toContain(MARK);
    expect(JSON.stringify(error.details ?? {})).not.toContain(MARK);
  });

  it("names an env key that is not a variable name by its length", () => {
    const error = refusal(() => parseStudioProjectManifest({ entries: [], env: { [DOTENV_KEY]: "x" } }));
    expect(error.message).toContain(`not a variable name (${DOTENV_KEY.length} chars)`);
  });

  /** [label, entry]: the entry parses as that entry's own error. */
  const BAD_ENTRIES: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ["an unknown entry field", entry({ [DOTENV_KEY]: "x" })],
    ["a token-shaped unknown entry field", entry({ [TOKEN_NAME]: "x" })],
    ["a bad configurable node id", entry({ configurable: { [DOTENV_KEY]: {} } })],
    ["a dotenv line as an entry env key", entry({ env: { [DOTENV_KEY]: "x" } })]
  ];
  it.each(BAD_ENTRIES)("%s: the entry's path and message", (_label, bad) => {
    const first = parseStudioProjectManifest({ entries: [bad] }).entries[0]!;
    expect(first.ok).toBe(false);
    if (first.ok) return;
    expect(`${first.path}: ${first.message}`).not.toContain(MARK);
  });

  it("the host env refusal shows a token-shaped name only by its length", () => {
    const problem = studioHostEnvWriteProblem(`OMEGA_${TOKEN_NAME}`);
    expect(problem).toBeDefined();
    expect(problem).not.toContain(MARK);
  });

  it("guard: safe-shaped keys and ids are still named", () => {
    expect(shown(refusal(() => parseStudioProjectManifest({ entries: [], colour: 1 })))).toContain("unknown field colour (at $.colour)");
    expect(refusal(() => parseStudioProjectManifest({ entries: [entry(), entry()] })).message).toContain('"wf" is declared twice');
    expect(refusal(() => parseStudioProjectManifest({ entries: [], env: { NODE_OPTIONS: "x" } })).message).toContain('env "NODE_OPTIONS" is reserved');
    const odd = parseStudioProjectManifest({ entries: [entry({ extra: 1 })] }).entries[0]!;
    expect(odd).toEqual({ ok: false, id: "wf", path: "$.entries[0].extra", message: "unknown field extra" });
  });
});

describe("adapter manifest refusals show no key or value", () => {
  const manifest = {
    protocol: "omega-studio", protocolVersion: "1.0", workflowId: "w", workflowName: "W",
    capabilities: { graph: true, runs: true, events: true, resume: true }
  };
  it.each([
    ["an unknown key", { ...manifest, [DOTENV_KEY]: 1 }],
    ["an unknown capabilities key", { ...manifest, capabilities: { ...manifest.capabilities, [TOKEN_NAME]: true } }],
    ["a protocolVersion that is not a version", { ...manifest, protocolVersion: `sk-${MARK}abcdefghijklmnopqrstuv` }]
  ])("%s", (_label, value) => {
    const error = refusal(() => parseStudioManifest(value));
    expect(error.message).not.toContain(MARK);
  });

  it("guard: a version-shaped protocolVersion and a safe key are named", () => {
    expect(refusal(() => parseStudioManifest({ ...manifest, protocolVersion: "2.0" })).message).toContain("protocol 2.0");
    expect(refusal(() => parseStudioManifest({ ...manifest, extra: 1 })).message).toContain("unknown field extra");
  });
});
