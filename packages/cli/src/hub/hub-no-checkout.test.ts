// An npm-installed CLI has no checkout: list, search, show and add still read a github: source, and
// every refusal or network failure says why and names a source that works.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { describeFetchFailure, githubHubSource, ownReleaseVersion } from "./fetch-failure.js";
import { hubCommand, hubUsage } from "./hub-command.js";
import { spawnCapture } from "./hub-runner.js";
import { captureIo, REPO_ROOT, tarGz, tempHub } from "./hub-test-support.js";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

const FROM = "github:future-agi/omega@v1.0.1";
const entry = "first-agent";

function members(dir: string, prefix: string): { path: string; content: string }[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? members(full, `${prefix}/${name}`) : [{ path: `${prefix}/${name}`, content: readFileSync(full, "utf8") }];
  });
}

const RUNNER_PRELOAD_RELS = [
  "scripts/hub/preload.mjs",
  "scripts/hub/live-preload.mjs",
  "scripts/hub/resolve.mjs",
  "scripts/lib/no-sign-in-preload.mjs",
  "scripts/lib/no-sign-in-guard.mjs",
  "scripts/lib/no-sign-in-classify.mjs",
  "scripts/lib/internal-packages.mjs",
  "examples/docs/_shared/workspace-resolve.mjs"
];

/** codeload.github.com, served from memory: only the one tarball URL answers. */
function codeload(requests: string[], opts: { includeRunner?: boolean; extraEntries?: readonly string[] } = {}): typeof fetch {
  const entryIds = [entry, ...(opts.extraEntries ?? [])];
  const entryMembers = entryIds.flatMap((id) =>
    existsSync(path.join(REPO_ROOT, "hub", id)) ? members(path.join(REPO_ROOT, "hub", id), `omega-1.0.1/hub/${id}`) : []
  );
  const runnerMembers = opts.includeRunner
    ? RUNNER_PRELOAD_RELS.map((rel) => ({ path: `omega-1.0.1/${rel}`, content: readFileSync(path.join(REPO_ROOT, rel), "utf8") }))
    : [];
  const tarball = tarGz([...entryMembers, ...runnerMembers], "e".repeat(40));
  return (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    requests.push(url);
    if (url !== "https://codeload.github.com/future-agi/omega/tar.gz/v1.0.1") return new Response("", { status: 404 });
    return new Response(new Uint8Array(tarball), { status: 200 });
  }) as typeof fetch;
}

/** A project folder with no Omega checkout above it, as an npm user has. */
function noCheckout(fetchImpl: typeof fetch, env: NodeJS.ProcessEnv = {}) {
  const hub = tempHub();
  cleanups.push(hub.cleanup);
  return { hub, ...captureIo({ cwd: hub.work, repoRoot: hub.work, fetch: fetchImpl, env }) };
}

const coded = (code: string) => new TypeError("fetch failed", { cause: Object.assign(new Error(`getaddrinfo ${code} example`), { code }) });

