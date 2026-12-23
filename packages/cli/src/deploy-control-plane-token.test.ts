import { createHash } from "node:crypto";
import { cp, link, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEPLOYMENT_NAME_PATTERN } from "@omega/agent-server";
import { deployCommand } from "./deploy-command.js";
import { controlPlaneTokenStore } from "./deploy-control-plane-token.js";

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
// Synthetic fixture credentials only. Assertions compare booleans so failures never dump a credential.
const ACCESS_TOKEN = "synthetic-deployment-access-token";
const CONTROL_TOKEN = "synthetic-control-plane-token";
const BASE = "https://deploy.example:8443/omega";
const HOST_KEY = `origin-v1-${createHash("sha256").update(new URL(BASE).origin).digest("hex")}`;
const TOKEN_PARENT = `.omega/deploy/control-plane/${HOST_KEY}/serve-fixture`;
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-cp-token-")));
  roots.push(root);
  const project = path.join(root, "project");
  await cp(FIXTURE, project, { recursive: true });
  const credential = path.join(root, "cp.token");
  await writeFile(credential, CONTROL_TOKEN, { mode: 0o600 });
  const tokenFile = path.join(project, TOKEN_PARENT, "dep_1", "token");
  const out: string[] = [];
  const err: string[] = [];
  return {
    root, project, tokenFile, out, err,
    run: (json = false, base = BASE) => deployCommand([
      "--project", project, "--control-plane", base, "--token-file", credential,
      ...(json ? ["--json"] : [])
    ], { print: (line) => out.push(line), printError: (line) => err.push(line), env: {} })
  };
}

function response(status: string, extra: Record<string, unknown> = {}) {
  return new Response(JSON.stringify({
    id: "dep_1", name: "serve-fixture", revision: 1, status,
    url: status === "live" ? "https://served.example" : null, studioUrl: null, message: null, ...extra
  }), { status: typeof extra.accessToken === "string" ? 201 : 200, headers: { "content-type": "application/json" } });
}

function noCredentialsPrinted(f: Awaited<ReturnType<typeof fixture>>) {
  const output = [...f.out, ...f.err].join("\n");
  expect(output.includes(ACCESS_TOKEN)).toBe(false);
  expect(output.includes(CONTROL_TOKEN)).toBe(false);
  expect(output).not.toContain('"accessToken"');
}

describe("control-plane token name validation", () => {
  it("rejects an invalid name even when the pattern's test method is replaced", async () => {
    const f = await fixture();
    vi.spyOn(DEPLOYMENT_NAME_PATTERN, "test").mockReturnValue(true);
    expect(() => controlPlaneTokenStore(f.project, BASE, "INVALID"))
      .toThrow(`Deployment name "INVALID" must match ${DEPLOYMENT_NAME_PATTERN}.`);
  });

  it("accepts a valid name even when the pattern's test method is replaced", async () => {
    const f = await fixture();
    vi.spyOn(DEPLOYMENT_NAME_PATTERN, "test").mockReturnValue(false);
    expect(() => controlPlaneTokenStore(f.project, BASE, "serve-fixture")).not.toThrow();
  });
});

