import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createProfile, getProfile, loadProfileRegistry, profilesRegistryPath, setProfileConnection } from "./chat/profiles.js";
import * as profileStore from "./chat/profiles.js";
import { profilesCommand } from "./profiles-command.js";
import { main, promisesJsonOutput } from "./cli-main.js";

// Pass through to native fs without putting a shared spy in vi.restoreAllMocks().
const fsObserver = vi.hoisted(() => {
  const state: { record?: (file: unknown) => void } = {};
  function watch<T extends (...args: never[]) => unknown>(fn: T): T {
    return new Proxy(fn, {
      apply(target, receiver, args) {
        state.record?.(args[0]);
        return Reflect.apply(target, receiver, args);
      },
    });
  }
  return { state, watch };
});
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  const observed = { ...actual, readFile: fsObserver.watch(actual.readFile), open: fsObserver.watch(actual.open) };
  return { ...observed, default: observed };
});
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  const { watch } = fsObserver;
  const observed = {
    ...actual, promises: (await import("node:fs/promises")).default,
    readFileSync: watch(actual.readFileSync), openSync: watch(actual.openSync),
    readFile: watch(actual.readFile), open: watch(actual.open),
    createReadStream: watch(actual.createReadStream), openAsBlob: watch(actual.openAsBlob),
  };
  return { ...observed, default: observed };
});

let home: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  home = fs.mkdtempSync(join(tmpdir(), "omega-profiles-command-"));
  env = { HOME: home, OMEGA_HOME: join(home, "omega") };
  vi.stubEnv("HOME", home);
  vi.stubEnv("OMEGA_HOME", env.OMEGA_HOME!);
  vi.stubEnv("OMEGA_PROFILE", "");
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }); });

async function run(args: readonly string[], override = env) {
  let out = "", err = "";
  const code = await profilesCommand(args, { env: override, stdout: (text: string) => { out += text; }, stderr: (text: string) => { err += text; } });
  return { code, out, err };
}
function seed() { createProfile({ name: "work", env }); createProfile({ name: "other", env }); }
function registryBytes() { return fs.readFileSync(profilesRegistryPath(env)); }
const protectedConnection = {
  studioServer: "https://other-studio.example", controlPlane: "https://other-plane.example", tokenFile: "/fixture/other-path",
};

