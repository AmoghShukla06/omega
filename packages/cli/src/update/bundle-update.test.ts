import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LatestManifest } from "./release-source.js";
import {
  checkBundleUpdate,
  performBundleUpdate,
  planBundleUpdate,
  resolveSwapScriptPath,
  runningNodeMajor,
  verifyTarballSha,
  type BundleUpdateSeams
} from "./bundle-update.js";

const SHA = "a".repeat(64);

function manifest(overrides: Partial<LatestManifest> = {}): LatestManifest {
  return { version: "0.2.0", url: "https://r.example/stable/omega-cli-0.2.0.tgz", sha256: SHA, ...overrides };
}

/** A fetch stub that returns a fixed manifest for latest.json and fixed bytes for the tarball URL. */
function fakeFetch(opts: { manifest?: unknown; manifestStatus?: number; tarball?: Uint8Array; tarballStatus?: number }): typeof fetch {
  return (async (url: string | URL) => {
    const href = String(url);
    if (href.endsWith("latest.json")) {
      const status = opts.manifestStatus ?? 200;
      return {
        ok: status >= 200 && status < 300,
        status,
        text: async () => (typeof opts.manifest === "string" ? opts.manifest : JSON.stringify(opts.manifest ?? {}))
      } as Response;
    }
    const status = opts.tarballStatus ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      arrayBuffer: async () => (opts.tarball ?? new Uint8Array([1, 2, 3])).buffer
    } as Response;
  }) as unknown as typeof fetch;
}

const RELEASE_ENV: NodeJS.ProcessEnv = { OMEGA_RELEASE_BASE_URL: "https://r.example", OMEGA_RELEASE_CHANNEL: "stable" };

describe("planBundleUpdate (pure)", () => {
  it("newer remote → update-available", () => {
    const plan = planBundleUpdate({ currentVersion: "0.0.1", manifest: manifest(), nodeMajor: 22 });
    expect(plan.kind).toBe("update-available");
  });
  it("same version → up-to-date (noop)", () => {
    const plan = planBundleUpdate({ currentVersion: "0.2.0", manifest: manifest(), nodeMajor: 22 });
    expect(plan).toEqual({ kind: "up-to-date", currentVersion: "0.2.0", remoteVersion: "0.2.0" });
  });
  it("older remote → up-to-date (never downgrades)", () => {
    const plan = planBundleUpdate({ currentVersion: "0.9.0", manifest: manifest(), nodeMajor: 22 });
    expect(plan.kind).toBe("up-to-date");
  });
  it("newer remote but Node below the floor → node-too-old", () => {
    const plan = planBundleUpdate({ currentVersion: "0.0.1", manifest: manifest({ minNode: 24 }), nodeMajor: 22 });
    expect(plan).toEqual({ kind: "node-too-old", remoteVersion: "0.2.0", requiredNode: 24, haveNode: 22 });
  });
  it("node floor is only enforced when an update is actually on offer", () => {
    const plan = planBundleUpdate({ currentVersion: "0.2.0", manifest: manifest({ minNode: 99 }), nodeMajor: 22 });
    expect(plan.kind).toBe("up-to-date");
  });
});

describe("verifyTarballSha (pure)", () => {
  it("verifies matching digests case-insensitively", () => {
    expect(verifyTarballSha(SHA, SHA.toUpperCase())).toEqual({ kind: "verified", sha256: SHA });
  });
  it("flags a mismatch", () => {
    expect(verifyTarballSha(SHA, "b".repeat(64))).toEqual({ kind: "sha-mismatch", expected: SHA, actual: "b".repeat(64) });
  });
});

describe("runningNodeMajor", () => {
  it("parses the major, junk → 0 (fails any floor safely)", () => {
    expect(runningNodeMajor({ node: "22.4.0" } as NodeJS.ProcessVersions)).toBe(22);
    expect(runningNodeMajor({ node: "nope" } as NodeJS.ProcessVersions)).toBe(0);
  });
});

