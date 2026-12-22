// r6 item 1: a trailing partial escape (ESC, ESC [, ESC [ with parameters and no final byte, a lone C1 CSI)
// at the very end of UNCAPPED server text leaves no raw control character in what the CLI prints. The trailing
// partial CSI is kept only for connect/token-error-body.ts's capped cut-tail drop (its own control test is
// connect/token-error-body-trailing-escape-r6.test.ts); every other displayText caller deletes it.
// - C4a deploy-cron.ts serverText: a cron refusal message and a run response line (the Thread line ends with the text).
// - C4b deploy-remote.ts: a failed teardown's reason and error code, text and --json output (parsed string fields too).
// - F1 deploy-region.ts wrongRegionMessage (bundle_invalid and wrong_region), and `omega deploy --control-plane` with a
//   --token-file token and a project (.env) secret.
// - display-cut.ts displayText itself, with and without max.
// Each tail follows a registered value, a remembered value (token or project secret) and ordinary text.
// Values are synthetic. Each starts with a capital letter (Z, Y, X) that no filler or literal text below holds.
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";
import { wrongRegionMessage } from "./deploy-region.js";
import { displayText } from "./display-cut.js";
import { ownField } from "./own-fields.js";

const REGISTERED_NAME = "OMEGA_R6_TRAILING_ESCAPE_API_KEY";
/** A registered value (credential-named environment variable). */
const REGISTERED = "Zq7mPx2KwL9rT4vNbH3yC8dS"; // gitleaks:allow -- fixture
/** The deploy token, read from --token-file: not registered. */
const TOKEN = "Yh3kWn8tRb5mQc2vLs9pFd4g"; // gitleaks:allow -- fixture
/** A project secret from the project's .env under a name that is not credential-named: not registered. */
const SECRET = "Xv8pGt3nKm6wRb2qHs5cJd9f"; // gitleaks:allow -- fixture

/** Unfinished escapes at the very end of the text. */
const TAILS: ReadonlyArray<readonly [string, string]> = [
  ["ESC", "\u001b"], ["ESC [", "\u001b["], ["ESC [ 3 1", "\u001b[31"], ["ESC [ 1 ; 3", "\u001b[1;3"], ["U+009B", "\u009b"], ["U+009B 3", "\u009b3"]
];

/** A raw C0 control but tab and newline, DEL or C1: none may reach the terminal or a parsed JSON field. */
const RAW_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u;

const roots: string[] = [];
afterEach(async () => {
  delete process.env[REGISTERED_NAME];
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** Filler without Z, Y or X. */
function filler(length: number): string {
  return "abcdefghij klmnop ".repeat(Math.ceil(length / 18) + 1).slice(0, Math.max(0, length));
}

function visible(text: string): string {
  return JSON.stringify(text);
}

/** No raw control character, and no start of `value` of 3+ characters (temporary roots left out). */
function expectClean(printed: string, value: string | undefined, label: string): void {
  const out = roots.reduce((text, root) => text.split(root).join("<root>"), printed);
  expect(RAW_CONTROL.test(out), `${label}: output holds a raw control character: ${visible(out.slice(-120))}`).toBe(false);
  if (value === undefined) return;
  expect(out.includes(value), `${label}: output holds the value`).toBe(false);
  for (let k = 3; k <= value.length; k += 1) {
    expect(out.includes(value.slice(0, k)), `${label}: output holds the value's first ${k} characters`).toBe(false);
  }
}

/** Every string (keys included) of a parsed JSON document. */
function jsonStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(jsonStrings);
  if (value !== null && typeof value === "object") return Object.entries(value).flatMap(([key, item]) => [key, ...jsonStrings(item)]);
  return [];
}

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} as NodeJS.ProcessEnv } };
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

async function tempRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

/** What goes right before the tail: a registered value, the remembered token, or ordinary text. */
type Before = "registered" | "token" | "ordinary";
const BEFORE: readonly Before[] = ["registered", "token", "ordinary"];
function before(kind: Before): { readonly text: string; readonly value: string | undefined } {
  if (kind === "registered") {
    process.env[REGISTERED_NAME] = REGISTERED;
    return { text: REGISTERED, value: REGISTERED };
  }
  return kind === "token" ? { text: TOKEN, value: TOKEN } : { text: "plain words", value: undefined };
}