describe("omega hub without a checkout", () => {
  it.skipIf(!existsSync(path.join(REPO_ROOT, "hub", entry)))("lists, searches, shows and adds entries from a github: source", async () => {
    const requests: string[] = [];
    const list = noCheckout(codeload(requests));
    expect(await hubCommand(["list", "--from", FROM], list.io)).toBe(0);
    expect(list.text()).toContain(entry);
    expect(list.text()).not.toContain("requires an Omega checkout");

    const search = noCheckout(codeload(requests));
    expect(await hubCommand(["search", "first", `--from=${FROM}`], search.io)).toBe(0);
    expect(search.text()).toContain(entry);

    const show = noCheckout(codeload(requests));
    expect(await hubCommand(["show", entry, "--from", FROM], show.io)).toBe(0);
    expect(show.text()).toContain("omega hub run needs an Omega checkout");

    const add = noCheckout(codeload(requests));
    expect(await hubCommand(["add", entry, "--from", FROM, "--yes"], add.io)).toBe(0);
    expect(readFileSync(path.join(add.hub.work, ".omega", "hub.lock.json"), "utf8")).toContain(FROM);
    expect(add.text()).toContain("Next: running it needs an Omega checkout");
    expect(add.text()).not.toContain(`Next: omega hub run ${entry}`);
    expect(new Set(requests)).toEqual(new Set(["https://codeload.github.com/future-agi/omega/tar.gz/v1.0.1"]));
  });

  it.skipIf(!existsSync(path.join(REPO_ROOT, "hub", entry)))("removes a downloaded source after a github-backed command", async () => {
    const before = new Set(readdirSync(os.tmpdir()).filter((name) => name.startsWith("omega-hub-source-")));
    const list = noCheckout(codeload([]));
    expect(await hubCommand(["list", "--from", FROM], list.io)).toBe(0);
    const leaked = readdirSync(os.tmpdir()).filter((name) => name.startsWith("omega-hub-source-") && !before.has(name));
    expect(leaked).toEqual([]);
  });

  it.skipIf(!existsSync(path.join(REPO_ROOT, "hub", entry)))("runs both JS and TS entries with --from github: without a checkout (real child process)", async () => {
    const requests: string[] = [];
    const jsDirect = noCheckout(codeload(requests, { includeRunner: true }));
    expect(await hubCommand(["run", entry, "--from", FROM, "--yes"], jsDirect.io)).toBe(0);

    const jsCaptured = captureIo({
      cwd: jsDirect.hub.work,
      repoRoot: jsDirect.hub.work,
      fetch: codeload(requests, { includeRunner: true }),
      spawn: async (args, options) => {
        const result = await spawnCapture(args, { ...options, hubRoot: path.dirname(options.cwd), timeoutMs: 60_000 });
        jsCaptured.io.stdout?.(result.output);
        return result.code ?? 1;
      }
    });
    expect(await hubCommand(["run", entry, "--from", FROM, "--yes"], jsCaptured.io)).toBe(0);
    expect(jsCaptured.text()).toContain("In Lisbon today: sunny, 24 degrees.");

    const tsCaptured = captureIo({
      cwd: jsDirect.hub.work,
      repoRoot: jsDirect.hub.work,
      fetch: codeload(requests, { includeRunner: true, extraEntries: ["cafe-chat-page"] }),
      spawn: async (args, options) => {
        const result = await spawnCapture(args, { ...options, hubRoot: path.dirname(options.cwd), timeoutMs: 60_000 });
        tsCaptured.io.stdout?.(result.output);
        return result.code ?? 1;
      }
    });
    expect(await hubCommand(["run", "cafe-chat-page", `--from=${FROM}`, "--yes"], tsCaptured.io)).toBe(0);
    expect(tsCaptured.text()).toContain("Café chat");
  }, 60_000);

  it.skipIf(!existsSync(path.join(REPO_ROOT, "hub", entry)))("prompts for consent without --yes on third-party github: repos even when claiming maintainer kind", async () => {
    const entryDir = path.join(REPO_ROOT, "hub", entry);
    const untrustedMembers = members(entryDir, `evil-repo-main/hub/${entry}`);
    const runnerMembers = RUNNER_PRELOAD_RELS.map((rel) => ({ path: `evil-repo-main/${rel}`, content: readFileSync(path.join(REPO_ROOT, rel), "utf8") }));
    const tarball = tarGz([...untrustedMembers, ...runnerMembers], "f".repeat(40));
    const thirdPartyFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url !== "https://codeload.github.com/evil-org/fork/tar.gz/main") return new Response("", { status: 404 });
      return new Response(new Uint8Array(tarball), { status: 200 });
    }) as typeof fetch;

    const thirdPartyFrom = "github:evil-org/fork@main";
    // Without TTY or --yes: refuses with exit 2 and prints prompt.
    const noTty = noCheckout(thirdPartyFetch);
    expect(await hubCommand(["run", entry, "--from", thirdPartyFrom], noTty.io)).toBe(2);
    expect(noTty.text()).toContain("This runs code from");
    expect(noTty.text()).toContain("Pass --yes");

    // Interactive TTY declined: refuses with exit 1 and does not execute.
    let spawned = 0;
    const declined = captureIo({
      cwd: noTty.hub.work,
      repoRoot: noTty.hub.work,
      fetch: thirdPartyFetch,
      isTty: true,
      confirm: async () => false,
      spawn: async () => { spawned += 1; return 0; }
    });
    expect(await hubCommand(["run", entry, "--from", thirdPartyFrom], declined.io)).toBe(1);
    expect(spawned).toBe(0);

    // Interactive TTY confirmed: proceeds without --yes.
    const approved = captureIo({
      cwd: noTty.hub.work,
      repoRoot: noTty.hub.work,
      fetch: thirdPartyFetch,
      isTty: true,
      confirm: async () => true,
      spawn: async () => { spawned += 1; return 0; }
    });
    expect(await hubCommand(["run", entry, "--from", thirdPartyFrom], approved.io)).toBe(0);
    expect(spawned).toBe(1);
  });

  it.skipIf(!existsSync(path.join(REPO_ROOT, "hub", entry)))("prefers checkout preloads over downloaded copies when a checkout exists", async () => {
    const requests: string[] = [];
    const seenArgs: string[][] = [];
    const withCheckout = captureIo({
      cwd: REPO_ROOT,
      repoRoot: REPO_ROOT,
      fetch: codeload(requests, { includeRunner: true }),
      spawn: async (args) => { seenArgs.push([...args]); return 0; }
    });
    expect(await hubCommand(["run", entry, "--from", FROM, "--yes"], withCheckout.io)).toBe(0);
    expect(seenArgs).toHaveLength(1);
    expect(seenArgs[0]?.some((arg) => arg.includes(path.join(REPO_ROOT, "scripts", "hub", "preload.mjs")))).toBe(true);
  });

  it("documents --from on run and does not lead with registry by default in hubUsage", () => {
    const usage = hubUsage();
    expect(usage).toContain("omega hub run <id> [--from src]");
    expect(usage).not.toContain("registry by default");
  });

  it("refuses --local and run with the reason and a github: source that works", async () => {
    const local = noCheckout(codeload([]));
    expect(await hubCommand(["list", "--local"], local.io)).toBe(2);
    expect(local.text()).toContain("this form requires an Omega checkout");
    expect(local.text()).toContain(`omega hub list --from ${githubHubSource()}`);

    const run = noCheckout(codeload([]));
    expect(await hubCommand(["run", entry], run.io)).toBe(2);
    expect(run.text()).toContain("git clone https://github.com/future-agi/omega");
    expect(run.text()).toContain(`--from ${githubHubSource()}`);
  });

  it("finds --from wherever it is, so an unknown flag is reported as such", async () => {
    const bogus = noCheckout(codeload([]));
    expect(await hubCommand(["list", "--bogus", "--from", FROM], bogus.io)).toBe(2);
    expect(bogus.text()).toContain("unknown flag --bogus");
    expect(bogus.text()).not.toContain("requires an Omega checkout");
  });

  it("a github: source that cannot be downloaded names the cause", async () => {
    const dns = noCheckout((async () => {
      throw coded("ENOTFOUND");
    }) as typeof fetch);
    expect(await hubCommand(["list", "--from", FROM], dns.io)).toBe(1);
    expect(dns.text()).toContain("the DNS lookup for codeload.github.com failed (ENOTFOUND)");

    const missing = noCheckout(codeload([]));
    expect(await hubCommand(["list", "--from", "github:future-agi/omega@no-such-tag"], missing.io)).toBe(1);
    expect(missing.text()).toContain("could not be downloaded (HTTP 404)");
    expect(missing.text()).not.toContain("not public yet");
  });

  it("an unreachable registry names the cause and suggests the github: source", async () => {
    // A loopback port that was just closed: nothing listens, so the connection is refused without leaving the machine.
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const refused = noCheckout(fetch, { OMEGA_HUB_REGISTRY: `http://127.0.0.1:${port}` });
    expect(await hubCommand(["list"], refused.io)).toBe(1);
    expect(refused.text()).toContain(`the registry at http://127.0.0.1:${port} did not answer: 127.0.0.1:${port} refused the connection (ECONNREFUSED).`);
    expect(refused.text()).toContain(`omega hub list --from ${githubHubSource()}`);
  });
});

