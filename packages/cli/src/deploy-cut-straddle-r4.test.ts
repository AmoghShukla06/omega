// r4 (fi-security addendum 3, C4 and F1): a display cut of server text that ends inside a value leaves the value's
// start with nothing after it, and a whole-value match later on cannot find it. The text is masked whole before the cut.
// - C4a deploy-cron.ts serverText: a cron refusal message and a run response line, cut at 500 characters.
// - C4b deploy-remote.ts: a failed teardown's reason (cut at 512) and error code (cut at 128).
// - F1 deploy-region.ts wrongRegionMessage: the bundle_invalid refusal, cut at 1000, with the invocation's own token
//   (--token-file) or a project secret (.env, a name that is not credential-named) straddling the cut. Neither is a
//   registered value, so only the invocation's remembered credentials can protect them.
// Values are synthetic. Each starts with a capital letter (Z, Y, X) that no filler or fixed text below holds, so every
// start of the value, down to one character, is asserted absent.
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";
import { wrongRegionMessage } from "./deploy-region.js";
import { ownField } from "./own-fields.js";

const REGISTERED_NAME = "OMEGA_R4_STRADDLE_API_KEY";
/** A registered value (credential-named environment variable). */
const REGISTERED = "Zq7mPx2KwL9rT4vNbH3yC8dS";
/** The deploy token, read from --token-file: not registered. */
const TOKEN = "Yh3kWn8tRb5mQc2vLs9pFd4g"; // gitleaks:allow -- fixture
/** A project secret from the project's .env under a name that is not credential-named: not registered. */
const SECRET = "Xv8pGt3nKm6wRb2qHs5cJd9f"; // gitleaks:allow -- fixture
const OFFSETS = [1, 2, 3, 5, 8, 16];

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

