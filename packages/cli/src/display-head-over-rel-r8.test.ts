// r8 items 1-4 (lens r7 P2-1..P2-4): four display paths where 0f2948fc showed text that REL 2be5f942 hid.
// The rule: at every display site HEAD hides at least what REL hides.
// - P2-1 C4a deploy-cron serverText (refusal message, run line) and C4b deploy-remote teardown reason and errorCode
//   (text and --json): a remembered credential (a project secret) holding a tab, LF, CR or CRLF (a PEM-like or
//   JSON-like value) that the server echoes as it is. The invocation's redactor matches the exact value, so it must
//   run on the RAW text, before displayText deletes the breaks.
// - P2-2 os-command inlineText (`omega os status`, a plane name the daemon lists): a registered value holding a space, echoed with a tab
//   or LF in its place; terminalSafeSingleLine turns that into a space, so the text is masked again after it.
// - P2-3 framework-command receipt summary: in display-framework-summary-r8.test.ts (it mocks the core receipt reader).
// - P2-4 connect/token-error-body.ts screenedTokenErrorText: a request value (secretValues) holding a character the
//   display normalisation deletes (U+034F, U+2028, U+115F), echoed as it is, is withheld.
// Values are synthetic, drawn per case from crypto.randomBytes over [A-Z0-9]; the fixture text is lower case. The
// assertion counts 6-character pieces of the value (breaks and the deleted character left out) in the output with
// whitespace and controls removed; messages hold ids and counts only, no value and no output text.
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { screenedTokenErrorText } from "./connect/token-error-body.js";
import { parseDeployArgs, type DeployCommandIo } from "./deploy-command.js";
import { createDeployOutputRedactor } from "./deploy-connection-output.js";
import { deployCronCommand } from "./deploy-cron.js";
import { wrongRegionMessage } from "./deploy-region.js";
import { deployRemoteCommand } from "./deploy-remote.js";
import { osCommand, type OsCommandIo } from "./os-command.js";

const REPS = 3;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const PIECE = 6;
/** Whitespace, C0, DEL, C1 and the invisible characters the inputs use: left out of the output before counting. */
const DROPPED = /[\s\u0000-\u001f\u007f-\u009f\u034f\u115f\u2028]/gu;

/** `length` characters drawn uniformly from ALPHABET (rejection sampling over crypto.randomBytes). */
function draw(length: number): string {
  let out = "";
  const limit = 256 - (256 % ALPHABET.length);
  while (out.length < length) for (const byte of randomBytes(64)) if (byte < limit && out.length < length) out += ALPHABET[byte % ALPHABET.length];
  return out;
}

/** The PIECE-character pieces of `compact` that `output` shows once whitespace and controls are left out of both. */
function shownPieces(output: string, compact: string): number {
  const clean = output.replace(DROPPED, "");
  let count = 0;
  for (let i = 0; i + PIECE <= compact.length; i += 1) if (clean.includes(compact.slice(i, i + PIECE))) count += 1;
  return count;
}