describe("checkBundleUpdate (read-only probe, injected fetch)", () => {
  it("reports the remote version + plan from latest.json", async () => {
    const res = await checkBundleUpdate({
      currentVersion: "0.0.1",
      env: RELEASE_ENV,
      seams: { fetchImpl: fakeFetch({ manifest: manifest() }), nodeMajor: 22 }
    });
    expect(res.kind).toBe("checked");
    if (res.kind === "checked") {
      expect(res.remoteVersion).toBe("0.2.0");
      expect(res.plan.kind).toBe("update-available");
      expect(res.manifestUrl).toBe("https://r.example/stable/latest.json");
    }
  });
  it("non-200 → structured error (never throws)", async () => {
    const res = await checkBundleUpdate({
      currentVersion: "0.0.1",
      env: RELEASE_ENV,
      seams: { fetchImpl: fakeFetch({ manifestStatus: 404 }), nodeMajor: 22 }
    });
    expect(res.kind).toBe("error");
    if (res.kind === "error") {
      expect(res.reason).toContain("404");
    }
  });
  it("malformed manifest → structured error", async () => {
    const res = await checkBundleUpdate({
      currentVersion: "0.0.1",
      env: RELEASE_ENV,
      seams: { fetchImpl: fakeFetch({ manifest: { version: "nope" } }), nodeMajor: 22 }
    });
    expect(res.kind).toBe("error");
  });
  it("network throw → structured error", async () => {
    const throwing = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const res = await checkBundleUpdate({ currentVersion: "0.0.1", env: RELEASE_ENV, seams: { fetchImpl: throwing, nodeMajor: 22 } });
    expect(res.kind).toBe("error");
    if (res.kind === "error") {
      expect(res.reason).toContain("ECONNREFUSED");
    }
  });
});

// The global fetch against real sockets: what it reports is only "fetch failed", with the reason in error.cause.
describe("a request that got no answer says why (real fetch, loopback only)", () => {
  const closers: (() => unknown)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
  });

  async function listen(server: Server): Promise<number> {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise((resolve) => server.close(resolve)));
    return (server.address() as AddressInfo).port;
  }

  async function closedPort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise((resolve) => server.close(resolve));
    return port;
  }

  async function reasonFor(baseUrl: string): Promise<string> {
    const res = await checkBundleUpdate({ currentVersion: "0.0.1", env: { OMEGA_RELEASE_BASE_URL: baseUrl } });
    expect(res.kind).toBe("error");
    return res.kind === "error" ? res.reason : "";
  }

  it("a refused connection, and one a redirect sent elsewhere", async () => {
    const dead = await closedPort();
    const refused = await reasonFor(`http://127.0.0.1:${dead}`);
    expect(refused).toBe(`couldn't reach the release server at http://127.0.0.1:${dead}/stable/latest.json: 127.0.0.1:${dead} refused the connection (ECONNREFUSED)`);
    const port = await listen(createServer((_request, response) => response.writeHead(302, { location: `http://127.0.0.1:${dead}/x` }).end()));
    expect(await reasonFor(`http://127.0.0.1:${port}`)).toContain(`(ECONNREFUSED); the connection that failed was to 127.0.0.1:${dead}, through a redirect or a proxy`);
  });

  it("a redirect loop", async () => {
    const port = await listen(createServer((request, response) => response.writeHead(302, { location: request.url }).end()));
    expect(await reasonFor(`http://127.0.0.1:${port}`)).toContain("redirect count exceeded");
  });

  it("an untrusted certificate names NODE_EXTRA_CA_CERTS, for the manifest and for the download", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-untrusted-tls-"));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    const [key, cert] = [path.join(dir, "key.pem"), path.join(dir, "cert.pem")];
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=127.0.0.1"], { stdio: "ignore" });
    const tls = await listen(createTlsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (_request, response) => response.end("{}")));
    const hint = "(DEPTH_ZERO_SELF_SIGNED_CERT); a proxy or firewall may be intercepting HTTPS. If the server or your network uses its own certificate authority, set NODE_EXTRA_CA_CERTS to the path of its PEM file";
    expect(await reasonFor(`https://127.0.0.1:${tls}`)).toContain(hint);
    const plain = await listen(createServer((_request, response) => response.end(JSON.stringify(manifest({ url: `https://127.0.0.1:${tls}/b.tgz` })))));
    const out = await performBundleUpdate({ currentVersion: "0.0.1", installDir: dir, confirmed: true, env: { OMEGA_RELEASE_BASE_URL: `http://127.0.0.1:${plain}` }, seams: { checkInstallOwner: () => ({ ok: true, installRoot: dir }) } });
    expect(out.kind === "error" && out.reason).toContain(`download of https://127.0.0.1:${tls}/b.tgz failed: `);
    expect(out.kind === "error" && out.reason).toContain(hint);
  });
});