/** No start of `value`, down to a single character, appears in `out` (the temporary directories' random names, which a printed command can hold, left out). */
function expectNoStart(printed: string, value: string, label: string): void {
  const out = roots.reduce((text, root) => text.split(root).join("<root>"), printed);
  for (let k = 1; k <= value.length; k += 1) {
    expect(out.includes(value.slice(0, k)), `${label}: output holds the value's first ${k} character(s)`).toBe(false);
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

describe("C4a: deploy cron, server text cut at 500 characters", () => {
  const CUT = 500;
  async function cron(reply: Response, ...args: string[]) {
    const root = await tempRoot("omega-r4-cron-");
    const tokenFile = path.join(root, "token");
    await writeFile(tokenFile, `deployment-token-${randomUUID()}\n`, { mode: 0o600 });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => reply.clone());
    const f = capture();
    const code = await deployCommand(["cron", ...args, "--url", "http://127.0.0.1:9", "--token-file", tokenFile], f.io);
    return { code, text: [...f.out, ...f.err].join("\n") };
  }

  for (const before of OFFSETS) {
    it(`a refusal message with a registered value ${before} character(s) before the cut shows none of it`, async () => {
      process.env[REGISTERED_NAME] = REGISTERED;
      const message = `${filler(CUT - before)}${REGISTERED} rest of the refusal`;
      expect(message.indexOf(REGISTERED)).toBe(CUT - before);
      const result = await cron(json({ error: { code: "invalid_cron", message } }, 400), "run", "cron_a");
      expect(result.code).toBe(1);
      expect(result.text).toContain(filler(CUT - before).slice(0, 200));
      expectNoStart(result.text, REGISTERED, `C4a refusal before=${before}`);
    });

    it(`a run response line with a registered value ${before} character(s) before the cut shows none of it`, async () => {
      process.env[REGISTERED_NAME] = REGISTERED;
      const lead = "Started run ";
      const id = `${filler(CUT - before - lead.length)}${REGISTERED}tail`;
      const result = await cron(json({ id, threadId: "thread_a", status: "running" }, 202), "run", "cron_a");
      expect(result.code).toBe(0);
      expect(result.text).toContain(`${lead}${filler(100)}`);
      expectNoStart(result.text, REGISTERED, `C4a response line before=${before}`);
    });
  }
});

describe("C4b: deploy teardown, a failed deletion's reason cut at 512 and error code at 128", () => {
  const BASE = "https://deploy.example/omega";
  const COLLECTION = `${BASE}/workspace/deployments`;
  const ENDPOINT = `${COLLECTION}/dep-r4`;
  const IDENTITY = { id: "dep-r4", name: "r4-agent" };

  async function teardown(reason: string, errorCode: string, jsonMode: boolean): Promise<string> {
    const root = await tempRoot("omega-r4-teardown-");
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
        ...IDENTITY, revision: 7, status: "live", liveRevision: 7, url: "https://served.example/r4", studioUrl: "https://studio.example/r4",
        message: "live", urlReach: "network", urlNote: "reachable",
        observe: { projectName: "r4", projectId: "project-7", captureContent: false, link: "linked" },
        deletion: { id: "op-r4", kind: "delete", status: "failed", idempotencyKey: key, error: reason, errorCode }
      }, 200);
    });
    const f = capture();
    const code = await deployCommand(["teardown", "--project", root, "--control-plane", BASE, "--token-file", credential,
      "--name", IDENTITY.name, "--yes", ...(jsonMode ? ["--json"] : [])], f.io);
    expect(code).toBe(1);
    return [...f.out, ...f.err].join("\n");
  }

  for (const jsonMode of [false, true]) {
    for (const before of OFFSETS) {
      it(`${jsonMode ? "JSON" : "text"}: a registered value ${before} character(s) before the reason's cut (512) shows none of it`, async () => {
        process.env[REGISTERED_NAME] = REGISTERED;
        const reason = `${filler(512 - before)}${REGISTERED} rest of the reason`;
        const text = await teardown(reason, "delete_failed", jsonMode);
        expect(text).toContain(filler(200));
        expectNoStart(text, REGISTERED, `C4b reason before=${before}`);
      });

      it(`${jsonMode ? "JSON" : "text"}: a registered value ${before} character(s) before the error code's cut (128) shows none of it`, async () => {
        process.env[REGISTERED_NAME] = REGISTERED;
        const errorCode = `${filler(128 - before)}${REGISTERED}_rest`;
        const text = await teardown("Deletion could not finish.", errorCode, jsonMode);
        expect(text).toContain(filler(60));
        expectNoStart(text, REGISTERED, `C4b error code before=${before}`);
      });
    }
  }
});

describe("F1: the bundle_invalid refusal cut at 1000 characters, with the invocation's remembered credentials", () => {
  const CUT = 1000;
  const HEAD = "langgraph.json key graphs.agent is not accepted: ";
  const REFUSED = "The control plane refused the bundle (400, bundle_invalid): ";

  for (const before of OFFSETS) {
    it(`wrongRegionMessage: the deploy token ${before} character(s) before the cut shows none of it`, () => {
      const message = `${HEAD}${filler(CUT - before - HEAD.length)}${TOKEN} rest of the refusal`;
      expect(message.indexOf(TOKEN)).toBe(CUT - before);
      const out = wrongRegionMessage({ error: { code: "bundle_invalid", message } }, TOKEN) ?? "";
      expect(out).toContain(`${REFUSED}${HEAD}`);
      expectNoStart(out, TOKEN, `F1 token before=${before}`);
    });
  }

  async function deployRefused(message: string): Promise<{ code: number; text: string }> {
    const root = await tempRoot("omega-r4-bundle-");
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
    for (const before of OFFSETS) {
      it(`omega deploy --control-plane: ${label} ${before} character(s) before the cut shows none of it`, async () => {
        const message = `${HEAD}${filler(CUT - before - HEAD.length)}${value} rest of the refusal`;
        expect(message.indexOf(value)).toBe(CUT - before);
        const result = await deployRefused(message);
        expect(result.code).toBe(1);
        expect(result.text).toContain(`${REFUSED}${HEAD}`);
        expectNoStart(result.text, value, `F1 deploy ${label} before=${before}`);
      });
    }
  }
});