const roots: string[] = [];
const realFetch = globalThis.fetch;
const REGISTERED_NAME = "OMEGA_R8_SPACE_API_KEY";
afterEach(async () => {
  globalThis.fetch = realFetch;
  delete process.env[REGISTERED_NAME];
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function capture(): { out: string[]; io: DeployCommandIo } {
  const out: string[] = [];
  return { out, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { out.push(line); }, env: {} } };
}

/** A lower-case fixture token: it adds no character of ALPHABET to any output. */
const fixtureToken = (): string => `tok${randomBytes(24).toString("hex").replace(/[0-9]/gu, "x")}`;

// ---------------------------------------------------------------------------------------------------------------
// P2-1: a remembered credential holding breaks, echoed by the server.

const BREAKS: ReadonlyArray<readonly [string, string]> = [["LF", "\n"], ["TAB", "\t"], ["CR", "\r"], ["CRLF", "\r\n"]];

/** A PEM-like or JSON-like secret: three 16-character parts joined by `brk`; its compact form leaves the breaks out. */
function brokenSecret(brk: string, shape: "pem" | "json"): { readonly value: string; readonly compact: string } {
  const parts = [draw(16), draw(16), draw(16)];
  const value = shape === "pem" ? parts.join(brk) : `{"k":"${parts[0]}",${brk}"p":"${parts[1]}${brk}${parts[2]}"}`;
  return { value, compact: parts.join("") };
}

/** deploy cron run against a server answering `reply`, with `secret` remembered as a project secret is. */
async function cron(reply: Response, secret: string): Promise<string> {
  const root = await tempRoot("omega-r8-cron-");
  const tokenFile = path.join(root, "token");
  await writeFile(tokenFile, `${fixtureToken()}\n`, { mode: 0o600 });
  globalThis.fetch = (async () => reply.clone()) as typeof fetch;
  const output = createDeployOutputRedactor();
  output.remember(secret);
  const f = capture();
  try {
    await deployCronCommand(["run", "cron_a", "--url", "http://127.0.0.1:9", "--token-file", tokenFile], f.io, output);
  } catch (error) {
    f.out.push(output.text(error instanceof Error ? error.message : String(error))); // deploy-command.ts's catch prints it so
  }
  return f.out.join("\n");
}

/** deploy teardown whose DELETE fails with `reason` and `errorCode`, with `secret` remembered as a project secret is. */
async function teardown(reason: string, errorCode: string, jsonMode: boolean, secret: string): Promise<string> {
  const BASE = "https://deploy.example/omega", COLLECTION = `${BASE}/workspace/deployments`, ENDPOINT = `${COLLECTION}/dep-r8`;
  const IDENTITY = { id: "dep-r8", name: "r8-agent" };
  const root = await tempRoot("omega-r8-teardown-");
  const credential = path.join(root, "control.token");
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
      ...IDENTITY, revision: 7, status: "live", liveRevision: 7, url: "https://served.example/r8", studioUrl: "https://studio.example/r8",
      message: "live", urlReach: "network", urlNote: "reachable",
      observe: { projectName: "r8", projectId: "project-7", captureContent: false, link: "linked" },
      deletion: { id: "op-r8", kind: "delete", status: "failed", idempotencyKey: key, error: reason, errorCode }
    }, 200);
  }) as typeof fetch;
  const output = createDeployOutputRedactor();
  output.remember(secret);
  const f = capture();
  const parsed = parseDeployArgs(["teardown", "--project", root, "--control-plane", BASE, "--token-file", credential, "--name", IDENTITY.name, "--yes", ...(jsonMode ? ["--json"] : [])], root, {});
  try {
    await deployRemoteCommand(parsed, f.io, output);
  } catch (error) {
    f.out.push(output.text(error instanceof Error ? error.message : String(error)));
  }
  return f.out.join("\n").split(root).join("<root>");
}

type DeploySite = { readonly id: string; readonly run: (text: string, secret: string) => Promise<string> };
const DEPLOY_SITES: readonly DeploySite[] = [
  { id: "C4a-refusal", run: (text, secret) => cron(json({ error: { code: "invalid_cron", message: text } }, 400), secret) },
  { id: "C4a-runline", run: (text, secret) => cron(json({ id: text, threadId: "thread_a", status: "running" }, 202), secret) },
  { id: "C4b-reason-text", run: (text, secret) => teardown(text, "delete_failed", false, secret) },
  { id: "C4b-reason-json", run: (text, secret) => teardown(text, "delete_failed", true, secret) },
  { id: "C4b-code-text", run: (text, secret) => teardown("deletion could not finish.", text, false, secret) },
  { id: "C4b-code-json", run: (text, secret) => teardown("deletion could not finish.", text, true, secret) },
  // Census controls: F1 passes the invocation's values as `remembered` (deploy-region.ts:40, :43), so they pass at 0f2948fc too.
  { id: "F1-bundle-invalid", run: async (text, secret) => wrongRegionMessage({ error: { code: "bundle_invalid", message: text } }, fixtureToken(), [secret]) ?? "" },
  { id: "F1-wrong-region", run: async (text, secret) => wrongRegionMessage({ error: { code: "wrong_region", message: text, detail: { requestedRegion: "eu", endpoint: "https://eu.example" } } }, fixtureToken(), [secret]) ?? "" }
];