describe("control-plane one-time access token", () => {
  it("finds a pre-upgrade create token as a candidate and uses it only after explicit selection", async () => {
    const f = await fixture();
    const legacyBase = new URL(BASE);
    const legacyHostKey = `${legacyBase.host}_${createHash("sha256").update(legacyBase.pathname).digest("hex").slice(0, 16)}`;
    const legacyFile = path.join(f.project, ".omega", "deploy", "control-plane", legacyHostKey, "serve-fixture", "dep_1", "token");
    // Model the older CLI's create-token write BEFORE either upgraded invocation; never seed via the new store.
    await mkdir(path.dirname(legacyFile), { recursive: true, mode: 0o700 });
    await writeFile(legacyFile, `${ACCESS_TOKEN}\n`, { mode: 0o600 });
    expect(await lstat(f.tokenFile).then(() => true, () => false), "CANONICAL_TOKEN_PREEXISTS").toBe(false);

    const requests: Array<{ route: boolean; authorized: boolean }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const index = requests.length;
      const route = input === `${BASE}/workspace/deployments` && init?.method === "POST" && index < 2;
      const authorized = new Headers(init?.headers).get("authorization") === `Bearer ${index === 0 ? CONTROL_TOKEN : ACCESS_TOKEN}`;
      requests.push({ route, authorized });
      if (!route) throw new Error("UNEXPECTED_UPGRADE_REQUEST");
      if (!authorized) return new Response(null, { status: 401 });
      // No reissued credential can mask a lost legacy token. This server accepts the explicitly selected bearer.
      return response("live");
    });

    expect(await f.run(true), "LEGACY_DISCOVERY_EXIT").toBe(0);
    expect(f.out.length === 1 && f.err.length === 0, "LEGACY_DISCOVERY_OUTPUT").toBe(true);
    const discovered = JSON.parse(f.out[0]!);
    const candidate: unknown = discovered.legacyTokenCandidate;
    expect(candidate === legacyFile, "LEGACY_CREATE_TOKEN_NOT_FOUND").toBe(true);
    expect(discovered.tokenFile === null, "UNBOUND_LEGACY_TOKEN_CLAIMED_AS_BOUND").toBe(true);
    expect(await lstat(f.tokenFile).then(() => true, () => false), "LEGACY_TOKEN_IMPLICITLY_ADOPTED").toBe(false);
    expect((await readFile(legacyFile, "utf8")) === `${ACCESS_TOKEN}\n`, "LEGACY_TOKEN_CHANGED_DURING_DISCOVERY").toBe(true);
    noCredentialsPrinted(f);
    if (typeof candidate !== "string") throw new Error("LEGACY_CANDIDATE_NOT_REPORTED");

    // Candidate-only discovery is not authority: opt in via the reported path before reading/using its bytes.
    expect(await deployCommand([
      "--project", f.project, "--control-plane", BASE, "--token-file", candidate, "--json"
    ], { print: (line) => f.out.push(line), printError: (line) => f.err.push(line), env: {} }), "LEGACY_SELECTION_EXIT").toBe(0);
    expect(requests.length === 2, "UPGRADE_REQUEST_COUNT").toBe(true);
    expect(requests.every((request) => request.route && request.authorized), "UPGRADE_ROUTE_OR_BEARER_CHANGED").toBe(true);
    expect(f.out.length === 2 && f.err.length === 0, "LEGACY_SELECTION_OUTPUT").toBe(true);
    const adopted = JSON.parse(f.out[1]!);
    expect(adopted.tokenFile === f.tokenFile, "LEGACY_TOKEN_NOT_ADOPTED_AFTER_AUTHENTICATION").toBe(true);
    expect(adopted.legacyTokenCandidate === undefined, "ADOPTED_TOKEN_STILL_UNBOUND").toBe(true);
    expect((await readFile(f.tokenFile, "utf8")) === `${ACCESS_TOKEN}\n`, "LEGACY_CREATE_TOKEN_LOST_AFTER_UPGRADE").toBe(true);
    expect((await lstat(f.tokenFile)).mode & 0o777, "ADOPTED_TOKEN_MODE_CHANGED").toBe(0o600);
    expect((await readFile(legacyFile, "utf8")) === `${ACCESS_TOKEN}\n`, "LEGACY_SOURCE_TOKEN_CHANGED").toBe(true);
    expect((await lstat(legacyFile)).mode & 0o777, "LEGACY_SOURCE_MODE_CHANGED").toBe(0o600);
    noCredentialsPrinted(f);
  });

  it("prints the explicit legacy selection instruction with the candidate path", async () => {
    const f = await fixture();
    const legacyBase = new URL(BASE);
    const legacyHostKey = `${legacyBase.host}_${createHash("sha256").update(legacyBase.pathname).digest("hex").slice(0, 16)}`;
    const legacyFile = path.join(f.project, ".omega", "deploy", "control-plane", legacyHostKey, "serve-fixture", "dep_1", "token");
    await mkdir(path.dirname(legacyFile), { recursive: true, mode: 0o700 });
    await writeFile(legacyFile, `${ACCESS_TOKEN}\n`, { mode: 0o600 });
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(response("live"));

    expect(await f.run(false), "LEGACY_TEXT_DISCOVERY_EXIT").toBe(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    const candidateLines = f.out.filter((line) => line.startsWith("  Legacy token candidate  "));
    expect(candidateLines.length, "LEGACY_SELECTION_INSTRUCTION_COUNT").toBe(1);
    expect(candidateLines[0] === `  Legacy token candidate  ${legacyFile}. Verify its intended origin and deployment, then rerun omega deploy for that origin/project with --token-file ${legacyFile}. For a deployment-access token, supply separate management authentication through OMEGA_CONTROL_PLANE_TOKEN.`, "LEGACY_SELECTION_INSTRUCTION_MISSING").toBe(true);
    expect(f.err.length === 0, "LEGACY_TEXT_DISCOVERY_ERROR").toBe(true);
    expect(await lstat(f.tokenFile).then(() => true, () => false), "LEGACY_TOKEN_IMPLICITLY_ADOPTED").toBe(false);
    expect((await readFile(legacyFile, "utf8")) === `${ACCESS_TOKEN}\n`, "LEGACY_SOURCE_TOKEN_CHANGED").toBe(true);
    noCredentialsPrinted(f);
  });

  for (const json of [false, true]) {
    it(`saves the create-only token before polling and prints only its path (${json ? "JSON" : "text"})`, async () => {
      const f = await fixture();
      let savedBeforePoll = false;
      const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
        if (init?.method === "POST") return response("building", { accessToken: ACCESS_TOKEN });
        savedBeforePoll = await readFile(f.tokenFile, "utf8").then((value) => value.trim() === ACCESS_TOKEN, () => false);
        // A token appearing on a GET must not replace the create-only credential.
        return response("live", { accessToken: "synthetic-ignored-poll-token" });
      });
      expect(await f.run(json)).toBe(0);
      expect(savedBeforePoll).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect((await readFile(f.tokenFile, "utf8")).trim() === ACCESS_TOKEN).toBe(true);
      expect((await lstat(f.tokenFile)).mode & 0o777).toBe(0o600);
      for (const relative of [".omega", ".omega/deploy", ".omega/deploy/control-plane", `.omega/deploy/control-plane/${HOST_KEY}`, TOKEN_PARENT, `${TOKEN_PARENT}/dep_1`]) {
        expect((await lstat(path.join(f.project, relative))).mode & 0o777).toBe(0o700);
      }
      if (json) {
        expect(f.out).toHaveLength(1);
        expect(JSON.parse(f.out[0]!)).toMatchObject({ status: "live", tokenFile: f.tokenFile });
      } else expect(f.out).toContain(`  Token file      ${f.tokenFile} (send its contents as Authorization: Bearer)`);
      noCredentialsPrinted(f);
    });
  }

  it("saves and reports the token even if the subsequent deployment fails", async () => {
    const f = await fixture();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) =>
      init?.method === "POST" ? response("building", { accessToken: ACCESS_TOKEN }) : response("failed", { message: "image build failed" }));
    expect(await f.run(true)).toBe(1);
    expect(await lstat(f.tokenFile).then((s) => s.isFile(), () => false)).toBe(true);
    expect((await readFile(f.tokenFile, "utf8")).trim() === ACCESS_TOKEN).toBe(true);
    expect(f.err.join("\n")).toContain(f.tokenFile);
    noCredentialsPrinted(f);
  });

  for (const token of [undefined, null, ""]) {
    for (const json of [false, true]) {
      it(`explains absent token (${String(token)}, ${json ? "JSON" : "text"}) without claiming a stale file is new`, async () => {
        const f = await fixture();
        await mkdir(path.dirname(f.tokenFile), { recursive: true, mode: 0o700 });
        await writeFile(f.tokenFile, "synthetic-old-token", { mode: 0o600 });
        vi.spyOn(globalThis, "fetch").mockResolvedValue(response("live", { accessToken: token }));
        expect(await f.run(json)).toBe(0);
        const output = f.out.join("\n");
        const notice = "No new access token was returned. Any existing token file for this deployment is unchanged. Check your control plane's token-rotation instructions before requesting a new token.";
        if (json) expect(JSON.parse(output).tokenNotice).toBe(notice);
        else expect(f.out.at(-1)).toBe(`  ${notice}`);
        expect(output).toContain(f.tokenFile);
        if (json) expect(JSON.parse(output)).toMatchObject({ tokenFile: f.tokenFile });
        else expect(output).toContain("existing; not changed");
        expect((await readFile(f.tokenFile, "utf8")) === "synthetic-old-token").toBe(true);
        noCredentialsPrinted(f);
      });
    }
  }

  for (const json of [false, true]) {
    it(`does not claim a token file exists when no token was returned (${json ? "JSON" : "text"})`, async () => {
      const f = await fixture();
      vi.spyOn(globalThis, "fetch").mockResolvedValue(response("live"));
      expect(await f.run(json)).toBe(0);
      const output = f.out.join("\n");
      const notice = "No new access token was returned. Any existing token file for this deployment is unchanged. Check your control plane's token-rotation instructions before requesting a new token.";
      if (json) expect(JSON.parse(output).tokenNotice).toBe(notice);
      else expect(f.out.at(-1)).toBe(`  ${notice}`);
      expect(output).not.toContain(f.tokenFile);
      if (json) expect(JSON.parse(output)).toMatchObject({ tokenFile: null });
      expect(await lstat(f.tokenFile).then(() => true, () => false)).toBe(false);
      noCredentialsPrinted(f);
    });

    it(`explains creation and required rotation if saving the one-time token fails (${json ? "JSON" : "text"})`, async () => {
      const f = await fixture();
      const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        // Fail after the preflight and successful POST, without depending on OS permission enforcement.
        await mkdir(path.dirname(f.tokenFile), { recursive: true });
        await mkdir(f.tokenFile);
        return response("building", { accessToken: ACCESS_TOKEN });
      });
      expect(await f.run(json)).toBe(1);
      expect(fetch).toHaveBeenCalledTimes(1);
      const error = f.err.join("\n");
      expect(error).toContain("Deployment was created");
      expect(error).toContain("could not be saved");
      expect(error).toContain(f.tokenFile);
      expect(error).toContain("dep_1");
      expect(error).toContain("serve-fixture");
      expect(error).toContain("EISDIR");
      expect(error).toContain("UI");
      expect(error).toContain(`${BASE}/workspace/deployments/dep_1/access-token`);
      expect(error).toContain("if your control plane supports rotation");
      // CLI03r: omega-deploy/1 does not establish a generic control plane's rotation policy.
      // Keep the UI/URL recovery action above; do not pin new, unapproved replacement prose.
      expect(error).not.toContain("rotation restarts the live revision");
      expect(error).not.toMatch(/owner\/admin authorization.*required/);
      expect(error).not.toContain("No access token was returned");
      expect(error).not.toContain("token saved");
      expect(f.out.join("\n")).not.toContain("revision 1: live");
      noCredentialsPrinted(f);
    });
  }

  for (const component of [".omega", ".omega/deploy", ".omega/deploy/control-plane", `.omega/deploy/control-plane/${HOST_KEY}`, TOKEN_PARENT, `${TOKEN_PARENT}/dep_1`, `${TOKEN_PARENT}/dep_1/token`]) {
    it(`refuses a symlink at ${component} without modifying its target`, async () => {
      const f = await fixture();
      const target = path.join(f.root, "outside");
      const location = path.join(f.project, component);
      const isToken = component.endsWith("/token");
      if (isToken) await writeFile(target, "unchanged", { mode: 0o600 });
      else await mkdir(target);
      await mkdir(path.dirname(location), { recursive: true });
      await symlink(target, location);
      const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(response("live", { accessToken: ACCESS_TOKEN }));
      expect(await f.run(true)).toBe(1);
      expect(f.err.join("\n")).toMatch(/symlink|symbolic link|ELOOP/i);
      if (component.startsWith(`${TOKEN_PARENT}/dep_1`)) expect(fetch).toHaveBeenCalledTimes(1);
      else expect(fetch).not.toHaveBeenCalled();
      if (isToken) expect((await readFile(target, "utf8")) === "unchanged").toBe(true);
      expect(f.out).toEqual([]);
      noCredentialsPrinted(f);
    });
  }

  it("keeps different deployment ids with the same host and name separate, and resolves redeploys by id", async () => {
    const f = await fixture();
    const fetch = vi.spyOn(globalThis, "fetch");
    fetch.mockResolvedValueOnce(response("live", { accessToken: ACCESS_TOKEN }));
    expect(await f.run(true)).toBe(0);
    fetch.mockResolvedValueOnce(response("live", { id: "dep_2", accessToken: "synthetic-second-token" }));
    expect(await f.run(true)).toBe(0);
    const secondFile = path.join(f.project, TOKEN_PARENT, "dep_2", "token");
    expect(JSON.parse(f.out[1]!).tokenFile).toBe(secondFile);
    expect((await readFile(f.tokenFile, "utf8")).trim() === ACCESS_TOKEN).toBe(true);
    expect((await readFile(secondFile, "utf8")).trim() === "synthetic-second-token").toBe(true);
    fetch.mockResolvedValueOnce(response("live", { id: "dep_2" }));
    expect(await f.run(true)).toBe(0);
    expect(JSON.parse(f.out[2]!).tokenFile).toBe(secondFile);
    fetch.mockResolvedValueOnce(response("live", { id: "dep_3" }));
    expect(await f.run(true)).toBe(0);
    expect(JSON.parse(f.out[3]!).tokenFile).toBeNull();
    noCredentialsPrinted(f);
  });

  it("keys two base path prefixes by the same canonical origin", async () => {
    const f = await fixture();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => response("live", { accessToken: ACCESS_TOKEN }));
    expect(await f.run(true)).toBe(0);
    expect(await f.run(true, "https://deploy.example:8443/other")).toBe(0);
    const first = JSON.parse(f.out[0]!).tokenFile;
    const second = JSON.parse(f.out[1]!).tokenFile;
    expect(first === second, "same canonical origin namespace").toBe(true);
    expect((await readFile(first, "utf8")).trim() === ACCESS_TOKEN).toBe(true);
    expect((await readFile(second, "utf8")).trim() === ACCESS_TOKEN).toBe(true);
    noCredentialsPrinted(f);
  });

  it("never collides with local Docker credentials for a control-plane host named local", async () => {
    const f = await fixture();
    const localFile = path.join(f.project, ".omega/deploy/local/serve-fixture/token");
    await mkdir(path.dirname(localFile), { recursive: true });
    await writeFile(localFile, "synthetic-local-token", { mode: 0o600 });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(response("live", { accessToken: ACCESS_TOKEN }));
    expect(await f.run(true, "https://local")).toBe(0);
    expect(JSON.parse(f.out[0]!).tokenFile === controlPlaneTokenStore(f.project, "https://local", "serve-fixture").file("dep_1"), "origin namespace is separate from local Docker").toBe(true);
    expect((await readFile(localFile, "utf8")) === "synthetic-local-token").toBe(true);
    noCredentialsPrinted(f);
  });

  it("reports the matching existing token path rather than rotation advice on failed redeploy", async () => {
    const f = await fixture();
    await mkdir(path.dirname(f.tokenFile), { recursive: true });
    await writeFile(f.tokenFile, ACCESS_TOKEN, { mode: 0o600 });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(response("failed", { message: "build failed" }));
    expect(await f.run(true)).toBe(1);
    expect(f.err).toEqual([
      "Deployment dep_1 revision 1 failed: build failed",
      `Existing deployment access token file ${f.tokenFile} was not changed.`
    ]);
    expect(f.err.join("\n")).not.toContain("rotation");
    noCredentialsPrinted(f);
  });

  it("reports the existing token path when a token-free redeploy's status request fails", async () => {
    const f = await fixture();
    await mkdir(path.dirname(f.tokenFile), { recursive: true });
    await writeFile(f.tokenFile, ACCESS_TOKEN, { mode: 0o600 });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => init?.method === "POST" ? response("building") :
      new Response(JSON.stringify({ error: { message: "status unavailable" } }), { status: 503 }));
    expect(await f.run(true)).toBe(1);
    expect(f.err.join("\n")).toContain(f.tokenFile);
    expect(f.err.join("\n")).toContain("status unavailable");
    expect(f.err.join("\n")).not.toContain("rotation");
    noCredentialsPrinted(f);
  });

  it("persists a 201 credential before rejecting a malformed deployment view", async () => {
    const f = await fixture();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(response("unrecognized", { accessToken: ACCESS_TOKEN }));
    expect(await f.run(true)).toBe(1);
    expect((await readFile(f.tokenFile, "utf8")).trim() === ACCESS_TOKEN).toBe(true);
    expect(f.err.join("\n")).toContain(f.tokenFile);
    noCredentialsPrinted(f);
  });

  it("keeps a credential in a unique recovery slot if the create response omits its id", async () => {
    const f = await fixture();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => response("live", { id: null, accessToken: ACCESS_TOKEN }));
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await f.run(true)).toBe(1);
    }
    const saved = f.err.filter((line) => line.startsWith("Deployment access token saved to "))
      .map((line) => line.slice("Deployment access token saved to ".length, -1));
    expect(saved).toHaveLength(2);
    expect(saved[0]).not.toBe(saved[1]);
    for (const file of saved) {
      expect(file).toContain(`${TOKEN_PARENT}/unidentified-`);
      expect((await readFile(file, "utf8")).trim() === ACCESS_TOKEN).toBe(true);
      expect((await lstat(file)).mode & 0o777).toBe(0o600);
    }
    noCredentialsPrinted(f);
  });

  it("treats remote ids as single encoded path components", async () => {
    const f = await fixture();
    const fetch = vi.spyOn(globalThis, "fetch");
    for (const id of ["../dep_1", "dep_1/other", "dep_1%2Fother"]) {
      fetch.mockResolvedValueOnce(response("live", { id, accessToken: ACCESS_TOKEN }));
      expect(await f.run(true)).toBe(0);
      const file = JSON.parse(f.out.at(-1)!).tokenFile;
      expect(path.dirname(path.dirname(file))).toBe(path.join(f.project, TOKEN_PARENT));
      expect((await readFile(file, "utf8")).trim() === ACCESS_TOKEN).toBe(true);
    }
    expect(new Set(f.out.map((line) => JSON.parse(line).tokenFile)).size).toBe(3);
    noCredentialsPrinted(f);
  });
  it.each([".", ".."])("refuses a deployment id of %j, keeps its one-time token and says where it is", async (id) => {
    const f = await fixture();
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(response("live", { id, accessToken: ACCESS_TOKEN }));
    expect(await f.run(true)).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(f.out).toEqual([]);
    expect(f.err.join("\n")).toContain("The control plane's deployment id is not a usable id.");
    const saved = f.err.filter((line) => line.startsWith("Deployment access token saved to "))
      .map((line) => line.slice("Deployment access token saved to ".length, -1));
    expect(saved).toHaveLength(1);
    // One folder for this deployment under the project's own token folder, like any other id.
    expect(path.dirname(path.dirname(saved[0]!))).toBe(path.join(f.project, TOKEN_PARENT));
    expect((await readFile(saved[0]!, "utf8")).trim() === ACCESS_TOKEN).toBe(true);
    expect((await lstat(saved[0]!)).mode & 0o777).toBe(0o600);
    noCredentialsPrinted(f);
  });

  it("keeps id path encoding safe when RegExp.prototype replacement is changed", async () => {
    const f = await fixture();
    const store = controlPlaneTokenStore(f.project, BASE, "serve-fixture");
    const original = RegExp.prototype[Symbol.replace];
    vi.spyOn(RegExp.prototype, Symbol.replace).mockImplementation(function (this: RegExp, value, replacement) {
      return this.source === "\\." ? ".." : Reflect.apply(original, this, [value, replacement]);
    });
    const file = store.save(ACCESS_TOKEN, "..");
    expect(file).toBe(path.join(f.project, TOKEN_PARENT, "%2E%2E", "token"));
    expect((await readFile(file, "utf8")).trim() === ACCESS_TOKEN).toBe(true);
    expect(await lstat(path.join(f.project, ".omega/deploy/control-plane", HOST_KEY, "token")).then(() => true, () => false)).toBe(false);
  });

  it("atomically replaces an existing token without overwriting a hard-linked file", async () => {
    const f = await fixture();
    const other = path.join(f.root, "other-token");
    await writeFile(other, "unchanged", { mode: 0o600 });
    await mkdir(path.dirname(f.tokenFile), { recursive: true, mode: 0o700 });
    await link(other, f.tokenFile);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(response("live", { accessToken: ACCESS_TOKEN }));
    expect(await f.run(true)).toBe(0);
    expect((await readFile(f.tokenFile, "utf8")) === ACCESS_TOKEN + "\n").toBe(true);
    expect((await readFile(other, "utf8")) === "unchanged").toBe(true);
    expect((await lstat(f.tokenFile)).mode & 0o777).toBe(0o600);
    noCredentialsPrinted(f);
  });
});