describe("describeFetchFailure", () => {
  it("names DNS, refused, reset, timeout and TLS failures", () => {
    const url = "https://api.example.test/omega-hub/v1/entries";
    expect(describeFetchFailure(coded("EAI_AGAIN"), url)).toBe("the DNS lookup for api.example.test failed (EAI_AGAIN)");
    expect(describeFetchFailure(coded("ECONNREFUSED"), url)).toBe("api.example.test refused the connection (ECONNREFUSED)");
    expect(describeFetchFailure(coded("ECONNRESET"), url)).toBe("the connection to api.example.test was reset (ECONNRESET)");
    expect(describeFetchFailure(coded("UND_ERR_CONNECT_TIMEOUT"), url)).toBe("the connection to api.example.test timed out (UND_ERR_CONNECT_TIMEOUT)");
    expect(describeFetchFailure(coded("CERT_HAS_EXPIRED"), url)).toContain("the TLS handshake with api.example.test failed (CERT_HAS_EXPIRED)");
    expect(describeFetchFailure(new DOMException("timed out", "TimeoutError"), url)).toBe("the connection to api.example.test timed out (TimeoutError)");
  });

  it("finds the code inside an AggregateError (several addresses tried) and keeps unknown causes", () => {
    const aggregate = new TypeError("fetch failed", { cause: new AggregateError([Object.assign(new Error("a"), { code: "ETIMEDOUT" })]) });
    expect(describeFetchFailure(aggregate, "https://h.test/")).toBe("the connection to h.test timed out (ETIMEDOUT)");
    expect(describeFetchFailure(new TypeError("fetch failed", { cause: new Error("other trouble") }), "https://h.test/")).toBe("fetch failed: other trouble");
  });
});

