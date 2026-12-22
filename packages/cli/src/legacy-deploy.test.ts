import { createHash, randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { controlPlaneBase } from "@omega/agent-server";
import { controlPlaneTokenStore } from "./deploy-control-plane-token.js";
import { deployCommand } from "./deploy-command.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture(baseUrl = "https://deploy.example/omega") {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "ref2203-legacy-r2-")));
  roots.push(root);
  const project = path.join(root, "project");
  cpSync(
    fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url)),
    project,
    { recursive: true },
  );
  const base = controlPlaneBase(baseUrl);
  // Exact trunk algorithm, not the new store's path calculator.
  const host =
    base.pathname === "/" || base.pathname === ""
      ? base.host
      : `${base.host}_${createHash("sha256").update(base.pathname).digest("hex").slice(0, 16)}`;
  const legacy = path.join(
    project,
    ".omega/deploy/control-plane",
    host,
    "serve-fixture",
    "dep_1",
    "token",
  );
  mkdirSync(path.dirname(legacy), { recursive: true, mode: 0o700 });
  const old = randomUUID();
  writeFileSync(legacy, old, { mode: 0o600 });
  const env = { OMEGA_CONTROL_PLANE_TOKEN: randomUUID() };
  const out: string[] = [];
  const err: string[] = [];
  return {
    root,
    project,
    legacy,
    old,
    env,
    out,
    err,
    run: (json = true) =>
      deployCommand(
        ["--project", project, "--control-plane", baseUrl, ...(json ? ["--json"] : [])],
        { env, print: (line) => out.push(line), printError: (line) => err.push(line) },
      ),
  };
}
function response(status = "live", accessToken?: string) {
  return new Response(
    JSON.stringify({
      id: "dep_1",
      name: "serve-fixture",
      revision: 2,
      status,
      url: status === "live" ? "https://served.example" : null,
      studioUrl: null,
      message: null,
      ...(accessToken === undefined ? {} : { accessToken }),
    }),
    { status: accessToken === undefined ? 200 : 201 },
  );
}
function unbound(store: ReturnType<typeof controlPlaneTokenStore>, legacy: string): boolean {
  try {
    return store.existingFile("dep_1") === null && store.legacyTokenCandidate("dep_1") === legacy;
  } catch {
    return false;
  }
  // A legacy path is metadata only, never a credential attributed to a presumed historical origin.
}

