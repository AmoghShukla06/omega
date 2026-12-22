import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { maskPrintedError } from "./environment-variable-name.js";
import { cutReason, modelErrorDebugView, modelKeyRefusalSentence } from "./model-network-error.js";

// group S3S5 (fi-security binding ruling): a display cut of free text that ends inside a REGISTERED value (here a
// credential-named environment value) leaves the value's start with nothing after it, so no later output boundary can
// recognise it. The text must be masked whole for registered values BEFORE the cut.
//
// S3: the `omega run --debug` Cause: line (model-network-error.ts capUtf8, 2048 bytes of the vendor's reply), produced
//     by modelErrorDebugView and printed through the CLI's printed-error mask (maskPrintedError), as cli-main.ts prints it.
// S5: cutReason (the refused-key reason, 120 characters with "…"), through its real caller `omega provider check --live`
//     (providers-command.ts -> liveKeyCheck -> vendorReplyReason -> cutReason, whose reply text core does not pre-mask) and
//     directly. The output boundary's marker rule masks a start of 4 or more bytes right before "…", so 1 to 3 bytes of a
//     registered value survive it: the ruling accepts NO residual.
//
// The filler never holds the value's first character, so no prefix of the value (1 character up) may appear anywhere.

const ENV_NAME = "OMEGA_STRADDLE_FOO_API_KEY";
/** 20 characters, under the 24-character run vendorReplyReason redacts by shape, so only registration can mask it. */
const VALUE = "Zq7mPx2KwL9rT4vNHb3d";
const FAKE_OPENAI_KEY = "sk-fake-straddle-openai-0000";
const PLACEHOLDER = "[redacted]";

/** How many characters of the value lie before the cut: 1, 2 and 3 (required), then 4..8 and a few further. */
const OFFSETS = [1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 19] as const;
/** The offsets the marker rule leaves a residual at (fewer than 4 bytes before "…"). */
const RESIDUAL_OFFSETS = [1, 2, 3] as const;

/** Fails when `text` holds any prefix of VALUE (1 character up); the straddling fragment right after `lead` first. */
function expectNoPrefix(text: string, lead: string, k: number, label: string): void {
  expect(text.includes(`${lead}${VALUE.slice(0, k)}`), `${label}: the ${k}-character start "${VALUE.slice(0, k)}" of the registered value that straddles the cut is shown in:\n${text}`).toBe(false);
  for (let length = 1; length <= VALUE.length; length += 1) {
    expect(text.includes(VALUE.slice(0, length)), `${label}: a ${length}-character prefix of the registered value "${VALUE.slice(0, length)}" is shown in:\n${text}`).toBe(false);
  }
}

/** `length` characters of ordinary words (no "Z", no key shape or credential word, no marker head, no link), spaces allowed. */
function words(length: number): string {
  const unit = "the request was refused because the account is not enabled for this project or organization ";
  let out = "";
  while (out.length < length) out += unit;
  return out.slice(0, length);
}

/** `length` characters with no space (so cutReason has no word to step back to) and no 24-character key-shaped run. */
function unspaced(length: number): string {
  const unit = "denied/project:archived,org/locked:";
  let out = "";
  while (out.length < length) out += unit;
  return out.slice(0, length);
}

let home = "";
let previousCwd = "";

beforeAll(async () => {
  // As the bin does (index.ts imports it first).
  await import("./quiet-sqlite-warning.js");
  await import("./cli-main.js");
}, 120_000);

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-straddle-s3s5-"));
  previousCwd = process.cwd();
  process.chdir(home);
  process.exitCode = undefined;
  vi.stubEnv("HOME", home);
  vi.stubEnv("OMEGA_HOME", path.join(home, ".omega"));
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(home, ".omega-brain"));
  vi.stubEnv("OMEGA_NO_UPDATE_CHECK", "1");
  vi.stubEnv("FUTURE_AGI_LICENSE_URL", "http://127.0.0.1:9");
  vi.stubEnv("NO_COLOR", "1");
  vi.stubEnv("OPENAI_API_KEY", FAKE_OPENAI_KEY);
  process.env[ENV_NAME] = VALUE;
});

afterEach(() => {
  delete process.env[ENV_NAME];
  process.chdir(previousCwd);
  process.exitCode = undefined;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true });
});

/** `omega <argv>` through runMain (as the bin runs it), every fetch answered 401 with `{"error":{"message":<reason>}}`. */
async function omega(argv: readonly string[], reason: string): Promise<{ exit: number; output: string }> {
  const body = JSON.stringify({ error: { message: reason, type: "invalid_request_error", param: null, code: "invalid_api_key" } });
  vi.stubGlobal("fetch", async () => new Response(body, { status: 401, headers: { "content-type": "application/json" } }));
  const written: string[] = [];
  const spies = [
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => (written.push(String(chunk)), true)),
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => (written.push(String(chunk)), true)),
    vi.spyOn(console, "log").mockImplementation((...values: unknown[]) => void written.push(`${values.join(" ")}\n`)),
    vi.spyOn(console, "error").mockImplementation((...values: unknown[]) => void written.push(`${values.join(" ")}\n`))
  ];
  let exit: number;
  try {
    const { runMain } = await import("./cli-main.js");
    try {
      await runMain([...argv]);
      exit = Number(process.exitCode ?? 0);
    } catch (error) {
      written.push(`${(error as Error).message}\n`);
      exit = 1;
    }
  } finally {
    for (const spy of spies) spy.mockRestore();
    process.exitCode = undefined;
  }
  return { exit, output: written.join("") };
}

