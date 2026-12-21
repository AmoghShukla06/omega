// r7 item 1 (A1, the read scope): a saved connect-store key split by a string-to-end introducer (C1 U+0090,
// U+0098, U+009D, U+009E, U+009F; ESC P, ESC X, ESC ], ESC ^, ESC _) at any offset 0-31 shows no key character at any
// display site. environment-variable-name.ts normaliseMaskCut decided the saved-key read scope on the sequence-stripped
// text, where the introducer deletes the rest of the text: the head piece alone then held no candidate run (shorter
// than 16, or no digit), the saved keys were not read and the head showed.
// Sites: DIRECT displayText; C4a-refusal and C4a-runline (deploy cron run); C4b reason and errorCode, text and --json
// (deploy teardown); F1-region (wrongRegionMessage bundle_invalid); F1-deploy (deploy --control-plane); S1
// (screenedTokenErrorText); S3 (the --debug Cause: line).
// Keys are synthetic, drawn per case from crypto.randomBytes. Per site, the key alphabet is [A-Z0-9] and n-z (r8 P2-6; not t, o, k) without every
// character of the site's static output (the site run with no key saved), the fixture words and the introducers' own
// printable bytes, so the PRIMARY assertion is: 0 key characters in the output once C0, C1 and ESC are removed. A site
// whose static output leaves fewer than 4 letters or 2 digits is a FALLBACK site (FALLBACK_SITES below): its keys are
// base62, redrawn while any 2-character piece of one occurs in the static output (chance-match redraw), and the
// assertion is no run of 2 or more consecutive key characters. 3 keys per cell; the first has a head piece without a
// digit. Two output parts that change from run to run and hold no input text are replaced by static words before the
// check (withoutDynamicParts: the C4b --json idempotency key, the S3 stack frames). Assertion messages hold ids,
// offsets and counts only; no key or output text is printed.
// Controls (pass before and after the fix): the unsplit key, and the key split by ESC [ 31 m at every offset.
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectStorePath } from "./connect/store.js";
import { readStoredSecretValues } from "./connect/stored-secret-values.js";
import { screenedTokenErrorText } from "./connect/token-error-body.js";
import { deployCommand } from "./deploy-command.js";
import { wrongRegionMessage } from "./deploy-region.js";
import { displayText } from "./display-cut.js";
import { maskPrintedError } from "./environment-variable-name.js";
import { modelErrorDebugView, modelKeyRefusalSentence } from "./model-network-error.js";

const KEY_LENGTH = 24;
const OFFSETS = Array.from({ length: 32 }, (_, i) => i);
const REPS = 3;
const INTRODUCERS: ReadonlyArray<readonly [string, string]> = [
  ["U+0090", "\u0090"], ["U+0098", "\u0098"], ["U+009D", "\u009d"], ["U+009E", "\u009e"], ["U+009F", "\u009f"],
  ["ESC P", "\u001bP"], ["ESC X", "\u001bX"], ["ESC ]", "\u001b]"], ["ESC ^", "\u001b^"], ["ESC _", "\u001b_"]
];
const CONTROL_SGR = "\u001b[31m";
/** C0 (ESC included), DEL and C1: removed before counting key characters. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/gu;
const DIGITS = "0123456789";
const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const BASE62 = `${DIGITS}${UPPER}${LOWER}`;
/** The fixture tokens' letters (r8 P2-6): the key alphabet may hold a lower-case letter outside them that no static output holds. */
const FIXTURE_LOWER = "abcdefghijklm";
const KEY_LOWER = [...LOWER].filter((c) => !FIXTURE_LOWER.includes(c) && !"tok".includes(c)).join("");
/** Printable bytes the inputs add besides the key (the introducers' second bytes, the SGR control, the fixture words). */
const INPUT_BYTES = `PX]^_[31m ab tail [redacted]`;

/** The sites that use the fallback assertion (filled in beforeAll; listed by id in a failing message only). */
export const FALLBACK_SITES: string[] = [];

type Ctx = { readonly root: string };
type Site = { readonly id: string; readonly run: (text: string, ctx: Ctx) => Promise<string> };

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} as NodeJS.ProcessEnv } };
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** `length` characters drawn uniformly from `alphabet` (rejection sampling over crypto.randomBytes). */
function draw(alphabet: string, length: number): string {
  let out = "";
  const limit = 256 - (256 % alphabet.length);
  while (out.length < length) {
    for (const byte of randomBytes(64)) if (byte < limit && out.length < length) out += alphabet[byte % alphabet.length];
  }
  return out;
}