describe("omega profiles", () => {
  it("lists the implicit default operator with the active marker and JSON shape", async () => {
    expect(await run(["list"])).toMatchObject({ code: 0, err: "", out: expect.stringContaining("* default (operator)") });
    expect(JSON.parse((await run(["list", "--json"])).out)).toEqual({ active: "default", profiles: [{ name: "default", role: "operator", active: true, connection: null }] });
  });
  it("creates a labelled tenant using the existing registry and shows it", async () => {
    expect((await run(["create", "work", "--label", "Client work"])).code).toBe(0);
    expect(getProfile(env, "work")).toMatchObject({ name: "work", label: "Client work", role: "tenant" });
    expect(JSON.parse((await run(["show", "work", "--json"])).out)).toEqual({ name: "work", label: "Client work", role: "tenant", active: false, connection: null });
    expect((await run(["show", "work"])).out).toContain("Client work");
  });
  it.each(["default", "work"])("normalizes show names before authorization for %s", async (requester) => {
    expect((await run(["create", " Work "])).code).toBe(0);
    const result = await run(["show", " Work ", "--json"], { ...env, OMEGA_PROFILE: requester });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ name: "work", active: requester === "work" });
  });
  it("uses a profile, marks it active, and defaults show to the active profile", async () => {
    seed();
    expect((await run(["use", "work"])).code).toBe(0);
    expect(loadProfileRegistry(env).activeName).toBe("work");
    expect((await run(["list"])).out).toContain("* work (tenant)");
    expect(JSON.parse((await run(["show", "--json"])).out)).toMatchObject({ name: "work", active: true });
  });
  it("keeps slash-command switching semantics and reports an environment override", async () => {
    seed();
    const overridden = { ...env, OMEGA_PROFILE: "work" };
    const result = await run(["use", "other"], overridden);
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/saved[^\n]*"other"/i);
    expect(result.out).toMatch(/OMEGA_PROFILE[^\n]*"work"[^\n]*effective/i);
    expect(loadProfileRegistry(env).activeName).toBe("other");
    expect(JSON.parse((await run(["show", "--json"], overridden)).out)).toMatchObject({ name: "work", active: true });
  });
  it("sets, lists, shows, replaces and clears connection metadata", async () => {
    seed();
    const connection = { studioServer: "https://studio.example", controlPlane: "http://127.0.0.1:8080", tokenFile: join(home, "token") };
    expect((await run(["connection", "set", "work", "--studio-server", connection.studioServer, "--control-plane", connection.controlPlane, "--token-file", connection.tokenFile])).code).toBe(0);
    expect(JSON.parse((await run(["connection", "show", "work", "--json"])).out)).toEqual({ name: "work", connection });
    expect(JSON.parse((await run(["list", "--json"])).out).profiles).toContainEqual({ name: "work", role: "tenant", active: false, connection });
    expect((await run(["list"])).out).toContain(connection.tokenFile);
    expect((await run(["connection", "set", "work", "--studio-server", "http://localhost:3000"])).code).toBe(0);
    expect(getProfile(env, "work")?.connection).toEqual({ studioServer: "http://localhost:3000" });
    expect((await run(["connection", "clear", "work"])).code).toBe(0);
    expect(JSON.parse((await run(["connection", "show", "work", "--json"])).out)).toEqual({ name: "work", connection: null });
  });
  it("defaults connection operations to the active tenant and allows own access", async () => {
    seed();
    setProfileConnection(env, "other", protectedConnection);
    const tenant = { ...env, OMEGA_PROFILE: "work" };
    expect((await run(["connection", "set", "--studio-server", "https://studio.example"], tenant)).code).toBe(0);
    expect(getProfile(env, "work")?.connection).toEqual({ studioServer: "https://studio.example" });
    expect(getProfile(env, "other")?.connection).toEqual(protectedConnection);
    expect((await run(["connection", "show"], tenant)).out).toContain("https://studio.example");
    expect((await run(["connection", "clear"], tenant)).code).toBe(0);
    const work = getProfile(env, "work");
    expect(work?.name).toBe("work");
    expect(work?.connection).toBeUndefined();
    expect(getProfile(env, "other")?.connection).toEqual(protectedConnection);
  });
  it.each([
    ["--token-file", "relative/token"],
    ["--studio-server", "http://remote.example"],
    ["--control-plane", "http://remote.example"],
    ["--studio-server", "https://user:secret@example.com"],
    ["--studio-server", "https://example.com?token=secret"],
    ["--studio-server", "https://example.com#secret"],
    ["--token-file", "/tmp/token\u001b[31m"],
  ])("refuses invalid connection metadata %s %s without changing storage", async (flag, value) => {
    seed();
    setProfileConnection(env, "work", protectedConnection);
    const before = registryBytes();
    expect((await run(["connection", "set", "work", flag, value])).code).toBe(2);
    expect(registryBytes()).toEqual(before);
  });
  it.each([
    ["wat"], ["create"], ["use"], ["create", "../bad"], ["create", "default"],
    ["list", "work"], ["show", "missing"], ["show", "work", "extra"], ["use", "missing"],
    ["list", "--unknown"], ["list", "--json", "--json"], ["create", "fresh", "--label"],
    ["connection"], ["connection", "wat"], ["connection", "set", "work"],
    ["connection", "set", "work", "--token-file"], ["connection", "show", "work", "--token-file", "/tmp/token"],
    ["connection", "set", "work", "--studio-server", "https://example.com", "--studio-server", "https://example.org"],
    ["connection", "set", "work", "--studio-server", "https://example.com", "--unknown"],
    ["connection", "set", "work", "--studio-server", "https://example.com", "--control-plane"],
    ["connection", "clear", "default"], ["create", "fresh", "--json"],
  ])("returns usage exit 2 for %j", async (...args) => {
    seed();
    expect((await run(["connection", "set", "work", "--studio-server", "https://example.org"])).code).toBe(0);
    expect((await run(["show", "work"])).code).toBe(0);
    const before = registryBytes();
    expect((await run(args)).code).toBe(2);
    expect(registryBytes()).toEqual(before);
  });
  it("refuses duplicate creation", async () => {
    seed();
    const before = registryBytes();
    expect((await run(["create", "work"])).code).toBe(2);
    expect(registryBytes()).toEqual(before);
  });
  describe.each(["persisted", "environment"])('%s-selected tenant', (selection) => {
    let tenant: NodeJS.ProcessEnv;
    beforeEach(async () => {
      seed(); setProfileConnection(env, "other", protectedConnection);
      const operator = await run(["connection", "show", "other", "--json"]);
      expect(operator.code).toBe(0);
      expect(JSON.parse(operator.out)).toEqual({ name: "other", connection: protectedConnection });
      if (selection === "persisted") profileStore.setActiveProfile(env, "work");
      tenant = selection === "persisted" ? env : { ...env, OMEGA_PROFILE: "work" };
    });
    it.each([["show", "other"], ["show", "other", "--json"], ["connection", "show", "other"], ["connection", "show", "other", "--json"], ["connection", "set", "other", "--studio-server", "https://example.com"], ["connection", "clear", "other"]])("denies %j without disclosure or mutation", async (...args) => {
      const before = registryBytes();
      const { code, out, err } = await run(args, tenant);
      expect(code).toBe(2);
      expect(out).toBe("");
      for (const value of Object.values(protectedConnection)) expect(err).not.toContain(value);
      expect(registryBytes()).toEqual(before);
    });
    it.each([false, true])("redacts connection metadata in list (json=%s)", async (json) => {
      const { code, out, err } = await run(json ? ["list", "--json"] : ["list"], tenant);
      expect(code).toBe(0); expect(err).toBe("");
      for (const value of Object.values(protectedConnection)) expect(out).not.toContain(value);
      if (json) expect(JSON.parse(out).profiles).toContainEqual({ name: "other", role: "tenant", active: false, connectionAccess: "denied" });
      else expect(out).toContain("- other (tenant)\n  connection: access denied");
    });
  });
  it("fails closed for an unknown requester", async () => {
    seed(); expect((await run(["show", "work"], { ...env, OMEGA_PROFILE: "missing" })).code).toBe(2);
  });
  function tokenMetadataCommands(tokenFile: string) {
    return [
      ["connection", "set", "work", "--token-file", tokenFile], ["list"], ["list", "--json"],
      ["show", "work"], ["show", "work", "--json"], ["connection", "show", "work"],
      ["connection", "show", "work", "--json"], ["connection", "clear", "work"],
    ];
  }
  it("reads the registry but never opens the configured token file", async () => {
    seed();
    const tokenFile = join(home, "metadata-fixture.txt"), registry = resolve(profilesRegistryPath(env));
    fs.writeFileSync(tokenFile, "synthetic fixture\n");
    const paths: string[] = [];
    fsObserver.state.record = (file) => {
      if (typeof file === "string") paths.push(resolve(file));
      else if (Buffer.isBuffer(file)) paths.push(resolve(file.toString()));
      else if (file instanceof URL && file.protocol === "file:") paths.push(resolve(fileURLToPath(file)));
    };
    try {
      for (const args of tokenMetadataCommands(tokenFile)) {
        paths.length = 0;
        expect((await run(args)).code).toBe(0);
        // The read-only list command, not seed(), must hit the registry observer.
        if (args[0] === "list") expect(paths).toContain(registry);
        expect(paths, args.join(" ")).not.toContain(resolve(tokenFile));
      }
    } finally { delete fsObserver.state.record; }
  });
  it("keeps file contents off process stdout and stderr", async () => {
    seed();
    const tokenFile = join(home, "metadata-fixture.txt"), marker = "SYNTHETIC-FILE-CONTENT-CANARY";
    fs.writeFileSync(tokenFile, marker);
    let stdout = "", stderr = "";
    const text = (chunk: string | Uint8Array) => typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
    const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { stdout += text(chunk); return true; });
    const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr += text(chunk); return true; });
    try {
      for (const args of tokenMetadataCommands(tokenFile)) expect(await profilesCommand(args, { env })).toBe(0);
      expect(await profilesCommand(["show", "missing"], { env })).toBe(2);
    } finally { err.mockRestore(); out.mockRestore(); }
    expect(stdout).toContain(tokenFile);
    expect(stderr).toContain("profiles:");
    expect(stdout).not.toContain(marker);
    expect(stderr).not.toContain(marker);
  });
  function writeDisplayFixture() {
    const work = createProfile({ name: "work", env });
    const padding = ".".repeat(4200);
    const connection = {
      studioServer: `https://studio.example/visible/${padding}`,
      controlPlane: `https://control.example/visible/${padding}`,
      tokenFile: `/fixture/visible-path/${padding}`,
    };
    fs.writeFileSync(profilesRegistryPath(env), JSON.stringify({
      ...loadProfileRegistry(env),
      profiles: [
        { ...work, label: `visible\u001b[31m\u202e\u2028\u2029label${padding}`, internalNote: "record-only-marker", connection },
        // An unknown nested key invalidates the entire optional connection, not the profile.
        { ...work, name: "other", connection: { studioServer: "https://discard.example", internalNote: "connection-only-marker" } },
      ],
    }));
    const shown = {
      studioServer: connection.studioServer.slice(0, 4096),
      controlPlane: connection.controlPlane.slice(0, 4096),
      tokenFile: connection.tokenFile.slice(0, 4096),
    };
    const label = `visible [31m   label${padding}`.slice(0, 120);
    return { connection, shown, label };
  }
  it("emits only bounded printable fields after decoding list, show and connection JSON", async () => {
    const { shown, label } = writeDisplayFixture();
    const work = { name: "work", role: "tenant", active: false, label, connection: shown };
    const profiles = [
      { name: "default", role: "operator", active: true, connection: null },
      work,
      { name: "other", role: "tenant", active: false, connection: null },
    ];
    for (const [args, expected] of [
      [["list", "--json"], { active: "default", profiles }],
      [["show", "work", "--json"], work],
      [["connection", "show", "work", "--json"], { name: "work", connection: shown }],
    ] as const) {
      const { code, out, err } = await run(args);
      expect(code).toBe(0);
      expect(err).toBe("");
      expect(JSON.parse(out)).toStrictEqual(expected);
    }
  });
  it("prints bounded allowlisted values in profile summaries and connection receipts", async () => {
    const { shown, label, connection } = writeDisplayFixture();
    const settings = `  studioServer: ${shown.studioServer}\n  controlPlane: ${shown.controlPlane}\n  tokenFile: ${shown.tokenFile}\n`;
    const summary = `- work (tenant) — ${label}\n${settings}`;
    const receipt = `Connection for "work".\n${settings}`;
    for (const [args, out] of [
      [["list"], `* default (operator)\n  connection: not configured\n${summary}- other (tenant)\n  connection: not configured\n`],
      [["show", "work"], summary],
      [["connection", "show", "work"], receipt],
      [["connection", "set", "work", "--studio-server", connection.studioServer, "--control-plane", connection.controlPlane, "--token-file", connection.tokenFile], receipt],
    ] as const) {
      expect(await run(args)).toEqual({ code: 0, out, err: "" });
    }
  });
  it.each(["create", "use"])("bounds and sanitizes the %s refusal on stderr", async (action) => {
    // Both store errors echo the rejected name; the CLI must clean it before printing it.
    const name = `visible\u001b[31m\u202e\u2028\u2029name${".".repeat(1200)}end-marker`;
    const { code, out, err } = await run([action, name]);
    expect(code).toBe(2);
    expect(out).toBe("");
    expect(err).toContain('profiles: invalid profile name "visible [31m   name');
    expect(err.length).toBeLessThanOrEqual("profiles: ".length + 1000 + 1);
    for (const forbidden of ["\u001b", "\u202e", "\u2028", "\u2029", "end-marker"]) expect(err).not.toContain(forbidden);
  });
  it.each(["set", "clear"])('uses the captured requester as the omitted connection %s target', async (action) => {
    createProfile({ name: "operator", role: "operator", env }); seed();
    profileStore.setActiveProfile(env, "operator");
    const original = { studioServer: "https://original.example" };
    setProfileConnection(env, "operator", original); setProfileConnection(env, "other", original);
    const capture = profileStore.captureProfileRequester;
    vi.spyOn(profileStore, "captureProfileRequester").mockImplementationOnce((scope) => {
      const requester = capture(scope);
      profileStore.setActiveProfile(env, "other");
      return requester;
    });
    const result = await run(["connection", action, ...(action === "set" ? ["--studio-server", "https://changed.example"] : [])]);
    expect(result.code).toBe(0);
    expect(getProfile(env, "other")?.connection).toEqual(original);
    expect(getProfile(env, "operator")?.connection).toEqual(action === "set" ? { studioServer: "https://changed.example" } : undefined);
  });
  it("masks registered field values before replacing controls in text and JSON", async () => {
    const fixture = "fixtureFirst\tfixtureLast";
    vi.stubEnv("OMEGA_TEST_API_KEY", fixture);
    createProfile({ name: "work", env, label: `before ${fixture} after` });
    for (const flags of [[], ["--json"]]) {
      const { code, out } = await run(["show", "work", ...flags]);
      expect(code).toBe(0);
      expect(out).toContain("before "); expect(out).toContain(" after");
      expect(out).not.toContain("fixtureFirst"); expect(out).not.toContain("fixtureLast");
    }
  });
  it("lists connection metadata from the validated mixed-case record", async () => {
    seed();
    const registry = loadProfileRegistry(env), connection = { studioServer: "https://work.example" };
    fs.writeFileSync(profilesRegistryPath(env), JSON.stringify({ ...registry, profiles: [{ ...registry.profiles[0], name: "Work", connection }] }));
    const { code, out } = await run(["list", "--json"]);
    expect(code).toBe(0);
    expect(JSON.parse(out).profiles).toContainEqual({ name: "Work", role: "tenant", active: false, connection });
  });
  it.each(["set", "clear"])('renders the connection %s receipt for its own write, not the next writer', async (action) => {
    seed();
    const save = profileStore.setProfileConnection;
    vi.spyOn(profileStore, "setProfileConnection").mockImplementationOnce((scope, name, value, requester) => {
      const written = save(scope, name, value, requester);
      save(scope, name, { studioServer: "https://next.example" }, requester);
      return written;
    });
    const result = await run(["connection", action, "work", ...(action === "set" ? ["--studio-server", "https://first.example"] : [])]);
    expect(result.code).toBe(0);
    expect(result.out).toContain(action === "set" ? "https://first.example" : "not configured");
    expect(result.out).not.toContain("next.example");
  });
  async function dispatch(args: string[]) {
    let out = "";
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { out += String(chunk); return true; });
    const code = process.exitCode;
    try { await main(args); return out; }
    finally { spy.mockRestore(); process.exitCode = code; }
  }
  it("dispatches profiles --help and advertises profiles in generated shell completions", async () => {
    const help = await dispatch(["profiles", "--help"]);
    expect(help).toContain("omega profiles connection show [name] [--json]");
    expect(help).toContain("Local profile metadata; tokenFile is a path only");
    const fish = await dispatch(["completions", "fish"]);
    expect(fish).toContain("complete -c omega -f -n '__fish_use_subcommand' -a profiles -d ");
    for (const verb of ["list", "show", "create", "use", "connection"]) {
      expect(fish).toContain(`complete -c omega -f -n '__fish_seen_subcommand_from profiles' -a ${verb} -d `);
    }
    expect(fs.existsSync(profilesRegistryPath(env))).toBe(false);
  }, 30_000);
  // PUBLIC_HELP_GROUPS on this snapshot lacks every("profiles"); re-enable after integration.
  it.todo("lists profiles in the public help --all inventory", async () => {
    expect(await dispatch(["help", "--all"])).toContain("omega profiles list");
  });
  it("classifies profiles help as text even with --json", async () => {
    for (const args of [["--help", "--json"], ["help", "--json"], ["list", "-h", "--json"]]) {
      expect(promisesJsonOutput(["profiles", ...args])).toBe(false);
      expect(await dispatch(["profiles", ...args])).toEqual((await run(args)).out);
    }
    expect(promisesJsonOutput(["profiles", "list", "--json"])).toBe(true);
  });
  it("treats --label=-h as a literal label in the dispatcher", async () => {
    expect(await dispatch(["profiles", "create", "work", "--label=-h"])).toContain("Created profile");
    expect(getProfile(env, "work")?.label).toBe("-h");
  });
  it("stops help and JSON selection at the option terminator", async () => {
    expect((await run(["show", "--", "-h"])).code).toBe(2);
    expect(promisesJsonOutput(["profiles", "show", "--", "--json"])).toBe(false);
    expect(promisesJsonOutput(["profiles", "list", "--json", "--", "-h"])).toBe(true);
  });
  it("lists all verbs in help without creating storage", async () => {
    for (const args of [[], ["--help"], ["connection", "--help"]]) {
      const result = await run(args);
      expect(result.code).toBe(0);
      for (const verb of ["list", "show", "create", "use", "connection set", "connection show", "connection clear"]) expect(result.out).toContain(`omega profiles ${verb}`);
    }
    expect(fs.existsSync(profilesRegistryPath(env))).toBe(false);
  });
});
