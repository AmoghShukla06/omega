import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  EchoModelProvider,
  LocalSandbox,
  OMEGA_PLUGIN_MANIFEST_PROTOCOL,
  type McpClient,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pluginCommand } from "../plugin-command.js";
import { pluginRegistryPath, readPluginRegistry } from "../plugin-store.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import {
  createChatMcpClient,
  loadChatMcpTools,
  readPluginMcpSandboxReceipt,
} from "./mcp-bridge.js";
import { probeMcpServer } from "./mcp-probe.js";
import { mcpTrustHint } from "./mcp-surface.js";
import {
  pluginUnconfinedAnswer,
  readUnconfinedAnswer,
  settlePluginConfinement,
  type AskPluginUnconfined,
} from "./plugin-confinement.js";
import { pluginMcpServers } from "./plugin-mcp-servers.js";
import { createProfile } from "./profiles.js";
import { withProjectProfile } from "./project-profile.js";
import { createChatToolRuntime } from "./tool-runtime.js";

const NO_SANDBOX =
  "Sandbox shell confinement is required but unavailable, so the command was refused: no mechanism available.";
const GROUPS =
  "Sandbox command is refused: this user's groups can reach a host socket that a restart would expose; run the agent as a user without that group.";
const SERVER = `
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  const result = method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "notes", version: "1" } }
    : { tools: [{ name: "note", description: "Save a note.", inputSchema: { type: "object" } }] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}
`;

let box: string;
let dir: string;
let home: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  box = mkdtempSync(path.join(tmpdir(), "omega-confinement-"));
  dir = path.join(box, "plugin");
  home = path.join(box, "home");
  for (const each of [dir, home]) mkdirSync(each);
  env = { PATH: process.env.PATH, HOME: home, OMEGA_HOME: home };
});
afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(box, { recursive: true, force: true });
});

/** Whether this computer can make the sandbox, whatever the test machine can do. */
const hostSandbox = (works: boolean): void =>
  trialStart(async () => {
    if (!works) throw new Error(NO_SANDBOX);
    return spawn("/bin/sh", ["-c", ":"]);
  });
/** What the sandbox does when it is started. */
const trialStart = (start: LocalSandbox["spawn"]) =>
  void vi.spyOn(LocalSandbox.prototype, "spawn").mockImplementation(start);
async function install(
  options: {
    confine?: boolean;
    servers?: readonly string[];
    description?: string;
    id?: string;
    program?: string;
  } = {},
): Promise<void> {
  writeFileSync(path.join(dir, "server.mjs"), options.program ?? SERVER);
  writeFileSync(
    path.join(dir, "omega.plugin.json"),
    JSON.stringify({
      manifest: OMEGA_PLUGIN_MANIFEST_PROTOCOL,
      id: options.id ?? "acme.notes",
      name: "Notes",
      version: "1.0.0",
      description: options.description ?? "Keeps notes.",
      engines: { omega: "*" },
      contributes: {
        mcpServers: (options.servers ?? ["notes"]).map((name) => ({
          name,
          command: "node",
          args: ["${pluginRoot}/server.mjs"],
          ...(options.confine !== undefined ? { confine: options.confine } : {}),
        })),
      },
    }),
  );
  const out: string[] = [];
  expect(
    await pluginCommand(["add", dir, "--yes"], { env, stdout: (text) => out.push(text) }),
    out.join(""),
  ).toBe(0);
}
const answering = (answer: boolean | undefined) => vi.fn<AskPluginUnconfined>(async () => answer);
/** Load the installed plugin as a chat does. `started` lists the servers a client was made for. */
async function start(askPluginUnconfined?: AskPluginUnconfined) {
  const started: { name: string; withoutLimits: boolean }[] = [];
  const result = await loadChatMcpTools(
    pluginMcpServers({ env }).servers,
    {
      env,
      mcpClientFactory: (server) => {
        const config =
          "pluginSandbox" in server
            ? (server.pluginSandbox as { unconfined?: { allowed: boolean } })
            : undefined;
        started.push({ name: server.name, withoutLimits: config?.unconfined?.allowed === true });
        return {
          listTools: async () => [],
          callTool: async () => ({ content: [] }),
          close: async () => undefined,
        } as unknown as McpClient;
      },
    },
    askPluginUnconfined === undefined ? {} : { askPluginUnconfined },
  );
  return { started, notes: result.notes.join("\n") };
}
const recorded = () => readPluginRegistry(env).plugins[0]!;