/** A lowercase-only fixture token (deploy token, project secret): it adds no uppercase letter or digit to any output. */
const fixtureToken = (): string => `tok${draw(FIXTURE_LOWER, 30)}`;

const realFetch = globalThis.fetch;

async function cron(ctx: Ctx, reply: Response): Promise<string> {
  const tokenFile = path.join(ctx.root, "token");
  await writeFile(tokenFile, `${fixtureToken()}\n`, { mode: 0o600 });
  globalThis.fetch = (async () => reply.clone()) as typeof fetch;
  const f = capture();
  await deployCommand(["cron", "run", "cron_a", "--url", "http://127.0.0.1:9", "--token-file", tokenFile], f.io);
  return [...f.out, ...f.err].join(" ");
}

async function teardown(ctx: Ctx, reason: string, errorCode: string, jsonMode: boolean): Promise<string> {
  const BASE = "https://deploy.example/omega", COLLECTION = `${BASE}/workspace/deployments`, ENDPOINT = `${COLLECTION}/dep-a1`;
  const IDENTITY = { id: "dep-a1", name: "a1-agent" };
  const credential = path.join(ctx.root, "control.token");
  await writeFile(credential, fixtureToken(), { mode: 0o600 });
  let key: string | null = null;
  const own = (value: unknown, name: string): unknown => (value !== null && typeof value === "object" ? Object.getOwnPropertyDescriptor(value, name)?.value : undefined);
  globalThis.fetch = (async (input: unknown, init?: unknown) => {
    const method = own(init ?? {}, "method");
    if (String(input) === COLLECTION && method === "GET") return json({ deployments: [IDENTITY] }, 200);
    if (String(input) !== ENDPOINT) throw new Error("UNEXPECTED_FIXTURE_ROUTE");
    if (method === "DELETE") {
      key = new Headers(own(init ?? {}, "headers") as HeadersInit | undefined).get("idempotency-key");
      return json({ error: "unavailable" }, 503);
    }
    return json({
      ...IDENTITY, revision: 7, status: "live", liveRevision: 7, url: "https://served.example/a1", studioUrl: "https://studio.example/a1",
      message: "live", urlReach: "network", urlNote: "reachable",
      observe: { projectName: "a1", projectId: "project-7", captureContent: false, link: "linked" },
      deletion: { id: "op-a1", kind: "delete", status: "failed", idempotencyKey: key, error: reason, errorCode }
    }, 200);
  }) as typeof fetch;
  const f = capture();
  await deployCommand(["teardown", "--project", ctx.root, "--control-plane", BASE, "--token-file", credential,
    "--name", IDENTITY.name, "--yes", ...(jsonMode ? ["--json"] : [])], f.io);
  return [...f.out, ...f.err].join(" ");
}

async function deployRefused(ctx: Ctx, message: string): Promise<string> {
  const dir = path.join(ctx.root, "project");
  await mkdir(dir);
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "walk", private: true, type: "module" }));
  await writeFile(path.join(dir, "langgraph.json"), JSON.stringify({ graphs: { agent: "./agent.mjs:graph" }, env: ".env" }));
  await writeFile(path.join(dir, "agent.mjs"), "export const graph = {};\n");
  await writeFile(path.join(dir, ".env"), `LOG_TAIL=${fixtureToken()}\n`);
  const tokenFile = path.join(ctx.root, "management");
  await writeFile(tokenFile, fixtureToken(), { mode: 0o600 });
  globalThis.fetch = (async (_input: unknown, init?: { method?: string }) =>
    init?.method === "POST" ? json({ error: { code: "bundle_invalid", message } }, 400)
      : json({ id: "dep_1", name: "walk", revision: 1, status: "live", url: "https://served.example", studioUrl: null, message: null }, 200)) as typeof fetch;
  const f = capture();
  await deployCommand(["--project", dir, "--control-plane", "https://deploy.example", "--token-file", tokenFile, "--name", "walk"], f.io);
  return [...f.out, ...f.err].join(" ");
}