describe("deploy: legacy control-plane token candidate", () => {
  for (const [id, base, json] of [
    ["L2-01", "https://deploy.example/omega", true],
    ["L2-02", "https://deploy.example", false],
    ["L2-03", "HTTPS://DEPLOY.EXAMPLE:443/omega", true],
  ] as const) {
    it(id, async () => {
      const f = fixture(base);
      const before = statSync(f.legacy);
      const parent = statSync(path.dirname(f.legacy));
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => response());
      expect((await f.run(json)) === 0, "L2 token-free legacy redeploy succeeds").toBe(true);
      expect((await f.run(json)) === 0, "L2 idempotent replay retains legacy recovery").toBe(true);
      const output = f.out.join("\n");
      expect(
        output.includes(f.legacy) &&
          output.includes("Legacy token candidate") &&
          output.includes("origin is not recorded"),
        "L2 path and migration note are reported",
      ).toBe(true);
      if (json)
        expect(
          JSON.parse(f.out[0]!).tokenFile === null &&
            JSON.parse(f.out[0]!).legacyTokenCandidate === f.legacy,
          "L2 JSON separates the unbound candidate from tokenFile",
        ).toBe(true);
      const after = statSync(f.legacy);
      expect(
        after.ino === before.ino &&
          after.mtimeMs === before.mtimeMs &&
          after.ctimeMs === before.ctimeMs &&
          statSync(path.dirname(f.legacy)).ctimeMs === parent.ctimeMs &&
          readFileSync(f.legacy, "utf8") === f.old,
        "L2 legacy credential and private parent are not rewritten",
      ).toBe(true);
      expect(
        !existsSync(controlPlaneTokenStore(f.project, base, "serve-fixture").file("dep_1")),
        "L2 fallback never copies credential to new namespace",
      ).toBe(true);
      expect(
        ![f.old, f.env.OMEGA_CONTROL_PLANE_TOKEN].some(
          (needle) => output.includes(needle) || f.err.join("\n").includes(needle),
        ),
        "L2 no credential output",
      ).toBe(true);
    });
  }

  it("L2-04", () => {
    const f = fixture("https://localhost");
    const secure = controlPlaneTokenStore(f.project, "https://localhost", "serve-fixture");
    const plain = controlPlaneTokenStore(f.project, "http://localhost", "serve-fixture");
    expect(unbound(secure, f.legacy), "L2-04 HTTPS does not infer historical ownership").toBe(true);
    expect(
      unbound(plain, f.legacy),
      "L2-04 HTTP also reports metadata without claiming the entry",
    ).toBe(true);
    expect(
      unbound(secure, f.legacy) && readFileSync(f.legacy, "utf8") === f.old,
      "L2-04 candidate observation never changes the legacy file",
    ).toBe(true);
  });

  it("L2-05", () => {
    const f = fixture("https://localhost:8443/omega");
    for (const base of ["http://localhost:8443/omega", "https://localhost:8443/omega"]) {
      expect(
        unbound(controlPlaneTokenStore(f.project, base, "serve-fixture"), f.legacy),
        "L2-05 nondefault port reports an unbound candidate without throwing",
      ).toBe(true);
    }
  });

  it("L2-06", async () => {
    const f = fixture();
    const issued = randomUUID();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => response("live", issued));
    expect((await f.run()) === 0, "L2-06 explicit newly issued token is saved").toBe(true);
    const store = controlPlaneTokenStore(
      f.project,
      "https://deploy.example/omega",
      "serve-fixture",
    );
    expect(
      JSON.parse(f.out[0]!).tokenFile === store.file("dep_1") &&
        store.file("dep_1").includes("origin-v1-"),
      "L2-06 new tokens use only origin-v1",
    ).toBe(true);
    expect(
      store.existingFile("dep_1") === store.file("dep_1") &&
        readFileSync(store.file("dep_1"), "utf8").trim() === issued,
      "L2-06 origin-v1 entry wins over legacy",
    ).toBe(true);
    expect(
      readFileSync(f.legacy, "utf8") === f.old && !f.out.join("\n").includes(issued),
      "L2-06 legacy not overwritten and new token not printed",
    ).toBe(true);
  });

  it("L2-07", async () => {
    const f = fixture();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => response("failed"));
    expect(
      (await f.run()) !== 0 &&
        f.err.join("\n").includes(f.legacy) &&
        f.err.join("\n").includes("Legacy token candidate"),
      "L2-07 failed redeploy preserves recovery path and migration note",
    ).toBe(true);
  });

  it("L2-08", () => {
    const f = fixture("https://deploy.example/omega");
    const namespace = path.basename(path.dirname(path.dirname(path.dirname(f.legacy))));
    expect(
      unbound(controlPlaneTokenStore(f.project, `https://${namespace}`, "serve-fixture"), f.legacy),
      "L2-08 root-host alias is only a candidate, never a bound credential",
    ).toBe(true);
  });

  it("L2-09", () => {
    const f = fixture();
    const target = path.join(f.root, "untouched");
    writeFileSync(target, f.old, { mode: 0o600 });
    rmSync(f.legacy);
    symlinkSync(target, f.legacy);
    let refused = false;
    try {
      controlPlaneTokenStore(
        f.project,
        "https://deploy.example/omega",
        "serve-fixture",
      ).legacyTokenCandidate("dep_1");
    } catch (error) {
      refused = (error as NodeJS.ErrnoException).code === "ELOOP";
    }
    expect(
      refused && readFileSync(target, "utf8") === f.old,
      "L2-09 legacy symlink is not followed",
    ).toBe(true);
  });

  it("L2-10", () => {
    const f = fixture("https://deploy.example:8443/omega");
    const store = controlPlaneTokenStore(
      f.project,
      "https://deploy.example:8443/omega",
      "serve-fixture",
    );
    const issued = randomUUID();
    store.save(issued, "dep_1");
    expect(
      store.existingFile("dep_1") === store.file("dep_1") &&
        readFileSync(f.legacy, "utf8") === f.old,
      "L2-10 bound entry bypasses unrelated ambiguous legacy namespace",
    ).toBe(true);
  });

  it("L2-11", () => {
    const f = fixture();
    const store = controlPlaneTokenStore(f.project, "https://deploy.example", "serve-fixture");
    const issued = randomUUID();
    const bound = store.save(issued, "dep_1");
    const reservedHost = path.basename(path.dirname(path.dirname(path.dirname(bound))));
    expect(
      controlPlaneTokenStore(
        f.project,
        `https://${reservedHost}`,
        "serve-fixture",
      ).legacyTokenCandidate("dep_1") === null,
      "L2-11 legacy lookup cannot alias an origin-v1 namespace",
    ).toBe(true);
    expect(
      readFileSync(bound, "utf8").trim() === issued,
      "L2-11 bound origin entry is untouched",
    ).toBe(true);
  });
});