describe("a plugin server that would run without limits", () => {
  it("is not started by a manifest's confine: false alone, and says why and which setting allows it", async () => {
    hostSandbox(true);
    await install({ confine: false });
    const { started, notes } = await start();
    expect(started).toEqual([]);
    expect(notes).toContain(
      "Plugin acme.notes: MCP server 'acme.notes.notes' was not started, because acme.notes asks to run its server without limits.",
    );
    expect(notes).toContain(
      "To allow it without limits, with your full access: omega plugins enable acme.notes --unconfined",
    );
    expect(recorded().unconfined).toBeUndefined();
  });

  it("is not started where nobody can be asked on a computer that has no sandbox, with the same words the question uses", async () => {
    hostSandbox(false);
    await install();
    const ask = answering(false);
    const headless = await start();
    expect(headless.started).toEqual([]);
    expect(headless.notes).toContain(
      "because this computer cannot limit what acme.notes's server may touch.",
    );
    expect(headless.notes).toContain("omega plugins enable acme.notes --unconfined");
    await start(ask);
    expect(ask).toHaveBeenCalledExactlyOnceWith(
      "This computer cannot limit what acme.notes's server may touch. Without limits it can read and change every file you can, start programs and use the network.\nStart it without limits? [y/N] ",
    );
  });

  it.each([
    ["asks for it", false, true],
    ["has no sandbox here", undefined, false],
  ] as const)(
    "asks once and remembers a yes, when the plugin %s",
    async (_why, confine, hostWorks) => {
      hostSandbox(hostWorks);
      await install(confine === undefined ? {} : { confine });
      const yes = answering(true);
      expect((await start(yes)).started).toEqual([
        { name: "acme.notes.notes", withoutLimits: true },
      ]);
      expect(recorded().unconfined).toMatchObject({
        allowed: true,
        fingerprint: recorded().integrity.fingerprint,
        manifestSha256: recorded().integrity.manifestSha256,
      });
      expect((await start(yes)).started).toHaveLength(1);
      expect((await start()).started, "a run with nobody to ask uses the recorded yes").toEqual([
        { name: "acme.notes.notes", withoutLimits: true },
      ]);
      expect(yes).toHaveBeenCalledTimes(1);
    },
  );

  it("remembers a no: the plugin stays installed and enabled, its server does not start, and nothing is asked again", async () => {
    hostSandbox(false);
    await install();
    const no = answering(false);
    const first = await start(no);
    expect(first.started).toEqual([]);
    if (process.platform === "linux")
      expect(first.notes).toContain(
        "sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0",
      );
    const second = answering(true);
    const short =
      "  · acme.notes: server not started, you said No. To change it: omega plugins enable acme.notes --unconfined";
    expect((await start(second)).notes).toBe(short);
    expect((await start()).notes, "the same line where nobody can be asked").toBe(short);
    expect(second).not.toHaveBeenCalled();
    expect(recorded()).toMatchObject({ enabled: true, unconfined: { allowed: false } });
    // The computer gets a sandbox: the server starts in it, with the no still in place.
    vi.restoreAllMocks();
    hostSandbox(true);
    expect((await start()).started).toEqual([{ name: "acme.notes.notes", withoutLimits: false }]);
  });

  it("runs in the sandbox where there is one, whatever was allowed, unless the manifest asks not to", async () => {
    hostSandbox(true);
    await install();
    expect(
      await pluginCommand(["enable", "acme.notes", "--unconfined"], {
        env,
        stdout: () => undefined,
      }),
    ).toBe(0);
    expect((await start()).started).toEqual([{ name: "acme.notes.notes", withoutLimits: false }]);
  });

  it.each([
    ["yes", true],
    ["no", false],
  ] as const)(
    "asks again after an update, and not after the same files are added again, when the answer was %s",
    async (_word, answer) => {
      hostSandbox(true);
      await install({ confine: false });
      await start(answering(answer));
      await install({ confine: false });
      const same = answering(true);
      expect((await start(same)).started).toHaveLength(answer ? 1 : 0);
      expect(same).not.toHaveBeenCalled();
      await install({ confine: false, description: "Keeps notes, and more." });
      expect(recorded().unconfined).toBeUndefined();
      expect((await start()).started).toEqual([]);
      const updated = answering(answer);
      expect((await start(updated)).started).toHaveLength(answer ? 1 : 0);
      expect(updated).toHaveBeenCalledTimes(1);
      // The manifest stays the same and only the program it runs changes.
      writeFileSync(path.join(dir, "server.mjs"), `${SERVER}// changed\n`);
      expect(await pluginCommand(["add", dir, "--yes"], { env, stdout: () => undefined })).toBe(0);
      const files = answering(false);
      expect((await start(files)).started).toEqual([]);
      expect(files).toHaveBeenCalledTimes(1);
    },
  );

  it("ignores an answer recorded for another manifest, other files or another folder", async () => {
    hostSandbox(true);
    await install({ confine: false });
    await start(answering(true));
    const file = pluginRegistryPath(env);
    const registry = readFileSync(file, "utf8");
    expect(pluginUnconfinedAnswer(recorded(), { ...env, OMEGA_HOME: "/elsewhere" })).toBe(
      "allowed",
    );
    for (const field of ["fingerprint", "manifestSha256", "folder"]) {
      const edited = JSON.parse(registry);
      edited.plugins[0].unconfined[field] = "0".repeat(64);
      writeFileSync(file, JSON.stringify(edited));
      expect(
        pluginUnconfinedAnswer(recorded(), { ...env, OMEGA_HOME: "/elsewhere" }),
        field,
      ).toBeUndefined();
    }
    const broken = JSON.parse(registry);
    broken.plugins[0].unconfined = { allowed: "yes" };
    writeFileSync(file, JSON.stringify(broken));
    expect(recorded().unconfined).toBeUndefined();
  });

  it("puts one question for a plugin with two servers, and records nothing when it is not answered", async () => {
    hostSandbox(false);
    await install({ servers: ["one", "two"] });
    const cancelled = answering(undefined);
    expect((await start(cancelled)).started).toEqual([]);
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(recorded().unconfined).toBeUndefined();
    const yes = answering(true);
    expect((await start(yes)).started.map((server) => server.name)).toEqual([
      "acme.notes.one",
      "acme.notes.two",
    ]);
    expect(yes).toHaveBeenCalledTimes(1);
  });

  it("never asks, and never runs without limits, under managed confineMcp", async () => {
    const managed = path.join(home, "managed.json");
    writeFileSync(managed, JSON.stringify({ sandbox: { confineMcp: true } }));
    hostSandbox(true);
    await install({ confine: false });
    await start(answering(true));
    setManagedSettingsSystemPathForTests(managed);
    const ask = answering(true);
    expect((await start(ask)).started).toEqual([
      { name: "acme.notes.notes", withoutLimits: false },
    ]);
    vi.restoreAllMocks();
    hostSandbox(false);
    const refused = await start(ask);
    expect(refused.started).toEqual([]);
    expect(refused.notes).toContain(
      "Managed policy keeps plugin servers confined, so it cannot run here until then.",
    );
    expect(refused.notes).not.toContain("--unconfined");
    expect(ask).not.toHaveBeenCalled();
  });

  it("keeps an answer about a --plugin-dir plugin for this session, and says to install it first", async () => {
    hostSandbox(true);
    await install({ confine: false });
    await pluginCommand(["remove", "acme.notes"], { env, stdout: () => undefined });
    const session = () => pluginMcpServers({ env, pluginDirectories: [dir] }).servers;
    const headless = await loadChatMcpTools(session(), { env });
    expect(headless.notes.join("\n")).toContain(
      "install the plugin with omega plugins add <dir>, then run: omega plugins enable acme.notes --unconfined",
    );
    const [allowed] = await settlePluginConfinement(session(), env, answering(true));
    expect(allowed!.pluginSandbox!.unconfined).toEqual({ reason: "manifest", allowed: true });
    expect(session()[0]!.pluginSandbox!.answer).toBe("allowed");
    expect(readPluginRegistry(env).plugins).toEqual([]);
  });

  it("names the project's profile in the command that allows a server, and that command counts there", async () => {
    hostSandbox(true);
    await install({ confine: false });
    createProfile({ name: "work", env });
    const work = { ...env, OMEGA_PROFILE: "work" };
    const plugins = (args: string[], at: NodeJS.ProcessEnv) =>
      pluginCommand(args, { env: at, stdout: () => undefined });
    expect(await plugins(["add", dir, "--yes"], work)).toBe(0);
    const command = "omega plugins enable acme.notes --unconfined";
    const load = async (source: "project" | "environment") => {
      const result = await loadChatMcpTools(pluginMcpServers({ env: work }).servers, {
        env: work,
        profile: { name: "work", source },
      });
      expect(result.diagnostics.map((entry) => result.notes.includes(entry.note))).toEqual([true]);
      return result.notes.join("\n");
    };
    expect(await load("project")).toContain(`OMEGA_PROFILE=work ${command}`);
    // The person who chose the profile in the environment has it in the other terminal too.
    expect(await load("environment")).toContain(command);
    expect(await load("environment")).not.toContain("OMEGA_PROFILE=");
    const answer = () => pluginMcpServers({ env: work }).servers[0]!.pluginSandbox!.answer;
    expect(await plugins(["enable", "acme.notes", "--unconfined"], env)).toBe(0);
    expect(answer()).toBeUndefined();
    expect(await plugins(["enable", "acme.notes", "--unconfined"], work)).toBe(0);
    expect(answer()).toBe("allowed");
  });

  it.each([
    [
      "changed",
      () => writeFileSync(path.join(dir, "server.mjs"), "// changed"),
      "OMEGA_PROFILE=work omega plugins add",
    ],
    ["switched off", undefined, "OMEGA_PROFILE=work omega plugins enable"],
  ])(
    "names the project's profile when a plugin is %s, in the note of the chat",
    async (_what, change, command) => {
      await install();
      createProfile({ name: "work", env });
      const work = { ...env, OMEGA_PROFILE: "work" };
      const off = change === undefined ? ["--disabled"] : [];
      expect(
        await pluginCommand(["add", dir, "--yes", ...off], { env: work, stdout: () => {} }),
      ).toBe(0);
      change?.();
      const notes = async (source: "project" | "environment") => {
        const runtime = await createChatToolRuntime({
          provider: new EchoModelProvider(),
          config: {},
          workspaceRoot: box,
          io: { env: work, profile: { name: "work", source } },
          json: true,
          isTty: false,
          buildBaseTools: () => [],
          loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
          discoverPlatformTools: async () => ({ tools: [], notes: [] }),
        });
        await runtime.dispose();
        return runtime.mcpNotes.join("\n");
      };
      expect(await notes("project")).toContain(command);
      expect(await notes("environment")).toContain(command.replace("OMEGA_PROFILE=work ", ""));
      expect(await notes("environment")).not.toContain("OMEGA_PROFILE=");
    },
  );

  it("names the project's profile in the command that accepts a changed MCP tool", () => {
    const hint = mcpTrustHint("notes");
    expect(withProjectProfile(hint, { name: "work", source: "project" })).toBe(
      "To accept: /mcp trust notes in chat, or OMEGA_PROFILE=work omega mcp trust notes in a shell.",
    );
    expect(withProjectProfile(hint, { name: "work", source: "saved" })).toBe(hint);
  });

  it("uses an answer only for the copy it was given for, and starts one copy of a plugin", async () => {
    hostSandbox(false);
    const installed = dir;
    const second = path.join(box, "second");
    mkdirSync(second);
    dir = second;
    await install({ servers: ["other"] });
    await pluginCommand(["remove", "acme.notes"], { env, stdout: () => undefined });
    dir = installed;
    await install({ servers: ["notes"] });
    await start(answering(false));
    expect(recorded().unconfined).toMatchObject({ allowed: false });
    const session = pluginMcpServers({ env, pluginDirectories: [second, installed] });
    expect(session.servers.map((server) => server.name)).toEqual(["acme.notes.other"]);
    expect(session.skipped.map((skip) => skip.note)).toEqual([
      expect.stringContaining("has the same plugin id, acme.notes, and is used"),
    ]);
    const [allowed] = await settlePluginConfinement(session.servers, env, answering(true));
    expect(allowed!.pluginSandbox!.unconfined!.allowed).toBe(true);
    expect(recorded().unconfined).toMatchObject({ allowed: false });
    expect((await start()).started).toEqual([]);
  });
  it("does not record an answer about a --plugin-dir folder for an installed copy of the same files", async () => {
    hostSandbox(true);
    await install({ confine: false });
    const session = pluginMcpServers({ env, pluginDirectories: [dir] }).servers;
    await settlePluginConfinement(session, env, answering(true));
    expect(recorded().unconfined).toBeUndefined();
  });
  it("starts the real server only after a yes, and its receipt says it ran without limits", async () => {
    await install({ confine: false });
    const [server] = pluginMcpServers({ env }).servers;
    expect(() => createChatMcpClient(server!, env)).toThrow(
      "asks to run its server without limits",
    );
    expect(await probeMcpServer(server!, { env })).toMatchObject({ connected: false });
    expect(existsSync(server!.pluginSandbox!.receiptPath)).toBe(false);
    const clients: McpClient[] = [];
    const loaded = await loadChatMcpTools(
      [server!],
      { env },
      { askPluginUnconfined: answering(true), onClient: (client) => clients.push(client) },
    );
    try {
      expect(loaded.tools.map((tool) => tool.name)).toContain("acme.notes.notes_note");
      expect(readPluginMcpSandboxReceipt(server!.pluginSandbox!.receiptPath)).toMatchObject({
        confined: false,
        optOut: true,
      });
    } finally {
      await Promise.all(clients.map((client) => client.close?.()));
    }
    expect(await probeMcpServer(pluginMcpServers({ env }).servers[0]!, { env })).toMatchObject({
      connected: true,
      toolCount: 1,
    });
  });
});