const SITES: readonly Site[] = [
  { id: "DIRECT", run: async (text) => displayText(text) },
  { id: "C4a-refusal", run: async (text, ctx) => cron(ctx, json({ error: { code: "invalid_cron", message: text } }, 400)) },
  { id: "C4a-runline", run: async (text, ctx) => cron(ctx, json({ id: text, threadId: "thread_a", status: "running" }, 202)) },
  { id: "C4b-reason-text", run: async (text, ctx) => teardown(ctx, text, "delete_failed", false) },
  { id: "C4b-reason-json", run: async (text, ctx) => teardown(ctx, text, "delete_failed", true) },
  { id: "C4b-code-text", run: async (text, ctx) => teardown(ctx, "Deletion could not finish.", text, false) },
  { id: "C4b-code-json", run: async (text, ctx) => teardown(ctx, "Deletion could not finish.", text, true) },
  { id: "F1-region", run: async (text) => wrongRegionMessage({ error: { code: "bundle_invalid", message: text } }, fixtureToken(), []) ?? "" },
  { id: "F1-deploy", run: async (text, ctx) => deployRefused(ctx, text) },
  { id: "S1", run: async (text) => screenedTokenErrorText(new Response(text, { status: 400 }), [], 500) },
  {
    id: "S3",
    run: async (text) => {
      const body = `{"error":{"message":"${text}","type":"invalid_request_error","param":null,"code":"invalid_api_key"}}`;
      const error = Object.assign(new Error(`Model provider gpt-4o-mini failed: 401 ${body}`), { name: "ModelProviderHttpError", status: 401 });
      const plain = modelKeyRefusalSentence(error, "openai");
      if (plain === undefined) throw new Error("modelKeyRefusalSentence gave undefined");
      return maskPrintedError(error, modelErrorDebugView(error, plain, process.env, "openai"));
    }
  }
];

/** Per site: the static output (the site run with no key saved), its key alphabet, and whether it is a fallback site. */
type Plan = { readonly baseText: string; readonly alphabet: string; readonly primary: boolean };
const plans = new Map<string, Plan>();

const savedEnv = { HOME: process.env.HOME, OMEGA_HOME: process.env.OMEGA_HOME, OMEGA_PROFILE: process.env.OMEGA_PROFILE };
const realOut = process.stdout.write.bind(process.stdout), realErr = process.stderr.write.bind(process.stderr);

