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
import { deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";
import { controlPlaneTokenStore } from "./deploy-control-plane-token.js";

const publication = vi.hoisted(() => ({
  beforeLink: undefined as ((target: import("node:fs").PathLike) => void) | undefined,
}));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    linkSync: (from: import("node:fs").PathLike, to: import("node:fs").PathLike) => {
      publication.beforeLink?.(to);
      return actual.linkSync(from, to);
    },
  };
});

// Synthetic, runtime-only values. All assertions expose booleans and fixed messages, never fixtures.
const roots: string[] = [];
afterEach(() => {
  publication.beforeLink = undefined;
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture(writtenAt: string, requestedAt = writtenAt) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "ref2203-lt3-")));
  roots.push(root);
  const project = path.join(root, "project");
  cpSync(
    fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url)),
    project,
    { recursive: true },
  );
  const base = controlPlaneBase(writtenAt);
  // Independent trunk algorithm deliberately has no scheme or provenance field.
  const host =
    base.pathname === "/" || base.pathname === ""
      ? base.host
      : `${base.host}_${createHash("sha256").update(base.pathname).digest("hex").slice(0, 16)}`;
  const candidate = path.join(
    project,
    ".omega/deploy/control-plane",
    host,
    "serve-fixture",
    "dep_1",
    "token",
  );
  mkdirSync(path.dirname(candidate), { recursive: true, mode: 0o700 });
  const value = randomUUID();
  writeFileSync(candidate, value, { mode: 0o600 });
  const management = randomUUID();
  const out: string[] = [];
  const err: string[] = [];
  const args = [
    "--project",
    project,
    "--control-plane",
    requestedAt,
    "--name",
    "serve-fixture",
    "--json",
  ];
  const run = (
    extra: string[] = [],
    env: NodeJS.ProcessEnv = { OMEGA_CONTROL_PLANE_TOKEN: management },
  ) =>
    deployCommand([...args, ...extra], {
      env,
      print: (line) => out.push(line),
      printError: (line) => err.push(line),
    });
  const store = () => controlPlaneTokenStore(project, requestedAt, "serve-fixture");
  return { root, project, candidate, value, management, out, err, args, run, store };
}
function response(extra: Record<string, unknown> = {}, status = 200) {
  return new Response(
    JSON.stringify({
      id: "dep_1",
      name: "serve-fixture",
      revision: 2,
      status: "live",
      url: "https://served.example",
      studioUrl: null,
      message: null,
      ...extra,
    }),
    { status },
  );
}
function clean(f: ReturnType<typeof fixture>, needles: string[] = []) {
  const output = [...f.out, ...f.err].join("\n");
  expect(
    ![f.value, f.management, ...needles].some((value) => output.includes(value)),
    "LT3 output is value-free",
  ).toBe(true);
}
function candidateOnly(f: ReturnType<typeof fixture>) {
  const view = JSON.parse(f.out.at(-1)!) as Record<string, unknown>;
  expect(
    view.status === "live" && view.tokenFile === null && view.legacyTokenCandidate === f.candidate,
    "LT3 completed result reports only an unbound candidate",
  ).toBe(true);
  expect(
    typeof view.tokenNotice === "string" &&
      view.tokenNotice.includes("saved by an earlier version") &&
      view.tokenNotice.includes("origin is not recorded") &&
      view.tokenNotice.includes("--token-file"),
    "LT3 fixed note gives explicit adoption route",
  ).toBe(true);
  expect(
    !existsSync(f.store().file("dep_1")) && readFileSync(f.candidate, "utf8") === f.value,
    "LT3 observation neither reads for use nor migrates the legacy credential",
  ).toBe(true);
  clean(f);
}