describe("performBundleUpdate (download → verify → swap, injected seams)", () => {
  function seams(over: Partial<BundleUpdateSeams>): BundleUpdateSeams {
    return {
      nodeMajor: 22,
      computeSha256: () => SHA, // pretend the downloaded bytes hash to the expected digest
      writeTempTarball: async () => "/tmp/omega-cli.tgz",
      checkInstallOwner: () => ({ ok: true, installRoot: "/opt" }), // the receipt check has its own tests below
      ...over
    };
  }

  it("newer + confirmed + sha match → swaps (applySwap called once with the tarball + install dir)", async () => {
    const applySwap = vi.fn(async () => undefined);
    const out = await performBundleUpdate({
      currentVersion: "0.0.1",
      installDir: "/opt/omega",
      confirmed: true,
      env: RELEASE_ENV,
      seams: seams({ fetchImpl: fakeFetch({ manifest: manifest() }), applySwap })
    });
    expect(out).toEqual({ kind: "swapped", fromVersion: "0.0.1", toVersion: "0.2.0" });
    expect(applySwap).toHaveBeenCalledTimes(1);
    expect(applySwap).toHaveBeenCalledWith({ tarballPath: "/tmp/omega-cli.tgz", installDir: "/opt/omega", version: "0.2.0" });
  });

  it("returns the swap helper's warnings with a successful swap, and none when the helper said nothing", async () => {
    const run = (applySwap: NonNullable<BundleUpdateSeams["applySwap"]>) =>
      performBundleUpdate({ currentVersion: "0.0.1", installDir: "/opt/omega", confirmed: true, env: RELEASE_ENV, seams: seams({ fetchImpl: fakeFetch({ manifest: manifest() }), applySwap }) });
    expect(await run(async () => ({ warnings: [] }))).toEqual({ kind: "swapped", fromVersion: "0.0.1", toVersion: "0.2.0" });
    expect(await run(async () => ({ warnings: ["apply-bundle-swap: could not keep"] }))).toEqual({
      kind: "swapped",
      fromVersion: "0.0.1",
      toVersion: "0.2.0",
      warnings: ["apply-bundle-swap: could not keep"]
    });
  });

  it("same version → up-to-date noop, never downloads or swaps", async () => {
    const applySwap = vi.fn(async () => undefined);
    const out = await performBundleUpdate({
      currentVersion: "0.2.0",
      installDir: "/opt/omega",
      confirmed: true,
      env: RELEASE_ENV,
      seams: seams({ fetchImpl: fakeFetch({ manifest: manifest() }), applySwap })
    });
    expect(out.kind).toBe("up-to-date");
    expect(applySwap).not.toHaveBeenCalled();
  });

  it("sha mismatch → abort, swap is NEVER called", async () => {
    const applySwap = vi.fn(async () => undefined);
    const out = await performBundleUpdate({
      currentVersion: "0.0.1",
      installDir: "/opt/omega",
      confirmed: true,
      env: RELEASE_ENV,
      seams: seams({ fetchImpl: fakeFetch({ manifest: manifest() }), computeSha256: () => "b".repeat(64), applySwap })
    });
    expect(out).toEqual({ kind: "sha-mismatch", expected: SHA, actual: "b".repeat(64) });
    expect(applySwap).not.toHaveBeenCalled();
  });

  it("minNode too high → node-too-old, swap is NEVER called", async () => {
    const applySwap = vi.fn(async () => undefined);
    const out = await performBundleUpdate({
      currentVersion: "0.0.1",
      installDir: "/opt/omega",
      confirmed: true,
      env: RELEASE_ENV,
      seams: seams({ fetchImpl: fakeFetch({ manifest: manifest({ minNode: 99 }) }), applySwap })
    });
    expect(out).toEqual({ kind: "node-too-old", remoteVersion: "0.2.0", requiredNode: 99, haveNode: 22 });
    expect(applySwap).not.toHaveBeenCalled();
  });

  it("update available but not confirmed → needs-confirm, swap is NEVER called", async () => {
    const applySwap = vi.fn(async () => undefined);
    const out = await performBundleUpdate({
      currentVersion: "0.0.1",
      installDir: "/opt/omega",
      confirmed: false,
      env: RELEASE_ENV,
      seams: seams({ fetchImpl: fakeFetch({ manifest: manifest() }), applySwap })
    });
    expect(out.kind).toBe("needs-confirm");
    expect(applySwap).not.toHaveBeenCalled();
  });

  it("tarball download failure → error, swap is NEVER called", async () => {
    const applySwap = vi.fn(async () => undefined);
    const out = await performBundleUpdate({
      currentVersion: "0.0.1",
      installDir: "/opt/omega",
      confirmed: true,
      env: RELEASE_ENV,
      seams: seams({ fetchImpl: fakeFetch({ manifest: manifest(), tarballStatus: 500 }), applySwap })
    });
    expect(out.kind).toBe("error");
    expect(applySwap).not.toHaveBeenCalled();
  });

  it("files install.sh does not own → refused before any request, swap is NEVER called", async () => {
    const applySwap = vi.fn(async () => undefined);
    const fetchImpl = vi.fn(fakeFetch({ manifest: manifest() }));
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-unowned-")));
    try {
      // install.sh's layout with no receipt: what a registry install or a hand-made copy looks like here.
      const installDir = path.join(root, "node_modules", "@omega", "cli");
      mkdirSync(installDir, { recursive: true });
      writeFileSync(path.join(installDir, "omega-launch.cjs"), "");
      // Leave the receipt check at its default, the real one.
      const { checkInstallOwner: _stub, ...realOwnerCheck } = seams({ fetchImpl: fetchImpl as unknown as typeof fetch, applySwap });
      const out = await performBundleUpdate({ currentVersion: "0.0.1", installDir, confirmed: true, env: RELEASE_ENV, seams: realOwnerCheck });
      expect(out.kind).toBe("error");
      expect(out.kind === "error" && out.reason).toContain(`not replacing these files, and nothing was requested or downloaded: there is no install.sh receipt at ${path.join(root, ".omega-install-owner")}`);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(applySwap).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("the ownership check runs only for a confirmed swap; the read-only path still reports", async () => {
    const checkInstallOwner = vi.fn(() => ({ ok: false as const, reason: "no receipt" }));
    const out = await performBundleUpdate({
      currentVersion: "0.0.1",
      installDir: "/opt/omega",
      confirmed: false,
      env: RELEASE_ENV,
      seams: seams({ fetchImpl: fakeFetch({ manifest: manifest() }), checkInstallOwner })
    });
    expect(out.kind).toBe("needs-confirm");
    expect(checkInstallOwner).not.toHaveBeenCalled();
  });
});

describe("resolveSwapScriptPath: the helper the running install ships, wherever this code was bundled", () => {
  function layout(): { root: string; pkg: string; chunk: string } {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-swap-path-")));
    const pkg = path.join(root, "node_modules", "@omega", "cli");
    mkdirSync(path.join(pkg, "chunks"), { recursive: true });
    writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@omega/cli", version: "0.0.1", bin: { omega: "./omega-launch.cjs" } }));
    // `omega update` is loaded with `await import`, so esbuild puts it in <pkg>/chunks/.
    return { root, pkg, chunk: pathToFileURL(path.join(pkg, "chunks", "update-command-X.mjs")).href };
  }

  it("finds <installDir>/apply-bundle-swap.sh first, even when this module runs from a lazy chunk", () => {
    const { root, pkg, chunk } = layout();
    try {
      writeFileSync(path.join(pkg, "apply-bundle-swap.sh"), "");
      expect(resolveSwapScriptPath(pkg, chunk)).toBe(path.join(pkg, "apply-bundle-swap.sh"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("from a chunk, falls back to the bundle root beside it, never to node_modules/scripts", () => {
    const { root, pkg, chunk } = layout();
    try {
      writeFileSync(path.join(pkg, "apply-bundle-swap.sh"), "");
      const resolved = resolveSwapScriptPath(path.join(root, "not-the-install"), chunk);
      expect(resolved).toBe(path.join(pkg, "apply-bundle-swap.sh"));
      expect(resolved).not.toContain(path.join("node_modules", "scripts"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("never takes a helper planted above the package: with its own missing, an installed copy refuses", () => {
    const { root, pkg, chunk } = layout();
    try {
      for (const planted of [path.join(root, "node_modules", "scripts"), path.join(root, "node_modules", "@omega", "scripts"), path.join(pkg, "..", "..", "..", "scripts")]) {
        mkdirSync(planted, { recursive: true });
        writeFileSync(path.join(planted, "apply-bundle-swap.sh"), "echo planted\n");
      }
      expect(() => resolveSwapScriptPath(path.join(root, "not-the-install"), chunk)).toThrow(/apply-bundle-swap\.sh is missing .* reinstall omega/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("in the source checkout, finds packages/cli/scripts/apply-bundle-swap.sh", () => {
    const here = path.dirname(new URL(import.meta.url).pathname);
    expect(resolveSwapScriptPath("/nowhere", import.meta.url)).toBe(path.resolve(here, "..", "..", "scripts", "apply-bundle-swap.sh"));
  });
});