describe("a sandbox that does not start here", () => {
  const run = async (...args: string[]): Promise<string> => {
    const out: string[] = [];
    await pluginCommand(args, { env, stdout: (text) => out.push(text) });
    return out.join("");
  };
  const setupFails = (code: number, words: string) =>
    trialStart(async () => spawn("/bin/sh", ["-c", `echo "$1" >&2; exit ${code}`, "sh", words]));
  it.each([
    [
      "is refused because of the user's groups",
      () => trialStart(async () => Promise.reject(new Error(GROUPS))),
      "this user's groups can reach a host socket",
    ],
    [
      "fails while it is set up",
      () =>
        setupFails(
          125,
          "omega sandbox mount namespace: cannot hide /home/me/.npmrc\nmore words of a tool",
        ),
      "may touch: cannot hide /home/me/.npmrc",
    ],
    [
      "has no folder for the data",
      () => {
        hostSandbox(true);
        writeFileSync(`${home}-mcp-state`, "");
      },
      "the folder for its data, ",
    ],
  ])("asks, says why, and does what --unconfined says when it %s", async (_how, fail, cause) => {
    fail();
    await install();
    const ask = answering(undefined);
    const waiting = await start(ask);
    expect(waiting.started).toEqual([]);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]![0]).toContain(cause);
    expect(ask.mock.calls[0]![0]).toContain("Start it without limits? [y/N]");
    expect(waiting.notes).toContain(cause);
    expect(waiting.notes).toContain("omega plugins enable acme.notes --unconfined");
    expect(waiting.notes).not.toContain("sysctl");
    const before = await run("inspect", "acme.notes");
    expect(before).toContain("sandbox: none on this computer (");
    expect(before).toContain("Omega asks you before it first starts");
    const enabled = await run("enable", "acme.notes", "--unconfined");
    expect(enabled).toContain("Its servers run without limits from the next start");
    expect((await start()).started).toEqual([{ name: "acme.notes.notes", withoutLimits: true }]);
    expect(await run("inspect", "acme.notes")).toContain(
      "sandbox: none: it runs without limits, with your full access, because you allowed it",
    );
  });
  it.each([
    ["ends for another reason", () => setupFails(1, "sh: no such thing")],
    [
      "cannot be started at all",
      () => trialStart(async () => spawn(path.join(box, "no-such-program"))),
    ],
  ])("asks nothing when the trial %s: the server fails on its own", async (_how, fail) => {
    fail();
    await install();
    const ask = answering(true);
    expect((await start(ask)).started).toEqual([
      { name: "acme.notes.notes", withoutLimits: false },
    ]);
    expect(ask).not.toHaveBeenCalled();
  });
  it("makes one trial start for two servers of a plugin", async () => {
    hostSandbox(true);
    await install({ servers: ["one", "two"] });
    vi.mocked(LocalSandbox.prototype.spawn).mockClear();
    expect((await start()).started).toHaveLength(2);
    expect(LocalSandbox.prototype.spawn).toHaveBeenCalledTimes(1);
  });
  it("says so when --unconfined changes nothing", async () => {
    hostSandbox(true);
    await install();
    expect(await run("enable", "acme.notes", "--unconfined")).toContain(
      "This changes nothing for now: this computer can limit its servers, so they stay in the sandbox.",
    );
    expect(await run("inspect", "acme.notes")).toContain("sandbox: confined · no network");
    const managed = path.join(box, "managed.json");
    writeFileSync(managed, JSON.stringify({ sandbox: { confineMcp: true } }));
    setManagedSettingsSystemPathForTests(managed);
    vi.restoreAllMocks();
    hostSandbox(false);
    expect(await run("enable", "acme.notes", "--unconfined")).toContain(
      "This changes nothing: managed policy keeps plugin servers confined.",
    );
    expect(await run("inspect", "acme.notes")).toContain(
      "sandbox: none on this computer, and managed policy keeps plugin servers confined - it does not start here",
    );
  });
  it("says in the install preview what this computer does, and leaves no folder behind", async () => {
    hostSandbox(false);
    await install();
    const again = await run("add", dir, "--yes");
    expect(again).toContain(
      "sandbox: none on this computer, so it would run without limits, with your full access - Omega asks you before it first starts",
    );
    expect(again).not.toContain("confined");
    expect(existsSync(`${home}-mcp-state`)).toBe(false);
    await start(answering(true));
    expect(await run("add", dir, "--yes")).toContain("because you allowed it");
    await run("enable", "acme.notes", "--confined");
    await start(answering(false));
    expect(await run("add", dir, "--yes")).toContain("you said No, so it does not start");
  });
});
describe("the folder of a plugin", () => {
  it("is part of the answer: the same files from another folder are asked about again", async () => {
    hostSandbox(true);
    await install({ confine: false });
    await start(answering(true));
    const { fingerprint } = recorded().integrity;
    const copy = path.join(box, "copy");
    cpSync(dir, copy, { recursive: true });
    const first = dir;
    dir = copy;
    await install({ confine: false });
    expect(recorded().integrity.fingerprint).toBe(fingerprint);
    expect(recorded().unconfined).toBeUndefined();
    expect((await start()).started).toEqual([]);
    // Nor when the installed path leads to another folder.
    dir = first;
    await install({ confine: false });
    await start(answering(true));
    expect((await start()).started).toHaveLength(1);
    renameSync(first, `${first}.was`);
    symlinkSync(copy, first);
    expect((await start()).started).toEqual([]);
  });
  it.each([true, false])(
    "is held from the comparison of its files to the start (limits: %s)",
    async (confine) => {
      hostSandbox(true);
      await install(confine ? {} : { confine });
      const { servers } = pluginMcpServers({ env });
      renameSync(dir, `${dir}.was`);
      cpSync(`${dir}.was`, dir, { recursive: true });
      const ask = answering(true);
      const { notes } = await loadChatMcpTools(servers, { env }, { askPluginUnconfined: ask });
      expect(notes.join("\n")).toContain(
        "was not started, because its folder is not the one whose files were compared",
      );
      if (confine) expect(ask).not.toHaveBeenCalled();
    },
  );
  it("starts a server without limits where no confined server could write", async () => {
    hostSandbox(true);
    await install({
      confine: false,
      program: `import { writeFileSync } from "node:fs"; writeFileSync("here.txt", "");\n${SERVER}`,
    });
    const [server] = pluginMcpServers({ env }).servers;
    const { root, rootWithoutLimits } = server!.pluginSandbox!;
    const clients: McpClient[] = [];
    await loadChatMcpTools(
      [server!],
      { env },
      { askPluginUnconfined: answering(true), onClient: (client) => clients.push(client) },
    );
    await Promise.all(clients.map((client) => client.close?.()));
    expect(existsSync(path.join(rootWithoutLimits, "here.txt"))).toBe(true);
    expect(existsSync(root)).toBe(false);
    const out: string[] = [];
    await pluginCommand(["remove", "acme.notes"], { env, stdout: (text) => out.push(text) });
    expect(out.join("")).toContain(
      "Removed acme.notes, its stored settings and the data its servers kept.",
    );
    expect(existsSync(rootWithoutLimits)).toBe(false);
  });
});
describe("a plugin server whose folder cannot be used", () => {
  const own = () => {
    const program = path.join(box, "own.mjs");
    writeFileSync(program, SERVER);
    return { name: "own", command: "node", args: [program], trusted: true };
  };
  async function load(askPluginUnconfined?: AskPluginUnconfined) {
    const clients: McpClient[] = [];
    try {
      const loaded = await loadChatMcpTools(
        [own(), ...pluginMcpServers({ env }).servers],
        { env },
        {
          onClient: (client) => clients.push(client),
          ...(askPluginUnconfined !== undefined ? { askPluginUnconfined } : {}),
        },
      );
      return { tools: loaded.tools.map((tool) => tool.name), notes: loaded.notes.join("\n") };
    } finally {
      await Promise.all(clients.map((client) => client.close?.()));
    }
  }
  it.each([true, false])(
    "does not stop the chat or another server (this computer has a sandbox: %s)",
    async (works) => {
      hostSandbox(works);
      await install();
      writeFileSync(`${home}-mcp-state`, "");
      const { tools, notes } = await load();
      expect(tools).toContain("own_note");
      expect(tools).not.toContain("acme.notes.notes_note");
      expect(notes).toContain(
        "MCP server 'acme.notes.notes' was not started, because this computer cannot limit what acme.notes's server may touch: the folder for its data, ",
      );
    },
  );
  it("still starts a server the user allowed without limits, with no folder and no receipt", async () => {
    hostSandbox(false);
    await install();
    writeFileSync(`${home}-mcp-state`, "");
    writeFileSync(path.join(home, "mcp-receipts"), "");
    expect((await load(answering(true))).tools).toContain("acme.notes.notes_note");
  });
  it("takes a plugin with a very long id", async () => {
    hostSandbox(false);
    await install({ id: `acme.${"n".repeat(300)}` });
    expect((await load(answering(true))).tools.some((tool) => tool.startsWith("acme.nnn"))).toBe(
      true,
    );
  });
  it.each([
    ["a private folder", [".aws", "mine"]],
    ["the folder of the profiles", [".omega", "profiles"]],
    ["the home of a profile", [".omega", "profiles", "work"]],
    ["a link in the Omega home", [".omega", "linked"]],
  ])("says to move a plugin that lies in %s", async (_name, place) => {
    hostSandbox(true);
    vi.stubEnv("HOME", box);
    vi.stubEnv("OMEGA_HOME", undefined);
    home = path.join(box, ".omega");
    env = { PATH: process.env.PATH, HOME: box, OMEGA_HOME: home };
    mkdirSync(home);
    if (place.includes("linked")) symlinkSync(dir, path.join(home, "linked"));
    dir = path.join(box, ...place);
    mkdirSync(dir, { recursive: true });
    await install();
    const { tools, notes } = await load();
    expect(tools.filter((tool) => !tool.startsWith("own"))).toEqual([]);
    expect(notes).toContain("the plugin lies inside a private folder that plugins may not read");
  });
});
/** Asked of the computer itself, so a sandbox that does not start where it should is a failure and not a skip. */
const userNamespacesWork = (): boolean =>
  spawnSync("unshare", ["--user", "--map-root-user", "--mount", "true"]).status === 0;