describe("deploy: a legacy control-plane token candidate", () => {
  for (const [id, written, requested] of [
    ["LT3-01", "http://localhost", "https://localhost"],
    ["LT3-02", "https://localhost", "http://localhost"],
    ["LT3-03", "https://deploy.example:8443/omega", "https://deploy.example:8443/omega"],
    ["LT3-04", "https://deploy.example/omega", "HTTPS://DEPLOY.EXAMPLE:443/omega"],
    ["LT3-05", "http://localhost:8443/omega", "https://localhost:8443/omega"],
  ] as const)
    it(id, async () => {
      const f = fixture(written, requested);
      const before = statSync(f.candidate);
      let sentOnlyManagement = true;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
        sentOnlyManagement &&=
          new Headers(init?.headers).get("authorization") === `Bearer ${f.management}`;
        return response();
      });
      expect(
        (await f.run()) === 0 && (await f.run()) === 0,
        "LT3 successful replay remains successful",
      ).toBe(true);
      candidateOnly(f);
      const after = statSync(f.candidate);
      expect(
        sentOnlyManagement &&
          before.ino === after.ino &&
          before.ctimeMs === after.ctimeMs &&
          before.mtimeMs === after.mtimeMs,
        "LT3 recovery never uses or rewrites the unselected credential",
      ).toBe(true);
    });

  for (const [id, reverse] of [
    ["LT3-06", false],
    ["LT3-07", true],
  ] as const)
    it(id, async () => {
      const base = controlPlaneBase("https://deploy.example/omega");
      const alias = `https://${base.host}_${createHash("sha256").update(base.pathname).digest("hex").slice(0, 16)}`;
      const f = fixture(reverse ? alias : base.href, reverse ? base.href : alias);
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => response());
      expect((await f.run()) === 0, "LT3 alias metadata cannot fail a successful operation").toBe(
        true,
      );
      candidateOnly(f);
    });

  for (const [id, action] of [
    ["LT3-08", "deploy"],
    ["LT3-09", "status"],
    ["LT3-10", "teardown"],
  ] as const)
    it(id, async () => {
      const f = fixture("https://deploy.example:8443/omega");
      let calls = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        calls++;
        return response();
      });
      const args = [
        ...(action === "deploy" ? [] : [action]),
        ...f.args,
        ...(action === "teardown" ? ["--yes"] : []),
      ];
      let typed = false;
      try {
        parseDeployArgs(args, f.root, {});
      } catch (error) {
        typed =
          error instanceof Error &&
          error.name === "LegacyControlPlaneTokenSelectionError" &&
          (error as NodeJS.ErrnoException).code === "ELEGACYTOKENUNBOUND" &&
          error.message.includes(f.candidate) &&
          error.message.includes("--token-file");
      }
      const code = await deployCommand(args, {
        env: {},
        print: (line) => f.out.push(line),
        printError: (line) => f.err.push(line),
      });
      expect(
        typed && code === 1 && calls === 0 && f.out.length === 0,
        "LT3 token-needed commands refuse with typed adoption guidance before any network call",
      ).toBe(true);
      clean(f);
    });

  for (const [id, base] of [
    ["LT3-11", "https://deploy.example:8443/omega"],
    ["LT3-12", "https://localhost"],
  ] as const)
    it(id, async () => {
      const f = fixture(base === "https://localhost" ? "http://localhost" : base, base);
      const before = statSync(f.candidate);
      let sentSelected = false;
      let noRedirect = false;
      let copiedEarly = false;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
        sentSelected = new Headers(init?.headers).get("authorization") === `Bearer ${f.value}`;
        noRedirect = init?.redirect === "manual";
        copiedEarly ||= existsSync(f.store().file("dep_1"));
        return response();
      });
      expect(
        (await f.run(["--token-file", f.candidate], {})) === 0,
        "LT3 explicit selected-file operation succeeds",
      ).toBe(true);
      const view = JSON.parse(f.out[0]!);
      const bound = f.store().file("dep_1");
      expect(
        sentSelected &&
          noRedirect &&
          !copiedEarly &&
          view.tokenFile === bound &&
          bound !== f.candidate &&
          view.legacyTokenCandidate == null,
        "LT3 adoption is after verified same-origin success and reports only origin-v1",
      ).toBe(true);
      expect(
        existsSync(bound) &&
          readFileSync(bound, "utf8").trim() === f.value &&
          (statSync(bound).mode & 0o777) === 0o600,
        "LT3 explicit adoption copies authenticated bytes into a private new inode",
      ).toBe(true);
      expect(
        statSync(f.candidate).ino === before.ino &&
          statSync(f.candidate).ctimeMs === before.ctimeMs &&
          readFileSync(f.candidate, "utf8") === f.value,
        "LT3 adoption leaves the earlier file unchanged",
      ).toBe(true);
      clean(f);
    });

  it("LT3-13", async () => {
    const f = fixture("https://deploy.example:8443/omega");
    const file = path.join(f.root, "selected");
    writeFileSync(file, f.management, { mode: 0o600 });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => response());
    expect(
      (await f.run(["--token-file", file], {})) === 0,
      "LT3 unrelated explicit management credential does not authorize adoption",
    ).toBe(true);
    candidateOnly(f);
  });

  it("LT3-14", async () => {
    const f = fixture("https://deploy.example:8443/omega");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      response({ error: { message: "refused" } }, 403),
    );
    expect(
      (await f.run(["--token-file", f.candidate], {})) === 1 &&
        !existsSync(f.store().file("dep_1")),
      "LT3 failed authentication never binds a legacy credential",
    ).toBe(true);
    clean(f);
  });

  it("LT3-15", async () => {
    const f = fixture("https://deploy.example:8443/omega");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      response({ name: "another-name" }),
    );
    expect(
      (await f.run(["--token-file", f.candidate], {})) === 0 &&
        !existsSync(f.store().file("dep_1")),
      "LT3 mismatched returned identity is not authority to adopt",
    ).toBe(true);
    expect(
      JSON.parse(f.out[0]!).tokenFile === null,
      "LT3 identity mismatch cannot advertise an associated credential",
    ).toBe(true);
    clean(f);
  });

  it("LT3-16", async () => {
    const f = fixture("https://deploy.example:8443/omega");
    const issued = randomUUID();
    const bound = f.store().save(issued, "dep_1");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => response());
    expect(
      (await f.run(["--token-file", f.candidate], {})) === 0 &&
        JSON.parse(f.out[0]!).tokenFile === bound &&
        readFileSync(bound, "utf8").trim() === issued,
      "LT3 existing origin-bound credential takes precedence over adoption",
    ).toBe(true);
    clean(f, [issued]);
  });

  it("LT3-17", async () => {
    const f = fixture("https://deploy.example:8443/omega");
    const issued = randomUUID();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      response({ accessToken: issued }, 201),
    );
    expect(
      (await f.run(["--token-file", f.candidate], {})) === 0 &&
        readFileSync(f.store().file("dep_1"), "utf8").trim() === issued,
      "LT3 freshly issued token wins over selected legacy bytes",
    ).toBe(true);
    clean(f, [issued]);
  });

  it("LT3-18", async () => {
    const f = fixture("https://deploy.example:8443/omega");
    const outside = path.join(f.root, "untouched");
    writeFileSync(outside, f.value, { mode: 0o600 });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      rmSync(f.candidate);
      symlinkSync(outside, f.candidate);
      return response();
    });
    expect(
      (await f.run()) === 0 &&
        JSON.parse(f.out[0]!).status === "live" &&
        JSON.parse(f.out[0]!).tokenFile === null,
      "LT3 unsafe recovery metadata cannot turn completed remote success into failure",
    ).toBe(true);
    expect(
      readFileSync(outside, "utf8") === f.value && f.err.length === 0,
      "LT3 unsafe candidate is not followed or printed as a credential",
    ).toBe(true);
    clean(f);
  });

  it("LT3-19", async () => {
    const f = fixture("https://deploy.example:8443/omega");
    const bound = f.store().file("dep_1");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      mkdirSync(bound, { recursive: true });
      return response();
    });
    expect(
      (await f.run(["--token-file", f.candidate], {})) === 0 &&
        JSON.parse(f.out[0]!).status === "live" &&
        JSON.parse(f.out[0]!).tokenFile === null,
      "LT3 local recovery failure does not replace the successful remote result",
    ).toBe(true);
    expect(
      readFileSync(f.candidate, "utf8") === f.value && f.err.length === 0,
      "LT3 failed recovery leaves the selected file intact",
    ).toBe(true);
    clean(f);
  });

  it("LT3-20", async () => {
    const f = fixture("https://deploy.example:8443/omega");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      response({ status: "failed", url: null, message: "build failed" }),
    );
    expect(
      (await f.run()) === 1 &&
        f.err.join("\n").includes("build failed") &&
        f.err.join("\n").includes(f.candidate) &&
        !f.err.join("\n").includes("ELEGACYTOKENAMBIGUOUS"),
      "LT3 failure retains remote status plus value-free candidate guidance",
    ).toBe(true);
    clean(f);
  });

  it("LT3-21", () => {
    const f = fixture("https://deploy.example/omega");
    const store = f.store();
    expect(
      store.existingFile("dep_1") === null,
      "LT3 storage lookup never returns legacy as tokenFile",
    ).toBe(true);
    const help = deployHelp();
    expect(
      help.includes("legacyTokenCandidate") &&
        help.includes("origin is not recorded") &&
        help.includes("--token-file") &&
        help.includes("origin-v1") &&
        !help.includes("ELEGACYTOKENAMBIGUOUS"),
      "LT3 help states the executable explicit recovery contract",
    ).toBe(true);
  });

  it("LT3-22", async () => {
    const f = fixture("https://deploy.example:8443/omega");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => response());
    const code = await deployCommand(
      f.args.filter((arg) => arg !== "--json"),
      {
        env: { OMEGA_CONTROL_PLANE_TOKEN: f.management },
        print: (line) => f.out.push(line),
        printError: (line) => f.err.push(line),
      },
    );
    const output = f.out.join("\n");
    expect(
      code === 0 &&
        output.includes(f.candidate) &&
        output.includes("Legacy token candidate") &&
        output.includes("origin is not recorded") &&
        !output.includes("send its contents as Authorization"),
      "LT3 text output never instructs bearer use of an unbound candidate",
    ).toBe(true);
    clean(f);
  });

  it("LT3-23", async () => {
    const f = fixture("https://deploy.example/omega", "https://deploy.example/other");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => response());
    expect(
      (await f.run()) === 0 &&
        JSON.parse(f.out[0]!).tokenFile === null &&
        JSON.parse(f.out[0]!).legacyTokenCandidate == null,
      "LT3 another base-path entry is never automatically selected",
    ).toBe(true);
    clean(f);
  });

  it("LT3-24", async () => {
    const f = fixture("http://localhost", "https://localhost");
    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      calls++;
      return response();
    });
    const args = ["--project", f.project, "--control-plane", "https://localhost", "--json"];
    const code = await deployCommand(args, {
      env: {},
      print: (line) => f.out.push(line),
      printError: (line) => f.err.push(line),
    });
    expect(
      code === 1 &&
        calls === 0 &&
        f.err.join("\n").includes("ELEGACYTOKENUNBOUND") &&
        f.err.join("\n").includes(f.candidate),
      "LT3 default-name deploy also reports the missing explicit legacy selection before requests",
    ).toBe(true);
    clean(f);
  });

  it("LT3-25", async () => {
    const f = fixture("https://deploy.example:8443/omega");
    const replacement = randomUUID();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      writeFileSync(f.candidate, replacement, { mode: 0o600 });
      return response();
    });
    expect(
      (await f.run(["--token-file", f.candidate], {})) === 0 &&
        readFileSync(f.store().file("dep_1"), "utf8").trim() === f.value &&
        readFileSync(f.candidate, "utf8") === replacement,
      "LT3 adoption copies authenticated selected bytes, not a later unverified file generation",
    ).toBe(true);
    clean(f, [replacement]);
  });

  it("LT3-26", async () => {
    const f = fixture("https://deploy.example:8443/omega");
    const newer = randomUUID();
    let raced = false;
    publication.beforeLink = (target) => {
      raced = true;
      writeFileSync(target, newer, { flag: "wx", mode: 0o600 });
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => response());
    expect(
      (await f.run(["--token-file", f.candidate], {})) === 0 &&
        raced &&
        readFileSync(f.store().file("dep_1"), "utf8").trim() === newer,
      "LT3 adoption cannot overwrite a newer credential published after the absence check",
    ).toBe(true);
    clean(f, [newer]);
  });

  it("LT3-27", async () => {
    const f = fixture("https://deploy.example:8443/omega");
    let managementOnly = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      managementOnly =
        new Headers(init?.headers).get("authorization") === `Bearer ${f.management}` &&
        init?.redirect === "manual";
      return managementOnly
        ? response()
        : response({ error: { message: "wrong-purpose bearer" } }, 403);
    });
    expect(
      (await f.run(["--token-file", f.candidate])) === 0 && managementOnly,
      "LT3 a selected deployment-access credential can be adopted with separate environment management authentication",
    ).toBe(true);
    expect(
      readFileSync(f.store().file("dep_1"), "utf8").trim() === f.value &&
        JSON.parse(f.out[0]!).tokenFile === f.store().file("dep_1"),
      "LT3 separate management bearer is never copied into the deployment access slot",
    ).toBe(true);
    expect(
      deployHelp().includes("separate management authentication") &&
        JSON.parse(f.out[0]!).tokenNotice.includes("authenticated operation"),
      "LT3 adoption help and completion distinguish management authority from selected access bytes",
    ).toBe(true);
    clean(f);
  });

  it("LT3-28", async () => {
    const f = fixture("https://deploy.example:8443/omega");
    const file = path.join(f.root, "dep_1", "token");
    mkdirSync(path.dirname(file));
    writeFileSync(file, f.management, { mode: 0o600 });
    rmSync(f.candidate);
    symlinkSync(file, f.candidate);
    let authenticated = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      authenticated = new Headers(init?.headers).get("authorization") === `Bearer ${f.management}`;
      return response();
    });
    expect(
      (await f.run(["--token-file", file], { OMEGA_CONTROL_PLANE_TOKEN: "" })) === 0 &&
        authenticated &&
        JSON.parse(f.out[0]!).tokenFile === null,
      "LT3 unrelated explicit management files retain precedence and unsafe legacy metadata cannot block them",
    ).toBe(true);
    clean(f);
  });

  it("LT3-29", async () => {
    const f = fixture("https://deploy.example:8443/omega");
    const other = path.join(path.dirname(path.dirname(f.candidate)), "dep_2", "token");
    const otherValue = randomUUID();
    mkdirSync(path.dirname(other));
    writeFileSync(other, otherValue, { mode: 0o600 });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => response({ id: "dep_2" }));
    expect(
      (await f.run(["--token-file", f.candidate])) === 0 &&
        JSON.parse(f.out[0]!).tokenFile === null &&
        JSON.parse(f.out[0]!).legacyTokenCandidate === other,
      "LT3 explicit selection does not authorize adopting a different returned deployment id",
    ).toBe(true);
    expect(
      !existsSync(f.store().file("dep_1")) && !existsSync(f.store().file("dep_2")),
      "LT3 mismatched deployment ids leave both origin slots absent",
    ).toBe(true);
    clean(f, [otherValue]);
  });

  it("LT3-30", async () => {
    const f = fixture("https://origin-v1-archive.example");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => response());
    expect(
      (await f.run()) === 0,
      "LT3 only an exact reserved origin-v1 digest namespace is excluded from legacy discovery",
    ).toBe(true);
    candidateOnly(f);
  });
});