describe("r8 P2-1: a remembered credential holding a tab, LF or CR, echoed by the server, shows no piece of itself", () => {
  for (const site of DEPLOY_SITES) {
    it(`${site.id}: control, the remembered credential without breaks`, async () => {
      const shown: string[] = [];
      for (let rep = 0; rep < REPS; rep += 1) {
        const value = draw(48);
        const n = shownPieces(await site.run(`ab ${value} tail`, value), value);
        if (n > 0) shown.push(`rep=${rep} n=${n}`);
      }
      expect(shown, `${site.id} unbroken`).toEqual([]);
    }, 60_000);
    for (const shape of ["pem", "json"] as const) {
      for (const [name, brk] of BREAKS) {
        it(`${site.id}: a ${shape}-like credential split by ${name}`, async () => {
          const shown: string[] = [];
          for (let rep = 0; rep < REPS; rep += 1) {
            const secret = brokenSecret(brk, shape);
            const n = shownPieces(await site.run(`ab ${secret.value} tail`, secret.value), secret.compact);
            if (n > 0) shown.push(`rep=${rep} n=${n}`);
          }
          expect(shown, `${site.id} ${shape} ${name}`).toEqual([]);
        }, 60_000);
      }
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------
// P2-2: os-command inlineText, a registered value with a space echoed with a tab or LF in its place.

/** `omega os status` whose daemon lists one wired plane named `plane` (the human lines go through inlineText). */
async function osStatusPlane(plane: string): Promise<string> {
  let out = "";
  const write = (chunk: string | Uint8Array) => ((out += chunk.toString()), true);
  const io: OsCommandIo = {
    stdout: { write }, stderr: { write }, env: {},
    fetch: (async () => new Response(JSON.stringify({ registeredCount: 1, totalPlanes: 1, planes: [{ plane, registered: true }] }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch
  };
  await osCommand(["status", "--url", "http://127.0.0.1:7788"], io);
  return out;
}

describe("r8 P2-2: os-command inlineText, a registered value holding a space, echoed with a tab or LF for it", () => {
  for (const [name, brk] of [["space (control)", " "], ["TAB", "\t"], ["LF", "\n"], ["CRLF", "\r\n"]] as const) {
    it(`${name} in place of the space shows no piece of the value`, async () => {
      const shown: string[] = [];
      for (let rep = 0; rep < REPS; rep += 1) {
        const a = draw(10), b = draw(10);
        process.env[REGISTERED_NAME] = `${a} ${b}`;
        const out = await osStatusPlane(`the plane ${a}${brk}${b} more`);
        const n = shownPieces(out, `${a}${b}`) + shownPieces(out, a) + shownPieces(out, b);
        if (n > 0) shown.push(`rep=${rep} n=${n}`);
      }
      expect(shown, `os-command ${name}`).toEqual([]);
    }, 60_000);
  }
});

// ---------------------------------------------------------------------------------------------------------------
// P2-4: S1, a request value holding a character the display normalisation deletes.

describe("r8 P2-4: screenedTokenErrorText withholds a request value holding a character the normalisation deletes", () => {
  for (const [name, char] of [["none (control)", ""], ["U+034F", "\u034f"], ["U+2028", "\u2028"], ["U+115F", "\u115f"]] as const) {
    for (const [where, body] of [["short body", (v: string) => `error: invalid_grant ${v} end`], ["long body", (v: string) => `${"the server refused this request ".repeat(30)}${v} ${"and more words ".repeat(40)}`]] as const) {
      it(`${name}, ${where}: no piece of the value is shown`, async () => {
        const shown: string[] = [];
        for (let rep = 0; rep < REPS; rep += 1) {
          const a = draw(12), b = draw(12);
          const value = `${a}${char}${b}`;
          const out = await screenedTokenErrorText(new Response(body(value), { status: 400 }), [value], 500);
          const n = shownPieces(out, `${a}${b}`);
          if (n > 0) shown.push(`rep=${rep} n=${n}`);
        }
        expect(shown, `S1 ${name} ${where}`).toEqual([]);
      }, 60_000);
    }
  }
});