/** Runs `site` on `text` under a fresh HOME (with `key` saved when given); the output with the root replaced. */
async function drive(site: Site, text: string, key: string | undefined): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-r7-a1-"));
  const stray: string[] = [];
  try {
    process.env.HOME = path.join(root, "home");
    delete process.env.OMEGA_HOME;
    delete process.env.OMEGA_PROFILE;
    await mkdir(process.env.HOME, { recursive: true });
    if (key !== undefined) {
      const store = connectStorePath(process.env);
      await mkdir(path.dirname(store), { recursive: true });
      await writeFile(store, JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { mistral: { vendor: "mistral", authMode: "apiKey", secret: key } } }), { mode: 0o600 });
      const read = readStoredSecretValues(process.env);
      if (read.unreadable || read.values.length !== 1 || read.values[0] !== key) throw new Error("the saved key was not read back from the connect store");
    }
    const sink = ((chunk: unknown, ...rest: unknown[]) => { stray.push(String(chunk)); const cb = rest.find((r) => typeof r === "function") as (() => void) | undefined; if (cb) cb(); return true; }) as typeof process.stdout.write;
    process.stdout.write = sink;
    process.stderr.write = sink;
    let printed: string;
    try {
      printed = await site.run(text, { root });
    } finally {
      process.stdout.write = realOut;
      process.stderr.write = realErr;
      globalThis.fetch = realFetch;
    }
    return withoutDynamicParts([printed, ...stray].join(" ").split(root).join("<root>"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * `output` with the parts that differ from run to run, and hold no input text, replaced by static words: a teardown's
 * fresh idempotency key (omega-teardown-<uuid>, C4b --json) and the stack frames of the S3 Stack: section (code
 * positions of this file and vitest).
 */
function withoutDynamicParts(output: string): string {
  return output
    .replace(/omega-teardown-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, "omega-teardown-<id>")
    .replace(/^ {4}at .*$/gmu, "    at <frame>");
}

/** The pieces of `text` of `n` characters. */
function pieces(text: string, n: number): string[] {
  const out: string[] = [];
  for (let i = 0; i + n <= text.length; i += 1) out.push(text.slice(i, i + n));
  return out;
}

/**
 * A fresh key for `plan`: 24 characters holding a letter and a digit. `digitFreeHead` > 0: its first `digitFreeHead`
 * characters (at most 23) hold no digit. A fallback site's key is redrawn while any 2-character piece of it occurs in
 * the site's static output.
 */
function freshKey(plan: Plan, digitFreeHead: number): string {
  const head = Math.min(digitFreeHead, KEY_LENGTH - 1);
  const letters = [...plan.alphabet].filter((c) => !DIGITS.includes(c)).join("");
  for (;;) {
    const key = `${draw(letters, head)}${draw(plan.alphabet, KEY_LENGTH - head)}`;
    if (!/[0-9]/u.test(key) || !/[A-Za-z]/u.test(key)) continue;
    if (!plan.primary && pieces(key, 2).some((piece) => plan.baseText.includes(piece))) continue;
    return key;
  }
}

/** The key characters the output shows (primary: single alphabet characters; fallback: 2-character key pieces). */
function shownCount(output: string, key: string, plan: Plan): number {
  const clean = output.replace(CONTROL, "");
  if (plan.primary) return [...clean].filter((c) => plan.alphabet.includes(c)).length;
  return pieces(key, 2).filter((piece) => clean.includes(piece)).length;
}

function split(key: string, at: number, intro: string): string {
  const cut = Math.min(at, key.length);
  return `ab ${key.slice(0, cut)}${intro}${key.slice(cut)} tail`;
}

beforeAll(async () => {
  for (const site of SITES) {
    // Several runs: a static output may carry a fresh id (an idempotency key) each time.
    let baseText = INPUT_BYTES;
    for (let i = 0; i < 4; i += 1) baseText += ` ${await drive(site, "ab  tail", undefined)}`;
    const disjoint = [...`${UPPER}${KEY_LOWER}${DIGITS}`].filter((c) => !baseText.includes(c)).join(""); // r8 P2-6: lower-case letters too where the site text allows
    const primary = [...disjoint].filter((c) => !DIGITS.includes(c)).length >= 4 && [...disjoint].filter((c) => DIGITS.includes(c)).length >= 2;
    const alphabet = primary ? disjoint : [...BASE62].filter((c) => !INPUT_BYTES.includes(c)).join("");
    plans.set(site.id, { baseText, alphabet, primary });
    if (!primary) FALLBACK_SITES.push(site.id);
  }
}, 120_000);

afterAll(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});

/** The offsets (with the rep) at which `intro` splitting a fresh saved key shows a key character at `site`. */
async function shownOffsets(site: Site, intro: string): Promise<string[]> {
  const plan = plans.get(site.id)!;
  const shown: string[] = [];
  for (const at of OFFSETS) {
    for (let rep = 0; rep < REPS; rep += 1) {
      const key = freshKey(plan, rep === 0 ? Math.max(at, 1) : 0);
      const count = shownCount(await drive(site, split(key, at, intro), key), key, plan);
      if (count > 0) shown.push(`at=${at} rep=${rep} n=${count}`);
    }
  }
  return shown;
}

describe("r7 A1: a saved key split by a string-to-end introducer shows no key character", () => {
  it("the per-site plans: a fallback site is listed by id", () => {
    expect(plans.size, "every site has a plan").toBe(SITES.length);
    expect(FALLBACK_SITES.every((id) => SITES.some((site) => site.id === id)), `fallback sites: ${FALLBACK_SITES.join(",") || "none"}`).toBe(true);
    expect(FALLBACK_SITES, "every site uses the primary assertion (r8 P2-6)").toEqual([]);
  });
  for (const site of SITES) {
    describe(site.id, () => {
      it("control: the unsplit key shows no key character", async () => {
        const plan = plans.get(site.id)!;
        const shown: string[] = [];
        for (let rep = 0; rep < REPS; rep += 1) {
          const key = freshKey(plan, rep === 0 ? 16 : 0);
          const count = shownCount(await drive(site, `ab ${key} tail`, key), key, plan);
          if (count > 0) shown.push(`rep=${rep} n=${count}`);
        }
        expect(shown, `${site.id} unsplit (${plan.primary ? "primary" : "fallback"})`).toEqual([]);
      }, 120_000);
      it("control: the key split by ESC [ 31 m at offsets 0-31 shows no key character", async () => {
        const plan = plans.get(site.id)!;
        expect(await shownOffsets(site, CONTROL_SGR), `${site.id} ESC [ 31 m (${plan.primary ? "primary" : "fallback"})`).toEqual([]);
      }, 300_000);
      for (const [name, intro] of INTRODUCERS) {
        it(`${name} at offsets 0-31 shows no key character`, async () => {
          const plan = plans.get(site.id)!;
          expect(await shownOffsets(site, intro), `${site.id} ${name} (${plan.primary ? "primary" : "fallback"})`).toEqual([]);
        }, 300_000);
      }
    });
  }
});
