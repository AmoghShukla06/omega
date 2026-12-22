// r5 (fi-security ADDENDUM-4, R1/R2): a value split by a control or invisible character is not found by a
// whole-value mask, and a later step that deletes that character rejoins the value. The display order must be:
// normalise, then mask whole, then cut. Each site gets a value with \r, \n, \t, \x01, U+200B, U+00AD or U+202E inside.
// - C4a deploy-cron.ts serverText: a cron refusal message and a run response line.
// - C4b deploy-remote.ts: a failed teardown's reason and error code, text and --json output.
// - F1 deploy-region.ts wrongRegionMessage, and `omega deploy --control-plane` with a --token-file token and a project
//   (.env) secret.
// Values are synthetic. Each starts with a capital letter (Z, Y, X) that no filler or fixed text below holds.
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";
import { wrongRegionMessage } from "./deploy-region.js";
import { ownField } from "./own-fields.js";

const REGISTERED_NAME = "OMEGA_R5_INVISIBLE_API_KEY";
/** A registered value (credential-named environment variable). */
const REGISTERED = "Zq7mPx2KwL9rT4vNbH3yC8dS"; // gitleaks:allow -- fixture
/** The deploy token, read from --token-file: not registered. */
const TOKEN = "Yh3kWn8tRb5mQc2vLs9pFd4g"; // gitleaks:allow -- fixture
/** A project secret from the project's .env under a name that is not credential-named: not registered. */
const SECRET = "Xv8pGt3nKm6wRb2qHs5cJd9f"; // gitleaks:allow -- fixture
const SPLITTERS: ReadonlyArray<readonly [string, string]> = [
  ["CR", "\r"], ["LF", "\n"], ["TAB", "\t"], ["\\x01", "\u0001"], ["U+200B", "\u200b"], ["U+00AD", "\u00ad"], ["U+202E", "\u202e"],
  // adversarial r5 finding 1: an ESC or C1 introducer inside a value (a whole-sequence deletion must not eat the value's own characters)
  ["ESC", "\u001b"], ["U+009B", "\u009b"], ["U+0090", "\u0090"]
];
const OFFSETS = [1, 2, 5, 12];
/** BASE 2be5f942 already deletes C0 before it matches a remembered credential: those cases are controls. */
const control = (char: string): string => (/[\u0000-\u001f]/u.test(char) ? " (control)" : "");

/** Controls, invisible characters and their JSON escapes: what a reader or a later step may drop. */
const DROPPABLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]|\\[rntbf]|\\u(?:00[0-1][0-9a-fA-F]|007[fF]|00[89][0-9a-fA-F]|00[aA][dD]|20[0-6][0-9a-fA-F]|[fF][eE][fF][fF])/gu;

