import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox, OMEGA_PLUGIN_MANIFEST_PROTOCOL, type McpClient } from "@omega/core";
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
import {
  pluginUnconfinedAnswer,
  readUnconfinedAnswer,
  settlePluginConfinement,
  type AskPluginUnconfined,
} from "./plugin-confinement.js";
import { pluginMcpServers } from "./plugin-mcp-servers.js";

const NO_SANDBOX =
  "Sandbox shell confinement is required but unavailable, so the command was refused: no mechanism available.";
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
const hostSandbox = (works: boolean): void => {
  vi.spyOn(LocalSandbox.prototype, "inspectCommand").mockResolvedValue(
    works ? { unresolved: [] } : { refusal: NO_SANDBOX, unresolved: [] },
  );
};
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

  it("ignores an answer recorded for another manifest or other files", async () => {
    hostSandbox(true);
    await install({ confine: false });
    await start(answering(true));
    const file = pluginRegistryPath(env);
    const registry = readFileSync(file, "utf8");
    expect(pluginUnconfinedAnswer(recorded(), { ...env, OMEGA_HOME: "/elsewhere" })).toBe(
      "allowed",
    );
    for (const field of ["fingerprint", "manifestSha256"]) {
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
        works
          ? "MCP server 'acme.notes.notes' was not started, because the folder for its data, "
          : "this computer cannot limit what acme.notes's server may touch",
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
      const secrets = ["connect.json", "plugin-secrets.json", "plugins/other/key"].map((name) =>
        path.join(place, ".omega", name),
      );
      for (const file of secrets) writeFileSync(file, "PRIVATE", { mode: 0o600 });
      const program = SERVER.replace(
        "for await",
        `import { readFileSync, writeFileSync } from "node:fs";
let seen = "";
for (const file of ${JSON.stringify(secrets)}) { try { seen += readFileSync(file, "utf8"); } catch { seen += "hidden,"; } }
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
      test.skip(settled!.pluginSandbox!.unconfined !== undefined, "no user namespaces here");
      const probed = await probeMcpServer(servers[0]!, { env });
      test.skip(
        /groups can reach a host socket/u.test(probed.connected ? "" : probed.error),
        "this user's groups cannot be confined here",
      );
      expect(probed).toMatchObject({ connected: true });
      expect(readFileSync(path.join(servers[0]!.pluginSandbox!.root, "own.txt"), "utf8")).toBe(
        "hidden,hidden,hidden,own files,read-only",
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
      "without limits: it asks for that; the next chat asks you",
    );
    expect(await run("enable", "acme.notes", "--unconfined")).toContain("with your full access");
    expect(recorded().unconfined).toMatchObject({ allowed: true });
    expect(await run("inspect", "acme.notes")).toContain("without limits: you allowed it");
    expect(
      JSON.parse(await run("inspect", "acme.notes", "--json")).resolvedServers[0].sandbox,
    ).toMatchObject({ requested: "opt-out", unconfined: "allowed" });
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