/** The provider's error for a 401 whose JSON reply carries `reason`, as core throws it: `Model provider <id> failed: 401 <body>`. */
function refusedKeyError(reason: string): Error {
  const body = JSON.stringify({ error: { message: reason, type: "invalid_request_error", param: null, code: "invalid_api_key" } });
  return Object.assign(new Error(`Model provider gpt-4o-mini failed: 401 ${body}`), { name: "ModelProviderHttpError", status: 401 });
}

/** What the Cause: line's capUtf8 reads before the reason: the provider's message head and the JSON up to the reason. */
const CAUSE_HEAD = 'Model provider openai:gpt-4o-mini failed: 401 {"error":{"message":"';
/** The Cause: line cap, in UTF-8 bytes (VENDOR_REPLY_LIMIT_BYTES). */
const CAUSE_LIMIT = 2048;
/** cutReason's limit on the refused-key line (KEY_REASON_LIMIT); the cut keeps `limit - 1` characters and adds "…". */
const REASON_LIMIT = 120;

describe("S3: omega run --debug, the Cause: line cut at 2048 bytes", () => {
  it.each(OFFSETS)("a registered value with %i character(s) before the cut leaves no prefix", (k) => {
    // The reason: words, the value whole (must read [redacted]), words, then the value straddling byte 2048 of the cut text.
    const head = `${words(300)} ${VALUE} ${words(200)}`;
    const straddleAt = CAUSE_LIMIT - k - CAUSE_HEAD.length; // index in the reason where the straddling value starts
    const before = `${head}${words(straddleAt - head.length - 1)} `;
    expect(before.length).toBe(straddleAt);
    const error = refusedKeyError(`${before}${VALUE}/${words(400)}`);
    // As cli-main.ts runs it for `omega run --backend openai --debug`: the refused-key sentence is the plain line, then
    // the debug view is printed through the printed-error mask.
    const plain = modelKeyRefusalSentence(error, "openai");
    expect(plain).toBeDefined();
    const printed = maskPrintedError(error, modelErrorDebugView(error, plain!, process.env, "openai"));
    const cause = printed.split("\n").find((line) => line.startsWith("Cause: Model provider openai:gpt-4o-mini failed: 401 "));
    expect(cause, printed).toBeDefined();
    expectNoPrefix(printed, before.slice(-12), k, `--debug Cause:, ${k} before the cut`);
    // The kept text: the words right before the straddling value are still shown, and the whole value reads [redacted].
    expect(cause, printed).toContain(before.slice(-40).trimEnd());
    expect(cause, printed).toContain(` ${PLACEHOLDER} `);
  });
});

describe("S5: cutReason through omega provider check --live (vendorReplyReason)", () => {
  // 1, 2 and 3 characters: at BASE the output boundary's marker rule masks a start of 4 or more bytes before "…", so
  // only these offsets reach the terminal through this caller (the direct cases below sweep every offset).
  it.each(RESIDUAL_OFFSETS)("a registered value with %i character(s) before the cut leaves no residual", async (k) => {
    // No space before the cut, so cutReason cuts at `limit - 1` and the value straddles it.
    const head = `${unspaced(20)}/${VALUE}/`;
    const straddleAt = REASON_LIMIT - 1 - k;
    const before = `${head}${unspaced(straddleAt - head.length - 1)}/`;
    expect(before.length).toBe(straddleAt);
    const run = await omega(["provider", "check", "openai/gpt-4o-mini", "--live"], `${before}${VALUE}/${words(60)}`);
    expect(run.exit, run.output).toBe(1);
    const line = run.output.split("\n").find((entry) => entry.startsWith("OpenAI refused the key (401: "));
    expect(line, run.output).toBeDefined();
    expectNoPrefix(run.output, before.slice(-12), k, `provider check --live, ${k} before the cut`);
    // The kept text: what came before the value is still shown, and the whole value reads [redacted].
    expect(line, run.output).toContain(before.slice(head.length, -1));
    expect(line, run.output).toContain(`/${PLACEHOLDER}/`);
  }, 120_000);
});

describe("S5: cutReason directly", () => {
  it.each(OFFSETS)("a registered value with %i character(s) before the cut leaves no residual", (k) => {
    const head = `${unspaced(20)}/${VALUE}/`;
    const straddleAt = REASON_LIMIT - 1 - k;
    const before = `${head}${unspaced(straddleAt - head.length - 1)}/`;
    expect(before.length).toBe(straddleAt);
    const cut = cutReason(`${before}${VALUE}/${words(60)}`, REASON_LIMIT);
    expect(cut).toBeDefined();
    expectNoPrefix(cut!, before.slice(-12), k, `cutReason, ${k} before the cut`);
    expect(cut!.length).toBeLessThanOrEqual(REASON_LIMIT);
    expect(cut!.endsWith("…"), cut).toBe(true);
    expect(cut).toContain(before.slice(head.length, -1));
    expect(cut).toContain(`/${PLACEHOLDER}/`);
  });
});