const roots: string[] = [];
afterEach(async () => {
  delete process.env[REGISTERED_NAME];
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function split(value: string, at: number, char: string): string {
  return `${value.slice(0, at)}${char}${value.slice(at)}`;
}

/** Filler without Z, Y or X. */
function filler(length: number): string {
  return "abcdefghij klmnop ".repeat(Math.ceil(length / 18) + 1).slice(0, Math.max(0, length));
}

/**
 * No start of `value` of 3+ characters appears in the output, and none (nor the value) appears once controls,
 * invisible characters and their JSON escapes are removed (no part that rejoins to it).
 */
function expectNoValue(printed: string, value: string, label: string): void {
  const out = roots.reduce((text, root) => text.split(root).join("<root>"), printed);
  const dropped = out.replace(DROPPABLE, "");
  for (let k = 3; k <= value.length; k += 1) {
    expect(out.includes(value.slice(0, k)), `${label}: output holds the value's first ${k} characters`).toBe(false);
    expect(dropped.includes(value.slice(0, k)), `${label}: output without invisible characters holds the value's first ${k} characters`).toBe(false);
  }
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

describe("C4a: deploy cron serverText, a registered value split by an invisible character", () => {
  async function cron(reply: Response, ...args: string[]) {
    const root = await tempRoot("omega-r5-cron-");
    const tokenFile = path.join(root, "token");
    await writeFile(tokenFile, `deployment-token-${randomUUID()}\n`, { mode: 0o600 });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => reply.clone());
    const f = capture();
    const code = await deployCommand(["cron", ...args, "--url", "http://127.0.0.1:9", "--token-file", tokenFile], f.io);
    return { code, text: [...f.out, ...f.err].join("\n") };
  }

  for (const [name, char] of SPLITTERS) {
    for (const at of OFFSETS) {
      it(`refusal message: ${name} after ${at} character(s) of the value shows no part of it`, async () => {
        process.env[REGISTERED_NAME] = REGISTERED;
        const message = `${filler(120)}${split(REGISTERED, at, char)} rest of the refusal`;
        const result = await cron(json({ error: { code: "invalid_cron", message } }, 400), "run", "cron_a");
        expect(result.code).toBe(1);
        expect(result.text).toContain(filler(100));
        expectNoValue(result.text, REGISTERED, `C4a refusal ${name} at=${at}`);
      });

      it(`run response line: ${name} after ${at} character(s) of the value shows no part of it`, async () => {
        process.env[REGISTERED_NAME] = REGISTERED;
        const id = `run_${filler(60)}${split(REGISTERED, at, char)}tail`;
        const result = await cron(json({ id, threadId: "thread_a", status: "running" }, 202), "run", "cron_a");
        expect(result.code).toBe(0);
        expect(result.text).toContain(`Started run run_${filler(40)}`);
        expectNoValue(result.text, REGISTERED, `C4a response line ${name} at=${at}`);
      });
    }
  }
});

describe("C4b: deploy teardown, a failed deletion's reason and error code with a split registered value", () => {
  const BASE = "https://deploy.example/omega";
  const COLLECTION = `${BASE}/workspace/deployments`;
  const ENDPOINT = `${COLLECTION}/dep-r5`;
  const IDENTITY = { id: "dep-r5", name: "r5-agent" };

  async function teardown(reason: string, errorCode: string, jsonMode: boolean): Promise<string> {
    const root = await tempRoot("omega-r5-teardown-");
    const credential = path.join(root, "control.token");
    await writeFile(credential, `control-${randomUUID()}`, { mode: 0o600 });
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
        ...IDENTITY, revision: 7, status: "live", liveRevision: 7, url: "https://served.example/r5", studioUrl: "https://studio.example/r5",
        message: "live", urlReach: "network", urlNote: "reachable",
        observe: { projectName: "r5", projectId: "project-7", captureContent: false, link: "linked" },
        deletion: { id: "op-r5", kind: "delete", status: "failed", idempotencyKey: key, error: reason, errorCode }
      }, 200);
    });
    const f = capture();
    const code = await deployCommand(["teardown", "--project", root, "--control-plane", BASE, "--token-file", credential,
      "--name", IDENTITY.name, "--yes", ...(jsonMode ? ["--json"] : [])], f.io);
    expect(code).toBe(1);
    return [...f.out, ...f.err].join("\n");
  }

  for (const jsonMode of [false, true]) {
    for (const [name, char] of SPLITTERS) {
      for (const at of OFFSETS) {
        it(`${jsonMode ? "JSON" : "text"}: reason with ${name} after ${at} character(s) of the value shows no part of it`, async () => {
          process.env[REGISTERED_NAME] = REGISTERED;
          const text = await teardown(`${filler(80)}${split(REGISTERED, at, char)} rest of the reason`, "delete_failed", jsonMode);
          expect(text).toContain(filler(60));
          expectNoValue(text, REGISTERED, `C4b reason ${name} at=${at}`);
        });

        it(`${jsonMode ? "JSON" : "text"}: error code with ${name} after ${at} character(s) of the value shows no part of it`, async () => {
          process.env[REGISTERED_NAME] = REGISTERED;
          const text = await teardown("Deletion could not finish.", `code_${filler(30)}${split(REGISTERED, at, char)}_rest`, jsonMode);
          expect(text).toContain(filler(20));
          expectNoValue(text, REGISTERED, `C4b error code ${name} at=${at}`);
        });
      }
    }
  }
});

describe("F1: the bundle_invalid refusal with a split remembered credential", () => {
  const HEAD = "langgraph.json key graphs.agent is not accepted: ";
  const REFUSED = "The control plane refused the bundle (400, bundle_invalid): ";

  for (const [name, char] of SPLITTERS) {
    for (const at of OFFSETS) {
      it(`wrongRegionMessage: the deploy token with ${name} after ${at} character(s) shows no part of it${control(char)}`, () => {
        const message = `${HEAD}${filler(100)}${split(TOKEN, at, char)} rest of the refusal`;
        const out = wrongRegionMessage({ error: { code: "bundle_invalid", message } }, TOKEN) ?? "";
        expect(out).toContain(`${REFUSED}${HEAD}`);
        expectNoValue(out, TOKEN, `F1 token ${name} at=${at}`);
      });

      it(`wrongRegionMessage: a registered value with ${name} after ${at} character(s) shows no part of it`, () => {
        process.env[REGISTERED_NAME] = REGISTERED;
        const message = `${HEAD}${filler(100)}${split(REGISTERED, at, char)} rest of the refusal`;
        const out = wrongRegionMessage({ error: { code: "bundle_invalid", message } }, TOKEN) ?? "";
        expect(out).toContain(`${REFUSED}${HEAD}`);
        expectNoValue(out, REGISTERED, `F1 registered ${name} at=${at}`);
      });
    }
  }

  async function deployRefused(message: string): Promise<{ code: number; text: string }> {
    const root = await tempRoot("omega-r5-bundle-");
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

  for (const [label, value] of [["the --token-file token", TOKEN], ["a project secret from .env", SECRET]] as const) {
    for (const [name, char] of SPLITTERS) {
      for (const at of OFFSETS) {
        it(`omega deploy --control-plane: ${label} with ${name} after ${at} character(s) shows no part of it${control(char)}`, async () => {
          const result = await deployRefused(`${HEAD}${filler(100)}${split(value, at, char)} rest of the refusal`);
          expect(result.code).toBe(1);
          expect(result.text).toContain(`${REFUSED}${HEAD}`);
          expectNoValue(result.text, value, `F1 deploy ${label} ${name} at=${at}`);
        });
      }
    }
  }
});