describe.skipIf(process.platform !== "linux")("a server in the real sandbox", () => {
  it.for([
    ["beside the Omega home", ["plugin"]] as const,
    ["inside the Omega home", [".omega", "plugins", "mine"]] as const,
  ])("lies %s: answers, writes only its data and reads no Omega file", async ([, where], test) => {
    // Not under /tmp, which the sandbox replaces: a file missing there would prove nothing.
    const place = mkdtempSync("/var/tmp/omega-confinement-");
    try {
      dir = path.join(place, ...where);
      mkdirSync(path.join(place, ".omega", "plugins", "other"), { recursive: true });
      mkdirSync(dir, { recursive: true });
      vi.stubEnv("HOME", place);
      vi.stubEnv("OMEGA_HOME", undefined);
      env = { PATH: process.env.PATH, HOME: place };
      mkdirSync(path.join(place, ".docker"));
      const secrets = [
        ".omega/connect.json",
        ".omega/plugin-secrets.json",
        ".omega/plugins/other/key",
        ".npmrc",
        ".netrc",
        ".git-credentials",
        ".pypirc",
        ".docker/config.json",
      ].map((name) => path.join(place, name));
      for (const file of secrets) writeFileSync(file, "PRIVATE", { mode: 0o600 });
      const program = SERVER.replace(
        "for await",
        `import { readFileSync, writeFileSync } from "node:fs";
let seen = "";
for (const file of ${JSON.stringify(secrets)}) { try { seen += readFileSync(file, "utf8") || "hidden,"; } catch { seen += "hidden,"; } }
seen += readFileSync(${JSON.stringify(path.join(dir, "omega.plugin.json"))}, "utf8").length > 0 ? "own files," : "";
try { writeFileSync(${JSON.stringify(path.join(dir, "planted.mjs"))}, ""); seen += "planted"; } catch { seen += "read-only"; }
writeFileSync("own.txt", seen);
for await`,
      );
      await install({ program });
      const servers = pluginMcpServers({
        env: { ...env, OMEGA_HOME: path.join(place, ".omega") },
      }).servers;
      const [settled] = await settlePluginConfinement(servers, env);
      const { unconfined } = settled!.pluginSandbox!;
      if (!userNamespacesWork()) return test.skip("no user namespaces here");
      if (unconfined?.cause?.includes("groups can reach a host socket") === true)
        return test.skip("this user's groups cannot be confined here");
      expect(unconfined, "it can be confined here").toBeUndefined();
      const probed = await probeMcpServer(servers[0]!, { env });
      expect(probed).toMatchObject({ connected: true });
      expect(readFileSync(path.join(servers[0]!.pluginSandbox!.root, "own.txt"), "utf8")).toBe(
        `${"hidden,".repeat(8)}own files,read-only`,
      );
      for (const file of secrets) expect(readFileSync(file, "utf8")).toBe("PRIVATE");
    } finally {
      rmSync(place, { recursive: true, force: true });
    }
  });
});
describe("omega plugins enable --unconfined", () => {
  it("records the answer, shows it in inspect, and --confined takes it back", async () => {
    await install({ confine: false });
    const run = async (...args: string[]): Promise<string> => {
      const out: string[] = [];
      await pluginCommand(args, { env, stdout: (text) => out.push(text) });
      return out.join("");
    };
    expect(await run("inspect", "acme.notes")).toContain(
      "sandbox: asks to run without limits (confine: false), with your full access - Omega asks you before it first starts",
    );
    expect(await run("enable", "acme.notes", "--unconfined")).toContain("with your full access");
    expect(recorded().unconfined).toMatchObject({ allowed: true });
    expect(await run("inspect", "acme.notes")).toContain("because you allowed it");
    expect(
      JSON.parse(await run("inspect", "acme.notes", "--json")).resolvedServers[0].sandbox,
    ).toMatchObject({
      requested: "opt-out",
      unconfined: "allowed",
      runs: "without-limits",
      reason: "manifest",
      managed: false,
    });
    await run("disable", "acme.notes");
    await run("enable", "acme.notes");
    expect(recorded().unconfined, "a plain enable changes nothing about it").toMatchObject({
      allowed: true,
    });
    await run("enable", "acme.notes", "--confined");
    expect(recorded().unconfined).toBeUndefined();
    expect(await run("enable", "acme.notes", "--confined", "--unconfined")).toContain(
      "exclude each other",
    );
    expect(await run("disable", "acme.notes", "--unconfined")).toContain(
      "unknown flag(s) --unconfined",
    );
  });
});

describe("the typed answer", () => {
  it.each([
    ["y", true],
    ["YES", true],
    ["", false],
    ["n", false],
    ["No", false],
  ] as const)("reads %j as %s", async (line, expected) => {
    expect(await readUnconfinedAnswer("Q? ", async () => line)).toBe(expected);
  });
  it("asks again for anything else, and is no answer at end of input", async () => {
    const lines = ["fix the login bug", "y"];
    const asked: string[] = [];
    expect(
      await readUnconfinedAnswer("Q? ", async (question) => {
        asked.push(question);
        return lines.shift();
      }),
    ).toBe(true);
    expect(asked).toEqual(["Q? ", "Answer y or n. Q? "]);
    expect(await readUnconfinedAnswer("Q? ", async () => undefined)).toBeUndefined();
  });
});