describe("displayText: a trailing partial escape in uncapped text is deleted", () => {
  for (const [name, tail] of TAILS) {
    for (const kind of ["remembered", "ordinary"] as const) {
      for (const max of [undefined, 500] as const) {
        it(`${name} after ${kind} text, max ${max ?? "none"}: no raw control character and no part of the value`, () => {
          const text = kind === "remembered" ? `Missing run ${TOKEN}${tail}` : `Missing run plain words${tail}`;
          const out = displayText(text, { remembered: [TOKEN], ...(max === undefined ? {} : { max, suffix: "…" }) });
          expect(out.startsWith("Missing run ")).toBe(true);
          expectClean(out, kind === "remembered" ? TOKEN : undefined, `displayText ${name} ${kind} max=${max ?? "none"}`);
        });
      }
    }
  }
});

describe("C4a: deploy cron serverText, a trailing partial escape", () => {
  async function cron(reply: Response, ...args: string[]) {
    const root = await tempRoot("omega-r6-cron-");
    const tokenFile = path.join(root, "token");
    await writeFile(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => reply.clone());
    const f = capture();
    const code = await deployCommand(["cron", ...args, "--url", "http://127.0.0.1:9", "--token-file", tokenFile], f.io);
    return { code, text: [...f.out, ...f.err].join("\n") };
  }

  for (const [name, tail] of TAILS) {
    for (const kind of BEFORE) {
      it(`refusal message ending in ${name} after ${kind} text: no raw control character and no part of the value`, async () => {
        const { text, value } = before(kind);
        const result = await cron(json({ error: { code: "invalid_cron", message: `${filler(40)}${text}${tail}` } }, 400), "run", "cron_a");
        expect(result.code).toBe(1);
        expect(result.text).toContain(filler(30));
        expectClean(result.text, value, `C4a refusal ${name} ${kind}`);
      });

      it(`run response Thread line ending in ${name} after ${kind} text: no raw control character and no part of the value`, async () => {
        const { text, value } = before(kind);
        const result = await cron(json({ id: "run_a", threadId: `thread_${text}${tail}`, status: "running" }, 202), "run", "cron_a");
        expect(result.code).toBe(0);
        expect(result.text).toContain("Started run run_a");
        expect(result.text).toContain("Thread");
        expectClean(result.text, value, `C4a Thread line ${name} ${kind}`);
      });
    }
  }
});

describe("C4b: deploy teardown, a failed deletion's reason and error code ending in a partial escape", () => {
  const BASE = "https://deploy.example/omega";
  const COLLECTION = `${BASE}/workspace/deployments`;
  const ENDPOINT = `${COLLECTION}/dep-r6`;
  const IDENTITY = { id: "dep-r6", name: "r6-agent" };

  async function teardown(reason: string, errorCode: string, jsonMode: boolean): Promise<{ text: string; strings: string[] }> {
    const root = await tempRoot("omega-r6-teardown-");
    const credential = path.join(root, "control.token");
    await writeFile(credential, TOKEN, { mode: 0o600 });
    let key: string | null = null;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const method = ownField(init ?? {}, "method");
      if (String(input) === COLLECTION && method === "GET") return json({ deployments: [IDENTITY] }, 200);
      if (String(input) !== ENDPOINT) throw new Error("UNEXPECTED_FIXTURE_ROUTE");
      if (method === "DELETE") {
        key = new Headers(ownField(init ?? {}, "headers")).get("idempotency-key");
        return json({ error: "unavailable" }, 503);
      }
      return json({
        ...IDENTITY, revision: 7, status: "live", liveRevision: 7, url: "https://served.example/r6", studioUrl: "https://studio.example/r6",
        message: "live", urlReach: "network", urlNote: "reachable",
        observe: { projectName: "r6", projectId: "project-7", captureContent: false, link: "linked" },
        deletion: { id: "op-r6", kind: "delete", status: "failed", idempotencyKey: key, error: reason, errorCode }
      }, 200);
    });
    const f = capture();
    const code = await deployCommand(["teardown", "--project", root, "--control-plane", BASE, "--token-file", credential,
      "--name", IDENTITY.name, "--yes", ...(jsonMode ? ["--json"] : [])], f.io);
    expect(code).toBe(1);
    const strings = jsonMode ? jsonStrings(JSON.parse(f.out.join("\n"))) : [];
    return { text: [...f.out, ...f.err].join("\n"), strings };
  }

  for (const jsonMode of [false, true]) {
    for (const [name, tail] of TAILS) {
      for (const kind of BEFORE) {
        it(`${jsonMode ? "JSON" : "text"}: reason ending in ${name} after ${kind} text: no raw control character and no part of the value`, async () => {
          const { text, value } = before(kind);
          const result = await teardown(`${filler(40)}${text}${tail}`, "delete_failed", jsonMode);
          expect(result.text).toContain(filler(30));
          expectClean(result.text, value, `C4b reason ${name} ${kind} printed`);
          if (jsonMode) {
            expect(result.strings.some((item) => item.includes(filler(30)))).toBe(true);
            for (const item of result.strings) expectClean(item, value, `C4b reason ${name} ${kind} parsed field`);
          }
        });

        it(`${jsonMode ? "JSON" : "text"}: error code ending in ${name} after ${kind} text: no raw control character and no part of the value`, async () => {
          const { text, value } = before(kind);
          const result = await teardown("Deletion could not finish.", `code_${filler(20)}${text}${tail}`, jsonMode);
          expect(result.text).toContain(filler(10));
          expectClean(result.text, value, `C4b error code ${name} ${kind} printed`);
          if (jsonMode) {
            expect(result.strings.some((item) => item.includes(`code_${filler(10)}`))).toBe(true);
            for (const item of result.strings) expectClean(item, value, `C4b error code ${name} ${kind} parsed field`);
          }
        });
      }
    }
  }
});

