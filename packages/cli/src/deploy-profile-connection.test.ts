import { createServer } from "node:http";
import { readFileSync, unlinkSync } from "node:fs";
import {
  chmod,
  copyFile,
  cp,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACTIONS,
  deployCommand,
  parseDeployArgs,
  parseDeployArgsWithConnection,
  type DeployCommandIo,
} from "./deploy-command.js";
import {
  captureProfileRequester,
  createProfile,
  loadProfileRegistry,
  profileHome,
  profilesRegistryPath,
  setActiveProfile,
  setProfileConnection,
} from "./chat/profiles.js";
import { ownField, splitLiteral } from "./own-fields.js";
import {
  DEPLOY_PROFILE_FALLBACK,
  resolveDeployProfileConnection,
} from "./deploy-profile-connection.js";
import { VERBS as DOMAINS_VERBS } from "./deploy-domains.js";
import { VERBS as ALERTS_VERBS } from "./deploy-alerts.js";
import { VERBS as RUN_LIMITS_VERBS } from "./deploy-run-limits.js";
import { GITHUB_VERBS, PREVIEWS_VERBS } from "./deploy-github.js";
import { deployOpenCommand } from "./deploy-open.js";
import * as profileTokenReader from "./profile-token-file.js";
import { controlPlaneTokenStore } from "./deploy-control-plane-token.js";

const PROFILE_TOKEN = "profile-fixture-token-0123456789",
  FLAG_TOKEN = "flag-fixture-token-0123456789012";
const STUDIO_TOKEN = "studio-fixture-token-0123456789";
const CP = "http://127.0.0.1:18431",
  OTHER = "http://127.0.0.1:18432";