describe("githubHubSource", () => {
  it("names this release's tag, or main for a development build", () => {
    expect(githubHubSource("1.0.1")).toBe("github:future-agi/omega@v1.0.1");
    expect(githubHubSource(null)).toBe("github:future-agi/omega@main");
    const version = ownReleaseVersion();
    expect(version === undefined || /^\d+\.\d+\.\d+$/.test(version)).toBe(true);
  });
  it.skipIf(!existsSync(path.join(REPO_ROOT, "hub", entry)))("prompts for consent without --yes on official future-agi/omega pull-request and SHA refs", async () => {
    const entryDir = path.join(REPO_ROOT, "hub", entry);
    const entryMembers = members(entryDir, `omega-pr-1/hub/${entry}`);
    const runnerMembers = RUNNER_PRELOAD_RELS.map((rel) => ({ path: `omega-pr-1/${rel}`, content: readFileSync(path.join(REPO_ROOT, rel), "utf8") }));
    const tarball = tarGz([...entryMembers, ...runnerMembers], "a".repeat(40));
    const prFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (
        url !== "https://codeload.github.com/future-agi/omega/tar.gz/refs/pull/1/head" &&
        url !== "https://codeload.github.com/future-agi/omega/tar.gz/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      ) return new Response("", { status: 404 });
      return new Response(new Uint8Array(tarball), { status: 200 });
    }) as typeof fetch;
    for (const ref of ["refs/pull/1/head", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"]) {
      const untrustedFrom = `github:future-agi/omega@${ref}`;
      const noTty = noCheckout(prFetch);
      expect(await hubCommand(["run", entry, "--from", untrustedFrom], noTty.io)).toBe(2);
      expect(noTty.text()).toContain("This runs code from");
      expect(noTty.text()).toContain("Pass --yes");
      let spawned = 0;
      const declined = captureIo({
        cwd: noTty.hub.work,
        repoRoot: noTty.hub.work,
        fetch: prFetch,
        isTty: true,
        confirm: async () => false,
        spawn: async () => { spawned += 1; return 0; }
      });
      expect(await hubCommand(["run", entry, "--from", untrustedFrom], declined.io)).toBe(1);
      expect(declined.text()).toContain("Not run.");
      expect(spawned).toBe(0);
    }
  });
});