describe("F1: bundle_invalid and wrong_region refusals ending in a partial escape", () => {
  const HEAD = "langgraph.json key graphs.agent is not accepted: ";
  const REFUSED = "The control plane refused the bundle (400, bundle_invalid): ";

  for (const [name, tail] of TAILS) {
    for (const kind of [...BEFORE, "secret"] as const) {
      const pick = (): { text: string; value: string | undefined } => kind === "secret" ? { text: SECRET, value: SECRET } : before(kind);

      it(`wrongRegionMessage bundle_invalid ending in ${name} after ${kind} text: no raw control character and no part of the value`, () => {
        const { text, value } = pick();
        const out = wrongRegionMessage({ error: { code: "bundle_invalid", message: `${HEAD}${filler(40)}${text}${tail}` } }, TOKEN, [SECRET]) ?? "";
        expect(out).toContain(`${REFUSED}${HEAD}`);
        expectClean(out, value, `F1 bundle_invalid ${name} ${kind}`);
      });

      it(`wrongRegionMessage wrong_region ending in ${name} after ${kind} text: no raw control character and no part of the value`, () => {
        const { text, value } = pick();
        for (const detail of [undefined, { requestedRegion: "eu", endpoint: "https://eu.deploy.example" }]) {
          const body = { error: { code: "wrong_region", message: `Wrong region ${filler(20)}${text}${tail}`, ...(detail === undefined ? {} : { detail }) } };
          const out = wrongRegionMessage(body, TOKEN, [SECRET]) ?? "";
          expect(out).toContain("Wrong region ");
          expectClean(out, value, `F1 wrong_region ${name} ${kind} detail=${detail === undefined ? "none" : "endpoint"}`);
        }
      });
    }
  }

  async function deployRefused(message: string): Promise<{ code: number; text: string }> {
    const root = await tempRoot("omega-r6-bundle-");
    const dir = path.join(root, "project");
    await mkdir(dir);
    await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "walk", private: true, type: "module" }));
    await writeFile(path.join(dir, "langgraph.json"), JSON.stringify({ graphs: { agent: "./agent.mjs:graph" }, env: ".env" }));
    await writeFile(path.join(dir, "agent.mjs"), "export const graph = {};\n");
    await writeFile(path.join(dir, ".env"), `LOG_TAIL=${SECRET}\n`);
    const tokenFile = path.join(root, "management");
    await writeFile(tokenFile, TOKEN, { mode: 0o600 });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) =>
      init?.method === "POST" ? json({ error: { code: "bundle_invalid", message } }, 400)
        : json({ id: "dep_1", name: "walk", revision: 1, status: "live", url: "https://served.example", studioUrl: null, message: null }, 200));
    const f = capture();
    const code = await deployCommand(["--project", dir, "--control-plane", "https://deploy.example", "--token-file", tokenFile, "--name", "walk"], f.io);
    return { code, text: [...f.out, ...f.err].join("\n") };
  }

  for (const [name, tail] of TAILS) {
    for (const [label, text, value] of [["the --token-file token", TOKEN, TOKEN], ["a project secret from .env", SECRET, SECRET], ["ordinary text", "plain words", undefined]] as const) {
      it(`omega deploy --control-plane: refusal ending in ${name} after ${label}: no raw control character and no part of the value`, async () => {
        const result = await deployRefused(`${HEAD}${filler(40)}${text}${tail}`);
        expect(result.code).toBe(1);
        expect(result.text).toContain(`${REFUSED}${HEAD}`);
        expectClean(result.text, value, `F1 deploy ${label} ${name}`);
      });
    }
  }
});