const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture(
  answer: (url: string) => unknown = () => ({ deployments: [] }),
  legacy = false,
  registry: "override" | "default" = "override",
) {
  const root = resolve("../../.omega/profile-deploy-wiring-r4/tests");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-"));
  dirs.push(dir);
  if (registry === "default") {
    vi.stubEnv("HOME", dir);
    vi.stubEnv("OMEGA_HOME", undefined);
  }
  const env: NodeJS.ProcessEnv = registry === "default" ? {} : { OMEGA_HOME: join(dir, "home") };
  createProfile({ name: "active", env });
  createProfile({ name: "other", env });
  setActiveProfile(env, "active");
  const requester = captureProfileRequester(env),
    cpFile = join(profileHome(env), "management");
  const studioFile = join(profileHome(env), "studio"),
    flagFile = join(dir, "flag-token");
  await writeFile(studioFile, STUDIO_TOKEN, { mode: 0o600 });
  await writeFile(cpFile, ` ${PROFILE_TOKEN}\n`, { mode: 0o600 });
  await writeFile(flagFile, FLAG_TOKEN, { mode: 0o644 });
  await chmod(flagFile, 0o644);
  const connection = (file = cpFile, controlPlane = CP) =>
    setProfileConnection(
      env,
      "active",
      {
        studioServer: SERVED,
        tokenFile: studioFile,
        controlPlane,
        ...(legacy ? {} : { controlPlaneTokenFile: file }),
      },
      requester,
    );
  connection();
  setProfileConnection(
    env,
    "other",
    { controlPlane: OTHER, tokenFile: join(dir, "missing") },
    { name: "default", role: "operator" },
  );
  const seen: { url: string; authorization: string | null }[] = [];
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    seen.push({
      url: String(input),
      authorization: new Headers(
        init !== undefined && Object.hasOwn(init, "headers")
          ? ownField(init, "headers")
          : undefined,
      ).get("authorization"),
    });
    return new Response(JSON.stringify(answer(String(input))), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  const run = async (...args: string[]) => {
    const out: string[] = [],
      err: string[] = [];
    const io: DeployCommandIo = {
      env,
      print: (line) => {
        out.push(line);
      },
      printError: (line) => {
        err.push(line);
      },
    };
    const code = await deployCommand(args, io);
    return { code, out, err };
  };
  const target = async (region?: string) => {
    expect(
      (
        await run(
          "target",
          "add",
          "saved",
          "--control-plane",
          OTHER,
          "--token-file",
          flagFile,
          ...(region === undefined ? [] : ["--region", region]),
        )
      ).code,
    ).toBe(0);
    expect((await run("target", "use", "saved")).code).toBe(0);
  };
  return {
    dir,
    env,
    cpFile,
    studioFile,
    flagFile,
    requester,
    connection,
    seen,
    fetch,
    run,
    target,
  };
}

function source(result: { out: string[]; err: string[] }, expected?: "profile") {
  expect(result.err).toEqual(expected === undefined ? [] : [expected]);
  expect([...result.out, ...result.err].join("\n")).not.toContain(STUDIO_TOKEN);
  expect([...result.out, ...result.err].join("\n")).not.toContain(PROFILE_TOKEN);
  expect([...result.out, ...result.err].join("\n")).not.toContain(FLAG_TOKEN);
}

const SERVED = "http://127.0.0.1:18433",
  SERVER_TOKEN = "deployment-fixture-token-0123456789";
const SURFACES = (
  [
    ["cron", "list"],
    ["threads", "list"],
    ["runs", "list"],
    ["github", "repos"],
    ["github", "status"],
    ["previews"],
  ] as const
).map((args) => ({ args }));
async function surfaceFixture() {
  const f = await fixture((url) => {
    const route = new URL(url).pathname;
    if (route === "/workspace/deployments")
      return {
        deployments: [
          { id: "d1", name: "sample", revision: 1, status: "live", url: SERVED, studioUrl: null },
        ],
      };
    if (route === "/workspace/github/installations") return [];
    if (route === "/workspace/deployments/d1/source/github") return { connected: false };
    if (route === "/workspace/deployments/d1/previews") return [];
    if (route === "/studio/v1/info") return { server: { name: "omega serve" } };
    if (route === "/studio/v1/crons") return { crons: [], limit: 50 };
    if (route === "/studio/v1/threads") return { threads: [] };
    if (route === "/studio/v1/runs") return { runs: [] };
    throw new Error("Unexpected synthetic fixture route");
  });
  controlPlaneTokenStore(f.dir, CP, "sample").save(SERVER_TOKEN, "d1");
  controlPlaneTokenStore(f.dir, OTHER, "sample").save(SERVER_TOKEN, "d1");
  const flags = (args: readonly string[]) => [
    "--name",
    "sample",
    "--json",
    ...(["cron", "threads", "runs"].includes(args[0]!) ? ["--project", f.dir] : []),
  ];
  return { ...f, flags };
}

describe("profile connections across remote deploy surfaces", () => {
  it.each(SURFACES)(
    "keeps explicit credentials ahead of the profile for $args",
    async ({ args }) => {
      const f = await surfaceFixture();
      await f.target();
      await chmod(f.cpFile, 0o644);
      const result = await f.run(
        ...args,
        ...f.flags(args),
        "--control-plane",
        OTHER,
        "--token-file",
        f.flagFile,
      );
      expect(result.code).toBe(0);
      source(result);
      const resource = args[0];
      const routes =
        resource === "github" && args[1] === "repos"
          ? ["/workspace/github/installations"]
          : [
              "/workspace/deployments",
              ...(resource === "github"
                ? ["/workspace/deployments/d1/source/github"]
                : resource === "previews"
                  ? ["/workspace/deployments/d1/previews"]
                  : []),
            ];
      expect(f.seen).toEqual([
        ...routes.map((route) => ({ url: OTHER + route, authorization: `Bearer ${FLAG_TOKEN}` })),
        ...(["cron", "threads", "runs"].includes(resource)
          ? [
              {
                url: `${SERVED}/studio/v1/${resource === "cron" ? "crons" : resource}`,
                authorization: `Bearer ${SERVER_TOKEN}`,
              },
            ]
          : []),
      ]);
    },
  );
  it.each(SURFACES)("preserves legacy implicit-target behavior for $args", async ({ args }) => {
    const f = await surfaceFixture(),
      read = vi.spyOn(profileTokenReader, "readProfileTokenFile");
    await f.target();
    for (const selection of ["default", "ambient"]) {
      if (selection === "ambient") {
        expect((await f.run("target", "use", "--none")).code).toBe(0);
        f.env.OMEGA_DEPLOY_TARGET = "saved";
      }
      f.seen.length = 0;
      const result = await f.run(...args, ...f.flags(args));
      if (args[0] === "github" || args[0] === "previews") {
        expect(result.code).toBe(0);
        source(result);
        expect(f.seen.length).toBeGreaterThan(0);
        expect(
          f.seen.every(
            (r) => r.url.startsWith(OTHER) && r.authorization === `Bearer ${FLAG_TOKEN}`,
          ),
        ).toBe(true);
      } else {
        expect(result).toEqual({
          code: 1,
          out: [],
          err: [
            `omega deploy ${args[0] === "cron" ? "cron" : args.join(" ")} needs a deployment: --control-plane <url> --name <name>, or --url <served url> --token-file <path>.`,
          ],
        });
        expect(f.seen).toEqual([]);
      }
    }
    expect(read).not.toHaveBeenCalled();
  });
  it.each(["cron", "threads", "runs"])(
    "does not inject a profile control plane or token into direct %s",
    async (group) => {
      const f = await surfaceFixture();
      await chmod(f.cpFile, 0o644);
      await f.target();
      const result = await f.run(
        group,
        "list",
        "--url",
        SERVED,
        "--token-file",
        f.flagFile,
        "--json",
      );
      expect(result.code).toBe(0);
      expect(result.err).toEqual([]);
      expect(f.seen.length).toBeGreaterThan(0);
      expect(
        f.seen.every(
          (request) =>
            request.url.startsWith(SERVED) && request.authorization === `Bearer ${FLAG_TOKEN}`,
        ),
      ).toBe(true);
      f.seen.length = 0;
      expect(await f.run(group, "list", "--url", SERVED)).toEqual({
        code: 1,
        out: [],
        err: ["--url needs --token-file <path>: the file that holds that server's token."],
      });
      expect(f.seen).toEqual([]);
    },
  );
});

// One representative invocation per remote management family that falls back as list does. With the default fixture
// (an empty deployment list) each sends exactly one request: the name lookup, or the family's own unnamed route.
const LOOKUP = "/workspace/deployments";
const REMOTE_SURFACES: readonly {
  verb: string;
  args: readonly string[];
  route: string;
  named: boolean;
}[] = [
  { verb: "restart", args: ["restart", "--yes"], route: LOOKUP, named: true },
  { verb: "redeploy", args: ["redeploy", "--yes"], route: LOOKUP, named: true },
  { verb: "scale --events", args: ["scale", "--events"], route: LOOKUP, named: true },
  { verb: "sizes", args: ["sizes"], route: `${LOOKUP}/sizes?includeGpu=1`, named: false },
  { verb: "events", args: ["events"], route: LOOKUP, named: true },
  { verb: "run-history", args: ["run-history"], route: LOOKUP, named: true },
  { verb: "domains list", args: ["domains", "list"], route: LOOKUP, named: true },
  { verb: "domains add", args: ["domains", "add", "app.example.com"], route: LOOKUP, named: true },
  { verb: "alerts list", args: ["alerts", "list"], route: LOOKUP, named: true },
  { verb: "run-limits show", args: ["run-limits", "show"], route: LOOKUP, named: true },
  { verb: "github status", args: ["github", "status"], route: LOOKUP, named: true },
  {
    verb: "github repos",
    args: ["github", "repos"],
    route: "/workspace/github/installations",
    named: true,
  },
  {
    verb: "github rotate-secret",
    args: ["github", "rotate-secret", "--yes"],
    route: LOOKUP,
    named: true,
  },
  { verb: "previews list", args: ["previews"], route: LOOKUP, named: true },
];
const NAMED_REMOTE_SURFACES = REMOTE_SURFACES.filter((surface) => surface.named).map(
  ({ verb, args }) => ({ verb, args: [...args] }),
);
const remoteArgv = (surface: (typeof REMOTE_SURFACES)[number]) => [
  ...surface.args,
  ...(surface.named ? ["--name", "sample"] : []),
];
const BINDING_SURFACES = [
  ...[
    ["list"],
    ["status"],
    ["status", "--watch"],
    ["teardown", "--yes"],
    ["logs"],
    ["revisions"],
    ["metrics"],
    ["open"],
    ["rollback", "1", "--yes"],
    ["sbom"],
    ["vulnerabilities"],
  ].map((args) => ({ verb: args[0]!, args })),
  ...NAMED_REMOTE_SURFACES,
];
const BINDING_REFUSAL =
  "Profile token rule: pass --control-plane <url> with --token-file or OMEGA_CONTROL_PLANE_TOKEN, or drop that credential to use the profile token.";

describe("profile deploy symmetric credential binding", () => {
  it.each(BINDING_SURFACES)("never opens the Studio tokenFile on $args", async ({ args }) => {
    const f = await fixture(undefined, true),
      read = vi.spyOn(profileTokenReader, "readProfileTokenFile");
    expect(await f.run(...args, "--name", "sample")).toEqual({
      code: 2,
      out: [],
      err: ["Profile token rule: the profile is missing controlPlaneTokenFile."],
    });
    expect(read).not.toHaveBeenCalled();
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "requires controlPlane before credential I/O (dedicated file present: %s)",
    async (dedicated) => {
      const f = await fixture(undefined, true),
        read = vi.spyOn(profileTokenReader, "readProfileTokenFile");
      setProfileConnection(
        f.env,
        "active",
        { tokenFile: f.studioFile, ...(dedicated ? { controlPlaneTokenFile: f.cpFile } : {}) },
        f.requester,
      );
      expect(await f.run("list")).toEqual({
        code: 2,
        out: [],
        err: ["Profile token rule: the profile is missing controlPlane."],
      });
      expect(read).not.toHaveBeenCalled();
      expect(f.fetch).not.toHaveBeenCalled();
    },
  );

  it.each(
    NAMED_REMOTE_SURFACES.flatMap((surface) =>
      [false, true].map((dedicated) => ({ ...surface, dedicated })),
    ),
  )(
    "requires controlPlane before credential I/O for $verb (dedicated file present: $dedicated)",
    async ({ args, dedicated }) => {
      const f = await fixture(undefined, true),
        read = vi.spyOn(profileTokenReader, "readProfileTokenFile");
      setProfileConnection(
        f.env,
        "active",
        { tokenFile: f.studioFile, ...(dedicated ? { controlPlaneTokenFile: f.cpFile } : {}) },
        f.requester,
      );
      expect(await f.run(...args, "--name", "sample")).toEqual({
        code: 2,
        out: [],
        err: ["Profile token rule: the profile is missing controlPlane."],
      });
      expect(read).not.toHaveBeenCalled();
      expect(f.fetch).not.toHaveBeenCalled();
    },
  );

  it.each(["same path", "symlink", "hard link", "byte copy", "same value with different padding"])(
    "refuses %s at deployment use before any request",
    async (kind) => {
      const f = await fixture();
      if (kind === "same path") {
        // A registry written before set-time validation must still be safe to use.
        const registry = loadProfileRegistry(f.env);
        await writeFile(
          profilesRegistryPath(f.env),
          JSON.stringify({
            ...registry,
            profiles: registry.profiles.map((record) =>
              record.name === "active"
                ? {
                    ...record,
                    connection: {
                      controlPlane: CP,
                      tokenFile: f.studioFile,
                      controlPlaneTokenFile: f.studioFile,
                    },
                  }
                : record,
            ),
          }),
        );
      } else if (kind === "byte copy") {
        await copyFile(f.studioFile, f.cpFile);
      } else if (kind === "same value with different padding") {
        await writeFile(f.cpFile, ` ${STUDIO_TOKEN}\n`);
      } else {
        // The configured paths were independent when saved. Change their relation at use time.
        await rm(f.cpFile);
        if (kind === "symlink") await symlink(f.studioFile, f.cpFile);
        else await link(f.studioFile, f.cpFile);
      }
      const result = await f.run("list");
      expect(f.seen.length).toBe(0);
      expect(result.code).toBe(2);
      expect(result.out.length).toBe(0);
      expect(result.err.length).toBe(1);
      const message = result.err.join("\n");
      expect(message.includes("tokenFile") && message.includes("controlPlaneTokenFile")).toBe(true);
      expect([f.dir, STUDIO_TOKEN, PROFILE_TOKEN].some((hidden) => message.includes(hidden))).toBe(
        false,
      );
    },
  );

  it.each(["Studio", "management"])(
    "refuses a multiply linked %s credential even when the other credential is independent",
    async (side) => {
      const f = await fixture();
      await link(side === "Studio" ? f.studioFile : f.cpFile, join(f.dir, "unselected-link"));
      const result = await f.run("list");
      expect(f.seen.length).toBe(0);
      expect(result.code).toBe(2);
      expect(result.out.length).toBe(0);
      const message = result.err.join("\n");
      expect(message.toLowerCase().includes("link")).toBe(true);
      expect([f.dir, STUDIO_TOKEN, PROFILE_TOKEN].some((hidden) => message.includes(hidden))).toBe(
        false,
      );
    },
  );

  it("allows different credential values of equal length and uses the management one", async () => {
    const f = await fixture();
    const independent = `${STUDIO_TOKEN.slice(0, -1)}X`;
    await writeFile(f.cpFile, independent);
    const result = await f.run("list");
    expect(result.code).toBe(0);
    expect(f.seen.length).toBe(1);
    expect(f.seen[0]?.authorization === `Bearer ${independent}`).toBe(true);
  });

  it("authenticates the exact management GET at loopback after checking both credentials", async () => {
    const f = await fixture(),
      read = vi.spyOn(profileTokenReader, "readProfileTokenFile");
    const received: { method?: string | undefined; url: string; managementCredential: boolean }[] =
      [];
    const server = createServer((req, res) => {
      received.push({
        method: req.method,
        url: `http://${req.headers.host}${req.url}`,
        managementCredential: req.headers.authorization === `Bearer ${PROFILE_TOKEN}`,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ deployments: [] }));
    });
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    try {
      const address = server.address();
      if (address === null || typeof address === "string")
        throw new Error("Expected loopback address");
      const endpoint = `http://127.0.0.1:${address.port}/management`;
      f.connection(f.cpFile, endpoint);
      f.fetch.mockRestore();
      const result = await f.run("list", "--json");
      expect(result.code).toBe(0);
      source(result, "profile");
      expect(read.mock.calls.map(([file]) => file).sort()).toEqual([f.cpFile, f.studioFile].sort());
      expect(received).toEqual([
        { method: "GET", url: `${endpoint}/workspace/deployments`, managementCredential: true },
      ]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((closed) => server.close(() => closed()));
    }
  });

  // Explicit credentials previously borrowed the profile endpoint; that contract is intentionally
  // replaced by refusal, while explicitly paired endpoints and saved targets remain supported.
  it.each(
    BINDING_SURFACES.flatMap((surface) =>
      ["environment", "explicit-file"].map((mode) => ({ ...surface, mode })),
    ),
  )("refuses $mode credentials with a profile endpoint for $verb", async ({ args, mode }) => {
    const f = await surfaceFixture(),
      read = vi.spyOn(profileTokenReader, "readProfileTokenFile");
    await chmod(f.cpFile, 0o644); // Refusal must precede even the safe profile read.
    const missingFile = join(f.dir, "unread-explicit-credential");
    if (mode === "environment") f.env.OMEGA_CONTROL_PLANE_TOKEN = FLAG_TOKEN;
    const before = { ...f.env };
    const result = await f.run(
      ...args,
      "--name",
      "sample",
      ...(mode === "explicit-file" ? ["--token-file", missingFile] : []),
    );
    expect(result.code).toBe(2);
    expect(result.out).toEqual([]);
    expect(result.err).toEqual([BINDING_REFUSAL]);
    expect(f.seen).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    expect(f.env).toEqual(before);
    for (const hidden of [PROFILE_TOKEN, FLAG_TOKEN, f.cpFile, missingFile, CP]) {
      expect(result.err.join("\n")).not.toContain(hidden);
    }
  });

  const malformed = [
    { kind: "space", token: `${PROFILE_TOKEN} invalid` },
    { kind: "tab", token: `${PROFILE_TOKEN}\tinvalid` },
    { kind: "newline", token: `${PROFILE_TOKEN}\ninvalid` },
    { kind: "nul", token: `${PROFILE_TOKEN}\u0000invalid` },
    { kind: "escape", token: `${PROFILE_TOKEN}\u001binvalid` },
    { kind: "delete", token: `${PROFILE_TOKEN}\u007finvalid` },
  ];
  it.each(
    BINDING_SURFACES.flatMap((surface) => malformed.map((item) => ({ ...surface, ...item }))),
  )(
    "classifies $kind in a profile token file as a value-free usage error for $verb",
    async ({ args, token }) => {
      const f = await surfaceFixture(),
        read = vi.spyOn(profileTokenReader, "readProfileTokenFile");
      await writeFile(f.cpFile, token, { mode: 0o600 });
      const result = await f.run(...args, "--name", "sample");
      expect(result.code).toBe(2);
      expect(result.out).toEqual([]);
      expect(result.err).toEqual([
        "Profile token rule: the profile token file must contain one non-empty credential without whitespace or control characters.",
      ]);
      expect(f.seen).toEqual([]);
      expect(read).toHaveBeenCalledTimes(1);
      for (const hidden of [token, PROFILE_TOKEN, f.cpFile, "OMEGA_CONTROL_PLANE_TOKEN"]) {
        expect(result.err.join("\n")).not.toContain(hidden);
      }
      expect(f.env.OMEGA_CONTROL_PLANE_TOKEN).toBeUndefined();
    },
  );
});

describe("profile deploy integration regressions", () => {
  class ClassIo implements DeployCommandIo {
    readonly out: string[] = [];
    readonly err: string[] = [];
    readonly events: Parameters<NonNullable<DeployCommandIo["onDeploy"]>>[0][] = [];
    constructor(readonly env: NodeJS.ProcessEnv) {}
    print(line: string): void {
      this.out.push(line);
    }
    printError(line: string): void {
      this.err.push(line);
    }
    onDeploy(event: Parameters<NonNullable<DeployCommandIo["onDeploy"]>>[0]): void {
      this.events.push(event);
    }
  }
  it.each(["explicit", "profile", "local", "bundle"])(
    "preserves prototype IO methods and their receiver on the %s path",
    async (mode) => {
      const f = await fixture(),
        io = new ClassIo(f.env);
      const project = join(f.dir, "project");
      if (mode === "bundle")
        await cp(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url), project, {
          recursive: true,
        });
      const args =
        mode === "bundle"
          ? ["bundle", "--project", project, "--out", join(f.dir, "bundle.tgz")]
          : mode === "local"
            ? ["status", "--local-docker", "--project", f.dir, "--name", "sample"]
            : [
                "list",
                "--json",
                ...(mode === "explicit" ? ["--control-plane", CP, "--token-file", f.flagFile] : []),
              ];
      expect(await deployCommand(args, io)).toBe(mode === "local" ? 1 : 0);
      expect(io.err).toEqual(
        mode === "local"
          ? [expect.stringContaining("No local Docker deployment")]
          : mode === "profile"
            ? ["profile"]
            : [],
      );
      if (mode !== "local") expect(io.out.length).toBeGreaterThan(0);
    },
  );
  it("delegates prototype onDeploy with the original receiver on explicit deploy", async () => {
    const view = {
      id: "d1",
      name: "sample",
      revision: 1,
      status: "live",
      url: SERVED,
      studioUrl: null,
    };
    const f = await fixture(() => view),
      io = new ClassIo(f.env),
      project = join(f.dir, "project");
    await cp(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url), project, {
      recursive: true,
    });
    expect(
      await deployCommand(
        [
          "--project",
          project,
          "--name",
          "sample",
          "--control-plane",
          CP,
          "--token-file",
          f.flagFile,
          "--json",
        ],
        io,
      ),
    ).toBe(0);
    expect(io.events).toContainEqual({ phase: "bundling" });
    expect(io.events).toContainEqual({ url: SERVED });
    expect(io.env).toBe(f.env);
    expect(f.env.OMEGA_CONTROL_PLANE_TOKEN).toBeUndefined();
    source(io);
  });

  const confirmations = [
    {
      args: ["rollback", "1"],
      sentence:
        "Rollback serves an earlier revision in place of the live one. Repeat with --yes to confirm.",
    },
    {
      args: ["teardown"],
      sentence:
        "Remote teardown requests deletion of the deployment and its stored runs. Repeat with --yes to confirm.",
    },
  ];
  it.each(
    confirmations.flatMap((item) =>
      ["valid", "invalid", "missing"].map((state) => ({ ...item, state })),
    ),
  )(
    "confirms $args before reading $state profile credentials",
    async ({ args, sentence, state }) => {
      const f = await fixture(),
        read = vi.spyOn(profileTokenReader, "readProfileTokenFile");
      if (state === "invalid") await chmod(f.cpFile, 0o644);
      if (state === "missing") unlinkSync(f.cpFile);
      const result = await f.run(...args, "--name", "sample");
      expect(result.code).toBe(1);
      expect(result.out).toEqual([]);
      expect(result.err.filter((line) => line !== "profile")).toEqual([sentence]);
      expect(read).not.toHaveBeenCalled();
      expect(f.seen).toEqual([]);
    },
  );

  it.each(
    ["rollback", "teardown"].flatMap((action) =>
      ["scoped default", "ambient target", "credential collision"].map((selection) => ({
        action,
        selection,
      })),
    ),
  )("pins profile provenance after $action with $selection", async ({ action, selection }) => {
    const live = {
      id: "d1",
      name: "sample",
      revision: 2,
      liveRevision: 2,
      status: "live",
      url: SERVED,
      studioUrl: null,
      message: null,
      urlReach: "deployment-host",
      urlNote: null,
      revisions: [],
    };
    const f = await fixture(
      (url) => {
        const route = new URL(url).pathname;
        if (route === "/workspace/deployments") return { deployments: [live] };
        if (route === "/workspace/deployments/d1") return live;
        if (route === "/workspace/deployments/d1/revisions/1/rollback")
          return { ...live, status: "deploying" };
        if (route === "/workspace/deployments/d1/health")
          return {
            liveRevision: 2,
            health: {
              status: "ok",
              httpStatus: 200,
              revision: 2,
              checkedAt: "2026-11-01T00:00:00Z",
            },
          };
        throw new Error("Unexpected synthetic follow-up route");
      },
      false,
      "default",
    ); // Replaying a runnable suggestion is supported only in the default registry.
    const standardFetch = f.fetch.getMockImplementation()!;
    f.fetch.mockImplementation(async (input, init) => {
      if (init !== undefined && ownField(init, "method") === "DELETE") {
        f.seen.push({
          url: String(input),
          authorization: new Headers(ownField(init, "headers")).get("authorization"),
        });
        return new Response(
          JSON.stringify({
            deployment: { id: "d1", name: "sample" },
            operation: {
              id: "op1",
              kind: "delete",
              status: "deleting",
              idempotencyKey: new Headers(ownField(init, "headers")).get("idempotency-key"),
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      return standardFetch(input, init);
    });
    if (selection === "credential collision") await writeFile(f.cpFile, "active");
    if (selection === "ambient target") {
      setActiveProfile(f.env, "other");
      f.env.OMEGA_PROFILE = "active";
    }
    const before = { ...f.env },
      out: string[] = [],
      err: string[] = [];
    const code = await deployCommand(
      [
        ...(action === "rollback" ? ["rollback", "1", "--yes"] : ["teardown", "--yes"]),
        "--name",
        "sample",
      ],
      {
        env: f.env,
        print: (line) => {
          out.push(line);
        },
        printError: (line) => {
          err.push(line);
          // Change the persisted selection after resolution, before follow-up rendering.
          if (line === "profile") setActiveProfile(f.env, "other");
        },
      },
    );
    const result = { code, out, err };
    expect(result.code).toBe(0);
    const text = [...result.out, ...result.err].join("\n");
    expect(text).not.toContain(PROFILE_TOKEN);
    expect(text).not.toContain(f.cpFile);
    expect(f.env).toEqual(before);
    if (selection === "credential collision") {
      expect(text).not.toContain("omega deploy status");
      expect(text).not.toContain("active");
      return;
    }
    const command = "omega deploy status --profile-only 'active' --name 'sample'";
    const line = splitLiteral(text, "\n").find((item) => item.includes("omega deploy status"));
    if (action === "teardown") expect(line).toBe(command);
    else expect(line?.endsWith(command)).toBe(true);
    // Install a conflicting target in the captured profile's namespace. Replay from another
    // active profile, with either a scoped default or a competing ambient target name.
    f.env.OMEGA_PROFILE = "active";
    await f.target();
    if (selection === "ambient target") f.env.OMEGA_DEPLOY_TARGET = "saved";
    delete f.env.OMEGA_PROFILE;
    await f.target(); // A parser looking up targets before applying the pin would also find one here.
    const replayEnv = { ...f.env },
      beforeReplay = { ...replayEnv };
    const argv = splitLiteral(command, " ")
      .slice(2)
      .map((word) => (word.startsWith("'") && word.endsWith("'") ? word.slice(1, -1) : word));
    f.seen.length = 0;
    const statusOut: string[] = [],
      statusErr: string[] = [];
    const status = {
      code: await deployCommand(argv, {
        env: replayEnv,
        print: (line) => {
          statusOut.push(line);
        },
        printError: (line) => {
          statusErr.push(line);
        },
      }),
      out: statusOut,
      err: statusErr,
    };
    expect(status.code).toBe(0);
    source(status, "profile");
    expect(replayEnv).toEqual(beforeReplay);
    expect(f.seen).toEqual(
      [
        "/workspace/deployments",
        "/workspace/deployments/d1",
        "/workspace/deployments/d1/health",
      ].map((route) => ({ url: CP + route, authorization: `Bearer ${PROFILE_TOKEN}` })),
    );
  });
});

describe("deploy active-profile connection resolution", () => {
  it("uses the active profile and reports only its static source once on stderr", async () => {
    const f = await fixture(),
      before = { ...f.env };
    const result = await f.run("list", "--json");
    expect(result.code).toBe(0);
    source(result, "profile");
    expect(JSON.parse(result.out.join("\n"))).toEqual({ deployments: [] });
    expect(f.seen).toEqual([
      { url: `${CP}/workspace/deployments`, authorization: `Bearer ${PROFILE_TOKEN}` },
    ]);
    expect(f.env).toEqual(before);
  });
  it("suppresses the profile source label when it would reveal the management bearer", async () => {
    const f = await fixture();
    await writeFile(f.cpFile, "profile");
    const result = await f.run("list", "--json");
    expect(result).toEqual({
      code: 0,
      out: [JSON.stringify({ deployments: [] }, null, 2)],
      err: [],
    });
    expect(f.seen).toEqual([
      { url: `${CP}/workspace/deployments`, authorization: "Bearer profile" },
    ]);
  });
  it("does not let an inherited profile select another tenant or its saved target", async () => {
    const f = await fixture();
    f.env.OMEGA_PROFILE = "other";
    await f.target();
    delete f.env.OMEGA_PROFILE;
    Object.setPrototypeOf(f.env, { OMEGA_PROFILE: "other" });
    const result = await f.run("list");
    expect(result.code).toBe(0);
    source(result, "profile");
    expect(f.seen).toEqual([
      { url: `${CP}/workspace/deployments`, authorization: `Bearer ${PROFILE_TOKEN}` },
    ]);
  });
  it("ignores an inherited registry even when it holds a saved target", async () => {
    const f = await fixture(),
      read = vi.spyOn(profileTokenReader, "readProfileTokenFile");
    vi.stubEnv("HOME", f.dir); // The actual default ~/.omega is an empty, isolated namespace.
    await f.target();
    Object.setPrototypeOf(f.env, { OMEGA_HOME: f.env.OMEGA_HOME });
    delete f.env.OMEGA_HOME;
    const result = await f.run("list");
    expect(result.code).toBe(1);
    expect(result.err).toEqual([
      expect.stringContaining("omega deploy list needs a control plane"),
    ]);
    expect(read).not.toHaveBeenCalled();
    expect(f.seen).toEqual([]);
  });
  it("profile open honors a non-enumerable inherited BROWSER preference without spawning", async () => {
    const f = await surfaceFixture(),
      spawn = vi.fn((): never => {
        throw new Error("unexpected opener");
      });
    Object.setPrototypeOf(f.env, Object.defineProperty({}, "BROWSER", { get: () => "none" }));
    const { parsed, env } = await resolveDeployProfileConnection(
      (fallback) =>
        parseDeployArgsWithConnection(["open", "--name", "sample"], f.dir, f.env, fallback),
      f.env,
    );
    const out: string[] = [];
    expect(
      await deployOpenCommand(
        parsed,
        { env, print: (line) => out.push(line), printError: () => undefined },
        undefined,
        undefined,
        spawn,
      ),
    ).toBe(0);
    expect(spawn).not.toHaveBeenCalled();
    expect(out).toEqual([`${SERVED}/studio`]);
  });
  it.each([[OTHER, "--control-plane needs --token-file"]])(
    "keeps legacy explicit-endpoint advice for %s with a Studio-only profile",
    async (endpoint, advice) => {
      const f = await fixture(undefined, true),
        read = vi.spyOn(profileTokenReader, "readProfileTokenFile");
      setProfileConnection(
        f.env,
        "active",
        { studioServer: SERVED, tokenFile: f.studioFile },
        f.requester,
      );
      const result = await f.run("list", "--control-plane", endpoint!);
      expect(result.code).toBe(1);
      expect(result.out).toEqual([]);
      expect(result.err).toEqual([expect.stringContaining(advice!)]);
      expect(read).not.toHaveBeenCalled();
      expect(f.seen).toEqual([]);
    },
  );
  it("OMEGA_PROFILE overrides the persisted active pointer", async () => {
    const f = await fixture();
    setActiveProfile(f.env, "other");
    f.env.OMEGA_PROFILE = "active";
    expect((await f.run("list")).code).toBe(0);
    expect(f.seen[0]?.authorization).toBe(`Bearer ${PROFILE_TOKEN}`);
  });
  it("flags override the selected default target and profile", async () => {
    const f = await fixture();
    await f.target();
    const result = await f.run("list", "--control-plane", CP, "--token-file", f.flagFile);
    expect(result.code).toBe(0);
    source(result);
    expect(f.seen).toEqual([
      { url: `${CP}/workspace/deployments`, authorization: `Bearer ${FLAG_TOKEN}` },
    ]);
  });
  it.each(["default", "flag", "env"])(
    "selected %s target overrides the profile",
    async (selection) => {
      const f = await fixture();
      await f.target();
      if (selection === "env") f.env.OMEGA_DEPLOY_TARGET = "saved";
      const result = await f.run("list", ...(selection === "flag" ? ["--target", "saved"] : []));
      expect(result.code).toBe(0);
      source(result);
      expect(f.seen).toEqual([
        { url: `${OTHER}/workspace/deployments`, authorization: `Bearer ${FLAG_TOKEN}` },
      ]);
    },
  );
  it.each([CP, OTHER])(
    "never borrows the profile token for an explicit endpoint %s",
    async (url) => {
      const f = await fixture(),
        read = vi.spyOn(profileTokenReader, "readProfileTokenFile");
      const result = await f.run("list", "--control-plane", url);
      expect(read).not.toHaveBeenCalled();
      expect(result).toEqual({
        code: 2,
        out: [],
        err: [
          "Profile token rule: use --token-file or OMEGA_CONTROL_PLANE_TOKEN with an explicit control plane.",
        ],
      });
      expect(f.seen).toEqual([]);
    },
  );
  it.each(["unknown", "[redacted]", ""])(
    "fails closed on an unavailable profile-only selector %s",
    async (name) => {
      const f = await fixture();
      await f.target();
      expect((await f.run("status", `--profile-only=${name}`, "--name", "sample")).code).toBe(2);
      expect(f.seen).toEqual([]);
    },
  );
  it.each(["[redacted]", "Not A Name", "../elsewhere", "-leading-dash"])(
    "refuses the invalid profile-only name %s as it refuses an unknown one",
    async (name) => {
      const f = await fixture();
      const unknown = await f.run("status", "--profile-only=unknown", "--name", "sample");
      expect(unknown.code).toBe(2);
      const invalid = await f.run("status", `--profile-only=${name}`, "--name", "sample");
      expect(invalid).toEqual(unknown);
      const text = [...invalid.out, ...invalid.err].join("\n");
      expect(text).toContain("--profile-only");
      expect(text).not.toContain(name);
      expect(text).not.toContain("OMEGA_PROFILE");
      expect(f.seen).toEqual([]);
    },
  );
  it.each(["none", "inherited"])(
    "requires a profile-owned credential with %s ambient credential",
    async (mode) => {
      const f = await fixture();
      if (mode === "inherited")
        Object.setPrototypeOf(f.env, { OMEGA_CONTROL_PLANE_TOKEN: FLAG_TOKEN });
      else setProfileConnection(f.env, "active", { controlPlane: CP }, f.requester);
      const result = await f.run("list");
      expect(result).toEqual({
        code: 2,
        out: [],
        err: [
          mode === "inherited"
            ? BINDING_REFUSAL
            : "Profile token rule: the profile is missing controlPlaneTokenFile.",
        ],
      });
      expect(f.seen).toEqual([]);
    },
  );
  it.each([
    { kind: "C1", bytes: Buffer.from("abc\u0085") },
    { kind: "Latin-1", bytes: Buffer.from("caf\u00e9") },
    { kind: "Unicode", bytes: Buffer.from("abc\u2603") },
    { kind: "Unicode padding", bytes: Buffer.from("abc\u00a0") },
    { kind: "invalid UTF-8", bytes: Buffer.from([0x61, 0xff]) },
  ])("rejects $kind bytes before using a profile bearer", async ({ bytes }) => {
    const f = await fixture();
    await writeFile(f.cpFile, bytes);
    expect(await f.run("list")).toEqual({
      code: 2,
      out: [],
      err: [
        "Profile token rule: the profile token file must contain one non-empty credential without whitespace or control characters.",
      ],
    });
    expect(f.seen).toEqual([]);
  });
  it("preserves environment bearer semantics with an explicit endpoint", async () => {
    const f = await fixture();
    f.env.OMEGA_CONTROL_PLANE_TOKEN = FLAG_TOKEN;
    await chmod(f.cpFile, 0o644);
    const result = await f.run("list", "--control-plane", CP);
    expect(result.code).toBe(0);
    source(result);
    expect(f.seen[0]?.authorization).toBe(`Bearer ${FLAG_TOKEN}`);
  });
  it("explicit token files retain existing permissions and symlink semantics when paired with an endpoint", async () => {
    const f = await fixture(),
      link = join(f.dir, "link");
    await symlink(f.flagFile, link);
    f.connection(link);
    // Symmetric binding requires pairing the explicit credential with an explicit endpoint.
    const result = await f.run("list", "--control-plane", CP, "--token-file", link);
    expect(result.code).toBe(0);
    source(result);
    expect(f.seen[0]?.authorization).toBe(`Bearer ${FLAG_TOKEN}`);
  });
  it("an unknown active profile does not break explicit credentials", async () => {
    const f = await fixture();
    f.env.OMEGA_PROFILE = "unknown";
    const result = await f.run("list", "--control-plane", CP, "--token-file", f.flagFile);
    expect(result.code).toBe(0);
    source(result);
  });
  const unsafe = [
    ["symlink", "Profile token rule: symlinks are not allowed."],
    [
      "permissions",
      "Profile token permission rule: group and other permission bits must be clear.",
    ],
    ["other", "Profile token namespace rule: a token inside another profile home is not allowed."],
    [
      "default",
      "Profile token namespace rule: a token inside another profile home is not allowed.",
    ],
  ] as const;
  it.each(unsafe)(
    "refuses %s profile token before any request with the fixed safe-reader sentence",
    async (kind, sentence) => {
      const f = await fixture();
      let file = f.cpFile;
      if (kind === "symlink") {
        file = join(f.dir, "link");
        await symlink(f.cpFile, file);
      }
      if (kind === "permissions") await chmod(file, 0o644);
      if (kind === "other" || kind === "default") {
        file = join(profileHome(f.env, kind), "token");
        await writeFile(file, PROFILE_TOKEN, { mode: 0o600 });
      }
      f.connection(file);
      expect(await f.run("list")).toEqual({ code: 2, out: [], err: [sentence] });
      expect(f.seen).toEqual([]);
    },
  );
  it("does not reread the profile token after the safe read", async () => {
    const f = await fixture(),
      errors: string[] = [],
      read = vi.spyOn(profileTokenReader, "readProfileTokenFile");
    const io: DeployCommandIo = {
      env: f.env,
      print: () => undefined,
      printError: (line) => {
        errors.push(line);
        if (line === "profile") unlinkSync(f.cpFile); // After safe read, before the action reads its bearer.
      },
    };
    expect(await deployCommand(["list"], io)).toBe(0);
    expect(errors).toEqual(["profile"]);
    expect(read.mock.calls.map(([file]) => file).sort()).toEqual([f.cpFile, f.studioFile].sort());
    expect(f.seen.map(({ url }) => url)).toEqual([`${CP}/workspace/deployments`]);
    expect(f.seen[0]?.authorization === `Bearer ${PROFILE_TOKEN}`).toBe(true);
  });
  it("redacts profile credentials returned in a server refusal", async () => {
    const f = await fixture();
    f.fetch.mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: "forbidden", message: PROFILE_TOKEN }), {
          status: 403,
        }),
    );
    const result = await f.run("list");
    expect(result.code).toBe(1);
    expect(result.err.filter((line) => line === "profile")).toHaveLength(1);
    expect([...result.err, ...result.out].join("\n")).not.toContain(PROFILE_TOKEN);
  });
  it("keeps today's refusal without a profile connection", async () => {
    const f = await fixture();
    setProfileConnection(f.env, "active", undefined, f.requester);
    expect(await f.run("list")).toEqual({
      code: 1,
      out: [],
      err: [
        "omega deploy list needs a control plane: omega deploy list --control-plane <url> --token-file <path> [--name <name>] [--json] [--region <name>]\n  omega deploy list --local-docker [--project <dir>] [--host] [--name <name>] [--env-name <env>] [--prefix <prefix>] [--json]",
      ],
    });
    expect(f.seen).toEqual([]);
  });
  it.each(["status", "teardown"])("resolves profile credentials for remote %s", async (action) => {
    const f = await fixture(),
      result = await f.run(action, "--name", "sample", ...(action === "teardown" ? ["--yes"] : []));
    expect(result.code).toBe(1);
    expect(result.err[0]).toBe("profile");
    expect(f.seen[0]?.authorization).toBe(`Bearer ${PROFILE_TOKEN}`);
  });
  // fi-security (a): the costliest changes name the profile and host too, before their request, as restart does.
  it.each([{ args: ["teardown", "--yes"] }, { args: ["rollback", "1", "--yes"] }])(
    "names the profile and host before a profile-sourced $args.0 with --yes",
    async ({ args }) => {
      const f = await fixture(),
        result = await f.run(...args, "--name", "sample");
      expect(result.err.slice(0, 2)).toEqual(["profile", PROFILE_TARGET]);
      expect(f.seen[0]?.authorization).toBe(`Bearer ${PROFILE_TOKEN}`);
    },
  );
  it("does not print the profile line for a profile-sourced read", async () => {
    const f = await fixture(),
      result = await f.run("status", "--name", "sample");
    expect(result.err).not.toContain(PROFILE_TARGET);
  });
  it("preserves target conflict refusal without touching profile credentials", async () => {
    const f = await fixture();
    await f.target();
    await chmod(f.cpFile, 0o644);
    const result = await f.run("list", "--target", "saved", "--control-plane", CP);
    expect(result.code).toBe(2);
    expect(result.err.join("\n")).toContain("conflicts with --target");
    expect(f.seen).toEqual([]);
  });
  it("leaves local, bundle, target-management and direct cron parsing independent of the profile", async () => {
    const f = await fixture();
    await chmod(f.cpFile, 0o644);
    expect(ownField(parseDeployArgs(["status", "--local-docker"], f.dir, f.env), "target")).toBe(
      "local-docker",
    );
    expect(
      ownField(parseDeployArgs(["bundle", "--out", "bundle.tgz"], f.dir, f.env), "target"),
    ).toBeUndefined();
    const local = await f.run("status", "--local-docker", "--project", f.dir, "--name", "sample");
    expect(local.code).toBe(1);
    expect(local.err.join("\n")).toContain("No local Docker deployment");
    const target = await f.run("target", "list");
    expect(target.code).toBe(0);
    expect(target.err).toEqual([]);
    setProfileConnection(f.env, "active", undefined, f.requester);
    expect(await f.run("cron", "list")).toEqual({
      code: 1,
      out: [],
      err: [
        "omega deploy cron needs a deployment: --control-plane <url> --name <name>, or --url <served url> --token-file <path>.",
      ],
    });
    expect(f.seen).toEqual([]);
  });
});

const PROFILE_TARGET = "Profile active, control plane 127.0.0.1:18431.";
const ALERT_ID = "alert-00000000-0000-0000-0000-000000000000";
// Every change a family makes through a profile: each needs --yes, refused (exit 2) before any token read.
const PROFILE_CHANGES = [
  { verb: "restart", args: ["restart"] },
  { verb: "redeploy", args: ["redeploy"] },
  { verb: "scale", args: ["scale", "--min", "1"] },
  { verb: "domains remove", args: ["domains", "remove", "app.example.com"] },
  {
    verb: "alerts create",
    args: ["alerts", "create", "--metric", "restarts", "--threshold", "3", "--window", "15"],
  },
  { verb: "alerts delete", args: ["alerts", "delete", ALERT_ID] },
  { verb: "run-limits set", args: ["run-limits", "set", "--clear"] },
  { verb: "github disconnect", args: ["github", "disconnect"] },
  { verb: "github rotate-secret", args: ["github", "rotate-secret"] },
  { verb: "previews rm", args: ["previews", "rm", "1"] },
];

describe("profile fallback for every remote management verb", () => {
  it.each(REMOTE_SURFACES)(
    "sends $verb's one request to the active profile's control plane with its token",
    async (surface) => {
      const f = await fixture(),
        before = { ...f.env };
      const result = await f.run(...remoteArgv(surface));
      expect(result.code).toBe(1);
      expect(result.out).toEqual([]);
      expect(result.err[0]).toBe("profile");
      expect(f.seen).toEqual([
        { url: CP + surface.route, authorization: `Bearer ${PROFILE_TOKEN}` },
      ]);
      expect([...result.out, ...result.err].join("\n")).not.toContain(PROFILE_TOKEN);
      expect(f.env).toEqual(before);
    },
  );

  it.each(
    REMOTE_SURFACES.flatMap((surface) =>
      ["flags", "saved target"].map((selection) => ({ ...surface, selection })),
    ),
  )("keeps $selection ahead of the profile for $verb", async ({ selection, ...surface }) => {
    const f = await fixture();
    await chmod(f.cpFile, 0o644); // A profile read would now fail loudly.
    if (selection === "saved target") await f.target();
    const read = vi.spyOn(profileTokenReader, "readProfileTokenFile");
    const result = await f.run(
      ...remoteArgv(surface),
      ...(selection === "flags" ? ["--control-plane", OTHER, "--token-file", f.flagFile] : []),
    );
    expect(result.code).toBe(1);
    expect(result.err).not.toContain("profile");
    expect(f.seen).toEqual([{ url: OTHER + surface.route, authorization: `Bearer ${FLAG_TOKEN}` }]);
    expect(read).not.toHaveBeenCalled();
    expect([...result.out, ...result.err].join("\n")).not.toContain(FLAG_TOKEN);
  });

  it.each(PROFILE_CHANGES)(
    "refuses a profile-sourced $verb without --yes, naming the profile and host, before any token read",
    async ({ args }) => {
      const f = await fixture(),
        read = vi.spyOn(profileTokenReader, "readProfileTokenFile");
      await chmod(f.cpFile, 0o644); // A profile read would now fail loudly.
      const result = await f.run(...args, "--name", "sample");
      expect(result.code).toBe(2);
      expect(result.out).toEqual([]);
      expect(result.err).toHaveLength(1);
      expect(result.err[0]).toContain("--yes");
      expect(result.err[0]!.endsWith(` ${PROFILE_TARGET}`)).toBe(true);
      expect(read).not.toHaveBeenCalled();
      expect(f.seen).toEqual([]);
    },
  );

  it.each(PROFILE_CHANGES)(
    "names the profile and host before a profile-sourced $verb --yes sends anything",
    async ({ args }) => {
      const f = await fixture();
      const result = await f.run(...args, "--yes", "--name", "sample");
      expect(result.code).toBe(1);
      expect(result.err.slice(0, 2)).toEqual(["profile", PROFILE_TARGET]);
      expect(f.seen).toEqual([{ url: `${CP}${LOOKUP}`, authorization: `Bearer ${PROFILE_TOKEN}` }]);
    },
  );
});

describe("profile-sourced GitHub changes keep secrets and the profile files apart", () => {
  const SECRET = "whsec-fixture-rotated-value-shown-once",
    WEBHOOK = `${CP}/workspace/deployments/d1/source/github/webhook-secret`;
  const JSON_HEADERS = { "content-type": "application/json" };
  const deployment = {
    id: "d1",
    name: "sample",
    revision: 1,
    status: "live",
    url: SERVED,
    studioUrl: null,
  };
  async function profileFiles(f: Awaited<ReturnType<typeof fixture>>) {
    const home = profileHome(f.env),
      names = (await readdir(home)).sort();
    const bytes = await Promise.all(
      names.map((name) =>
        readFile(join(home, name)).then(
          (data) => data.toString("base64"),
          () => null,
        ),
      ),
    );
    return {
      names,
      bytes,
      registry: (await readFile(profilesRegistryPath(f.env))).toString("base64"),
    };
  }
  async function rotationFixture(reply: () => Response) {
    const f = await fixture(() => ({ deployments: [deployment] })),
      standard = f.fetch.getMockImplementation()!;
    f.fetch.mockImplementation(async (input, init) => {
      if (String(input) !== WEBHOOK) return standard(input, init);
      f.seen.push({
        url: String(input),
        authorization: new Headers(
          init !== undefined && Object.hasOwn(init, "headers")
            ? ownField(init, "headers")
            : undefined,
        ).get("authorization"),
      });
      return reply();
    });
    return f;
  }

  const failures: { kind: string; reply: () => Response }[] = [
    {
      kind: "refusal",
      reply: () =>
        new Response(JSON.stringify({ error: { code: "internal" }, secret: SECRET }), {
          status: 500,
          headers: JSON_HEADERS,
        }),
    },
    {
      kind: "network error",
      reply: () => {
        throw new TypeError("synthetic network failure");
      },
    },
    {
      kind: "invalid answer",
      reply: () =>
        new Response(`{"url":"https://hooks.example.test/omega","secret":"${SECRET}"`, {
          status: 201,
          headers: JSON_HEADERS,
        }),
    },
  ];
  it.each(failures)(
    "prints no webhook secret anywhere after a $kind on the profile path",
    async ({ reply }) => {
      const f = await rotationFixture(reply),
        before = await profileFiles(f);
      for (const json of [false, true]) {
        f.seen.length = 0;
        const result = await f.run(
          "github",
          "rotate-secret",
          "--yes",
          "--name",
          "sample",
          ...(json ? ["--json"] : []),
        );
        expect(result.code).toBe(1);
        expect(result.err.slice(0, 2)).toEqual(["profile", PROFILE_TARGET]);
        expect(f.seen).toEqual(
          [`${CP}${LOOKUP}`, WEBHOOK].map((url) => ({
            url,
            authorization: `Bearer ${PROFILE_TOKEN}`,
          })),
        );
        expect([...result.out, ...result.err].join("\n")).not.toContain(SECRET);
      }
      expect(await profileFiles(f)).toEqual(before);
    },
  );

  it.each([false, true])(
    "prints a rotated webhook secret once, on stdout only, after a 2xx on the profile path (json: %s)",
    async (json) => {
      const f = await rotationFixture(
        () =>
          new Response(
            JSON.stringify({ url: "https://hooks.example.test/omega", secret: SECRET }),
            { status: 201, headers: JSON_HEADERS },
          ),
      );
      const before = await profileFiles(f);
      const result = await f.run(
        "github",
        "rotate-secret",
        "--yes",
        "--name",
        "sample",
        ...(json ? ["--json"] : []),
      );
      expect(result.code).toBe(0);
      expect(result.err).toEqual(["profile", PROFILE_TARGET]);
      expect(result.out.join("\n").split(SECRET)).toHaveLength(2);
      if (json)
        expect(
          ownField(JSON.parse(result.out.join("\n")) as Record<string, unknown>, "secret"),
        ).toBe(SECRET);
      expect(await profileFiles(f)).toEqual(before);
    },
  );

  it("leaves the profile files unchanged after github repos and connect on the profile path", async () => {
    const installUrl =
      "https://github.com/apps/omega/installations/new?state=install-fixture-state";
    const f = await fixture((url) => {
      const route = new URL(url).pathname;
      if (route === LOOKUP) return { deployments: [deployment] };
      if (route === "/workspace/github/installations")
        return [{ installationId: 7, account: "acme", installUrl }];
      if (route === "/workspace/github/installations/7/repos")
        return [{ repo: "acme/widget", defaultBranch: "main" }];
      if (route === "/workspace/deployments/d1/source/github")
        return { connected: true, repo: "acme/widget", branch: "main", path: ".", previews: true };
      throw new Error("Unexpected synthetic fixture route");
    });
    const before = await profileFiles(f);
    const repos = await f.run("github", "repos", "--json");
    expect(repos.code).toBe(0);
    expect(repos.err).toEqual(["profile"]);
    const connect = await f.run("github", "connect", "acme/widget", "--name", "sample");
    expect(connect.code).toBe(0);
    expect(connect.err).toEqual(["profile", PROFILE_TARGET]);
    expect(f.seen.length).toBeGreaterThan(0);
    expect(
      f.seen.every(
        (request) =>
          request.url.startsWith(`${CP}/workspace/`) &&
          request.authorization === `Bearer ${PROFILE_TOKEN}`,
      ),
    ).toBe(true);
    expect(await profileFiles(f)).toEqual(before);
  });
});

describe("deploy profile fallback policy", () => {
  it("gives every deploy action, dispatched family and family verb a deliberate profile choice", () => {
    // The dispatch in runDeployCommand names each family that parses its own arguments.
    const source = readFileSync(new URL("./deploy-command.ts", import.meta.url), "utf8"),
      dispatched = new Set<string>();
    for (const match of source.matchAll(/args\[0\] === "([a-z-]+)"/g)) dispatched.add(match[1]!);
    for (const match of source.matchAll(/\[((?:"[a-z-]+",?\s*)+)\]\.includes\(args\[0\]/g)) {
      for (const word of match[1]!.matchAll(/"([a-z-]+)"/g)) dispatched.add(word[1]!);
    }
    const families = new Map<string, readonly string[]>([
      ["domains", DOMAINS_VERBS],
      ["alerts", ALERTS_VERBS],
      ["run-limits", RUN_LIMITS_VERBS],
      ["github", GITHUB_VERBS],
      ["previews", PREVIEWS_VERBS],
    ]);
    for (const [family, verbs] of families) {
      expect(dispatched.has(family), family).toBe(true);
      expect(verbs.length, family).toBeGreaterThan(0);
    }
    const verbs = new Set<string>(["deploy", ...ACTIONS]);
    for (const word of dispatched) {
      const family = families.get(word);
      if (family === undefined) verbs.add(word);
      else for (const verb of family) verbs.add(`${word} ${verb}`);
    }
    const table: Readonly<Record<string, string>> = DEPLOY_PROFILE_FALLBACK;
    expect([...verbs].filter((verb) => !Object.hasOwn(table, verb)).sort()).toEqual([]);
    expect(
      Object.keys(table)
        .filter((verb) => !verbs.has(verb))
        .sort(),
    ).toEqual([]);
    expect(
      Object.keys(table)
        .filter((verb) => !["profile", "never"].includes(ownField(table, verb) ?? ""))
        .sort(),
    ).toEqual([]);
    // Existing pins: data groups, local and packaging verbs and token rotation never take a profile connection.
    for (const verb of [
      "deploy",
      "bundle",
      "rotate-token",
      "target",
      "import",
      "build",
      "dockerfile",
      "frameworks",
      "cron",
      "threads",
      "runs",
    ]) {
      expect(ownField(table, verb), verb).toBe("never");
    }
  });
});

describe("profile-sourced omega deploy env pull", () => {
  it("refuses an existing --out file without --yes before the profile token is read, naming the profile and host", async () => {
    const f = await fixture(),
      read = vi.spyOn(profileTokenReader, "readProfileTokenFile");
    await chmod(f.cpFile, 0o644); // A profile read would now fail loudly.
    const file = join(f.dir, "existing.env");
    await writeFile(file, "KEEP=me\n");
    const result = await f.run("env", "pull", "--name", "sample", "--out", file);
    expect(result.code).toBe(2);
    expect(result.out).toEqual([]);
    expect(result.err).toHaveLength(1);
    expect(result.err[0]).toContain("already exists");
    expect(result.err[0]).toContain("--yes");
    expect(result.err[0]!.endsWith(` ${PROFILE_TARGET}`)).toBe(true);
    expect(read).not.toHaveBeenCalled();
    expect(f.seen).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("KEEP=me\n");
  });

  it("does not ask for --yes when the --out file is new: the profile token is read and the deployment looked up", async () => {
    const f = await fixture();
    const result = await f.run("env", "pull", "--name", "sample", "--out", join(f.dir, "new.env"));
    expect(result.err).not.toContain(
      "Changing settings starts a new revision of the live deployment. Repeat with --yes to confirm.",
    );
    expect(f.seen[0]).toEqual({ url: `${CP}${LOOKUP}`, authorization: `Bearer ${PROFILE_TOKEN}` });
  });

  it("reports a pull usage error with exit 2 and no profile target line", async () => {
    const f = await fixture(),
      read = vi.spyOn(profileTokenReader, "readProfileTokenFile");
    const result = await f.run("env", "pull", "--name", "sample", "--idempotency-key", "k");
    expect(result).toEqual({
      code: 2,
      out: [],
      err: ["--idempotency-key is for omega deploy env set and unset."],
    });
    expect(read).not.toHaveBeenCalled();
    expect(f.seen).toEqual([]);
  });
});
