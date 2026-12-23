// Getting in (STUDIO-10X §6.1, lane L5): the project's key (OD-1 b), Studio's own port, the models line, the four
// lines a terminal gets, opening the browser without putting the key on a command line, and the o and q keys.
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { signInGuardInstalled, signInGuardNodeOption } from "../../../../scripts/lib/no-sign-in-guard.mjs";
import { parseStudioDevArgs, startStudioDev, type StudioDevHandle } from "./dev-command.js";
import { problemLine, projectLines, STUDIO_GUIDE_URL, studioDevHumanLines, whereLine } from "./dev-human-print.js";
import { mintStudioKey, projectStudioKey, STUDIO_KEY_FILE } from "./dev-key.js";
import { keyAction } from "./dev-keys-input.js";
import { credentialNames, declaredEnvNames, modelsLine, projectModels, projectModelSpecs, projectUsesEcho } from "./dev-models.js";
import { forwardingPage, httpHandler, openCommand, STUDIO_OPEN_FILE, studioOpener } from "./dev-open.js";
import { BROWSER_BLOCKED_PORTS, candidatePorts, DEFAULT_STUDIO_PORT, exactPortProblem, startOnFreePort } from "./dev-port.js";
import { keyLine, printStudioDevStart } from "./dev-print.js";
import { STOP_SIGNALS } from "./dev-start.js";
import { runStudioDevInTerminal } from "./dev-terminal.js";

// Core's keyless setup installs the in-process sign-in guard AND appends its Node-child preload.
// These synthetic projects exercise the real protected worker, which must refuse every preload (L06).
// Remove ONLY that exact test-owned suffix for this file; keep the in-process guard/report hooks and
// every other startup option. Descendant preload coverage is intentionally absent for these fixtures.
// Restore the exact original environment after the file; no product code filters a forbidden option.
let guardedNodeOptions: string | undefined;
beforeAll(() => {
  guardedNodeOptions = process.env.NODE_OPTIONS;
  expect(signInGuardInstalled()).toBe(true);
  const guard: string = signInGuardNodeOption();
  if (guardedNodeOptions === guard) delete process.env.NODE_OPTIONS;
  else if (guardedNodeOptions?.endsWith(` ${guard}`)) process.env.NODE_OPTIONS = guardedNodeOptions.slice(0, -guard.length - 1);
  else throw new Error("SETUP_FAILURE: expected the exact test sign-in guard preload suffix");
});
afterAll(() => {
  if (guardedNodeOptions === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = guardedNodeOptions;
});

const dirs: string[] = [];
const handles: StudioDevHandle[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
async function temp(name: string): Promise<string> {
  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), `omega-dev-${name}-`)));
  dirs.push(dir);
  return dir;
}
const KEY = /^[A-Za-z0-9_-]{43}$/;

describe("the project's key (OD-1 b)", () => {
  it("is written once (0600), kept on the next start, and replaced by --new-key", async () => {
    const root = await temp("key");
    const first = projectStudioKey(root);
    expect(first.origin).toBe("new");
    expect(first.key).toMatch(KEY);
    expect(first.file).toBe(path.join(root, STUDIO_KEY_FILE));
    expect(lstatSync(first.file).mode & 0o777).toBe(0o600);
    expect(readFileSync(first.file, "utf8")).toBe(`${first.key}\n`);
    // git never picks the key up: .omega/ gets a .gitignore of its own when it has none (and one it has is kept).
    expect(readFileSync(path.join(root, ".omega", ".gitignore"), "utf8")).toContain("\n*\n");
    writeFileSync(path.join(root, ".omega", ".gitignore"), "mine\n");
    projectStudioKey(root, { rotate: true });
    expect(readFileSync(path.join(root, ".omega", ".gitignore"), "utf8")).toBe("mine\n");
    const kept = projectStudioKey(root);
    expect(kept.origin).toBe("kept");
    const rotated = projectStudioKey(root, { rotate: true });
    expect([rotated.origin, rotated.key === kept.key, rotated.key]).toEqual(["rotated", false, expect.stringMatching(KEY)]);
    expect(projectStudioKey(root).key).toBe(rotated.key);
  });

  it("never uses a key others can read, a file that is not a key, or a link; a new key replaces each", async () => {
    const root = await temp("key-bad");
    const file = path.join(root, STUDIO_KEY_FILE);
    mkdirSync(path.dirname(file), { recursive: true });
    const old = mintStudioKey();
    writeFileSync(file, `${old}\n`, { mode: 0o644 });
    chmodSync(file, 0o644);
    const widened = projectStudioKey(root);
    expect([widened.origin, widened.key === old, lstatSync(file).mode & 0o777]).toEqual(["new", false, 0o600]);
    writeFileSync(file, "not a key\n", { mode: 0o600 });
    expect(projectStudioKey(root).origin).toBe("new");
    // A link at the key's place is replaced, never followed: the file it pointed to is left as it was.
    const elsewhere = path.join(root, "elsewhere.txt");
    writeFileSync(elsewhere, "keep me\n");
    rmSync(file);
    symlinkSync(elsewhere, file);
    const replaced = projectStudioKey(root);
    expect([replaced.origin, lstatSync(file).isSymbolicLink(), readFileSync(elsewhere, "utf8")]).toEqual(["new", false, "keep me\n"]);
  });

  it("omega dev serves the kept key, so a second start opens with the first start's link; --new-key does not", async () => {
    const root = await temp("key-dev");
    writeFileSync(path.join(root, "workflow.mjs"), "export const workflow = { id: 'k', name: 'K', nodes: [{ id: 'input', kind: 'input' }], edges: [] };\n");
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [{ id: "k", kind: "workflow", module: "./workflow.mjs", export: "workflow" }] }));
    const start = async (extra: string[]) => {
      const handle = await startStudioDev(parseStudioDevArgs(["--project", root, "--port", "0", ...extra], root));
      handles.push(handle);
      return handle;
    };
    const status = (handle: StudioDevHandle, key: string) =>
      fetch(`${handle.server.url}/studio/v1/info`, { headers: { authorization: `Bearer ${key}` } }).then((response) => response.status);
    const first = await start([]);
    const key = first.server.token;
    expect([first.key.origin, first.root, first.key.key]).toEqual(["new", root, key]);
    await first.close();
    handles.splice(handles.indexOf(first), 1);
    const second = await start([]);
    expect([second.key.origin, second.server.token, await status(second, key)]).toEqual(["kept", key, 200]);
    await second.close();
    handles.splice(handles.indexOf(second), 1);
    const third = await start(["--new-key"]);
    expect([third.key.origin, third.server.token === key, await status(third, key)]).toEqual(["rotated", false, 401]);
    // Site claims gate AE (AE2): the link keeps working only on the same host and port with the key unchanged. RC walk 4
    // R5: the default line is short; --new-key prints its own line (below) and omega dev --help keeps the whole rule.
    expect(keyLine("kept")).toBe("  Key: .omega/studio.key (only you can read it); the link works after a restart on the same host and port.");
    expect(keyLine("rotated")).toContain("links with the old key cannot open this server. Other instances still running keep their keys.");
  }, 60_000);
});

describe("Studio's own port", () => {
  it("starts at Studio's own port, 4191 (the spec moved from 4190, which Firefox and Safari refuse), else the next free one; an exact --port is that port only", async () => {
    expect(DEFAULT_STUDIO_PORT).toBe(4191);
    expect(BROWSER_BLOCKED_PORTS.has(4190)).toBe(true);
    expect(candidatePorts({ kind: "default" }, 3)).toEqual([4191, 4192, 4193]);
    expect(candidatePorts({ kind: "exact", port: 0 })).toEqual([0]);
    const taken = (port: number) => Object.assign(new Error(`listen EADDRINUSE ${port}`), { code: "EADDRINUSE" });
    const tried: number[] = [];
    const started = await startOnFreePort({ kind: "default" }, async (port) => { tried.push(port); if (port < 4194) throw taken(port); return port; });
    expect([started, tried]).toEqual([4194, [4191, 4192, 4193, 4194]]);
    await expect(startOnFreePort({ kind: "exact", port: 4191 }, async (port) => { throw taken(port); }))
      .rejects.toThrow("Port 4191 is in use. Stop what holds it, or start omega dev without --port to take the next free one.");
    await expect(startOnFreePort({ kind: "default" }, async (port) => { throw taken(port); }, 2)).rejects.toThrow("Ports 4191 to 4192 are all in use");
    // An exact port a browser refuses is refused before anything starts, in the flag and in the start.
    expect(exactPortProblem(4190)).toBe("Port 4190 is on the Fetch Standard's blocked-port list: Firefox and Safari will not open Studio there. Pick another --port.");
    expect([exactPortProblem(0), exactPortProblem(4191)]).toEqual([undefined, undefined]);
    expect(() => parseStudioDevArgs(["--port", "4190"])).toThrow("Port 4190 is on the Fetch Standard's blocked-port list");
    await expect(startOnFreePort({ kind: "exact", port: 6000 }, async (port) => port)).rejects.toThrow("Port 6000 is on the Fetch Standard");
    await expect(startOnFreePort({ kind: "default" }, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
  });
});

describe("the models line (names only)", () => {
  const project = {
    entries: [
      { body: { agents: [{ model: "vertex:gemini-3.5-flash" }, { model: "support-function-deterministic" }], workflow: { nodes: [] } } },
      { body: { agents: [], workflow: { nodes: [{ config: { agent: { model: "vertex:gemini-3.5-flash" } } }, { config: { agent: { model: "openai:gpt-5-mini" } } }] } } },
      { loadError: { code: "module_failed" } }
    ]
  } as never;

  it("lists each vendor:model once, says which have a credential, and what happens without one", () => {
    expect(projectModelSpecs(project)).toEqual(["vertex:gemini-3.5-flash", "openai:gpt-5-mini"]);
    const none = projectModels(projectModelSpecs(project), credentialNames({ PATH: "/bin", OPENAI_API_KEY: " " }));
    expect(none.map((item) => [item.spec, item.ready])).toEqual([["vertex:gemini-3.5-flash", false], ["openai:gpt-5-mini", false]]);
    expect(modelsLine(none, false)).toBe("Models: none found for gemini-3.5-flash (Vertex), gpt-5-mini (OpenAI); " +
      "set GOOGLE_APPLICATION_CREDENTIALS or OPENAI_API_KEY to run the agents that use them");
    expect(modelsLine(none.slice(0, 1), true)).toBe("Models: none found for gemini-3.5-flash (Vertex); Studio will ask for one when you run an agent");
    const vertex = projectModels(["vertex:gemini-3.5-flash"], credentialNames({ GOOGLE_APPLICATION_CREDENTIALS: "/k.json" }));
    expect(modelsLine(vertex, false)).toBe("Models: gemini-3.5-flash (Vertex)");
    const mixed = projectModels(projectModelSpecs(project), credentialNames({ OMEGA_VERTEX_CREDS: "/k.json" }));
    expect(modelsLine(mixed, false)).toBe("Models: gemini-3.5-flash (Vertex); none found for gpt-5-mini (OpenAI), set OPENAI_API_KEY to run the agents that use it");
    expect(modelsLine([], false)).toBe("Models: none needed");
    expect(modelsLine([], true, true)).toBe("Models: echo (offline stub — repeats your message); connect a real model in Studio or run omega login <vendor>");
    expect(projectUsesEcho({ entries: [{ body: { agents: [{ model: "echo" }], workflow: { nodes: [] } } }] } as never)).toBe(true);
    expect(projectUsesEcho(project)).toBe(false);
    expect(projectModels(["acme:big"], new Set())[0]).toMatchObject({ vendor: "acme", ready: null });
  });

  it("counts a variable the project's manifest env declares, by name, from a map or a dotenv file", async () => {
    const root = await temp("env");
    writeFileSync(path.join(root, ".env.studio"), "# keys\nexport GOOGLE_APPLICATION_CREDENTIALS=/keys/v.json\nEMPTY=\n");
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({
      env: ".env.studio", entries: [{ id: "a", kind: "workflow", module: "./a.mjs", export: "workflow", env: { OPENAI_API_KEY: "sk-x", BLANK: "" } }]
    }));
    expect(declaredEnvNames(root)).toEqual(["GOOGLE_APPLICATION_CREDENTIALS", "OPENAI_API_KEY"]);
    expect(declaredEnvNames(path.join(root, "nowhere"))).toEqual([]);
  });
});

describe("the four lines a terminal gets", () => {
  const base = {
    url: "http://127.0.0.1:4191", pageUrl: "http://127.0.0.1:4191/#t=KEY", root: "/p", storePath: "/p/.omega/studio/studio.sqlite",
    models: "Models: gemini-3.5-flash (Vertex)", keys: true
  };
  const entry = (id: string, label: string, extra: Record<string, unknown> = {}) => ({ id, label, kind: "workflow", body: {}, ...extra });
  const project = { name: "support-desk", source: "manifest", entries: [entry("support", "Support"), entry("research-team", "Research team"), entry("order-router", "Order router")] };

  it("opened: where, the project, the models and the store, the keys; and no key anywhere", () => {
    const lines = studioDevHumanLines({ ...base, opened: { opened: true }, project, runnable: new Set(["support", "research-team", "order-router"]) } as never);
    expect(lines).toEqual([
      "Studio is open at http://127.0.0.1:4191  (opened in your browser; press o to open it again)",
      "Project support-desk · 3 agents ready · Omega",
      "Models: gemini-3.5-flash (Vertex) · conversations are kept in .omega/studio/studio.sqlite on this machine",
      `Guide: ${STUDIO_GUIDE_URL} (press ? inside Studio for shortcuts and help)`,
      "Press o to open Studio, q to stop"
    ]);
    expect(lines.join("\n")).not.toContain("KEY");
  });

  it("not opened: the link to open, with why; and one line per agent that did not load or cannot run, with the fix", () => {
    expect(whereLine({ ...base, opened: undefined })).toBe("Studio is ready at http://127.0.0.1:4191/#t=KEY  (open this link; press o to open it in your browser)");
    expect(whereLine({ ...base, opened: { opened: false, reason: "BROWSER is set to none" }, keys: false }))
      .toBe("Studio is ready at http://127.0.0.1:4191/#t=KEY  (could not open a browser: BROWSER is set to none; open this link)");
    const broken = {
      ...project,
      entries: [...project.entries, entry("legacy", "Support legacy", {
        body: undefined, loadError: { code: "missing_dependency", message: 'Entry "legacy" needs the package "@acme/crm", which is not installed.\nat …', hint: "Run pnpm add @acme/crm" }
      }), entry("helper", "Helper", { kind: "agent" })]
    };
    expect(projectLines(broken as never, new Set(["support", "research-team", "order-router"]))).toEqual([
      "Project support-desk · 3 of 5 agents ready · Omega",
      '  Support legacy did not load: Entry "legacy" needs the package "@acme/crm", which is not installed. Run pnpm add @acme/crm',
      "  Helper can't run here: nothing to chat with it on; export app (createOmega) beside it."
    ]);
    expect(problemLine("x", "module ./x.ts was not found", null)).toBe("x did not load: module ./x.ts was not found.");
  });

  it("the listing a script reads counts as ready only what the server can run, and says why of each other entry", () => {
    const entry = (id: string, kind: string, body: object | undefined, loadError?: object) => ({ id, kind, label: id, source: { module: `./${id}.ts`, export: "x" }, body, loadError });
    const server = {
      url: "http://127.0.0.1:4191", pageUrl: "http://127.0.0.1:4191/#t=k", allowedOrigins: [], embedOrigins: [], retention: { deletedRunIds: [] }, recoveredRunIds: [],
      project: { entries: [
        entry("workflow", "workflow", { agents: [], tools: [], fixture: {} }),
        entry("agent", "agent", { agents: [], tools: [] }),
        entry("broken", "workflow", undefined, { message: "Cannot find module './x'", hint: null })
      ] }
    } as never;
    const lines: string[] = [];
    printStudioDevStart(server, "/p/.omega/studio/studio.sqlite", (line) => lines.push(line));
    const at = lines.indexOf("Entries: workflow (1 of 3 ready)");
    expect(at).toBeGreaterThan(0);
    expect(lines.slice(at + 1, at + 3)).toEqual([
      "  agent can't run here: nothing to chat with it on; export app (createOmega) beside it.",
      "  broken did not load: Cannot find module './x'."
    ]);
  });

  it("an empty folder says there are no agents yet and what Studio shows; without a terminal stdin, no key line", () => {
    const lines = studioDevHumanLines({ ...base, keys: false, opened: { opened: true }, project: { name: "scratch", source: "fallback", entries: [] }, runnable: new Set() } as never);
    expect(lines).toEqual([
      "Studio is open at http://127.0.0.1:4191  (opened in your browser)",
      "Project scratch · no agents yet · Studio shows what to add (an omega.studio.json listing your agents)",
      "Models: gemini-3.5-flash (Vertex) · conversations are kept in .omega/studio/studio.sqlite on this machine",
      `Guide: ${STUDIO_GUIDE_URL} (press ? inside Studio for shortcuts and help)`
    ]);
  });
});

describe("opening the browser", () => {
  it("uses BROWSER when set (none opens nothing), else the platform's opener", () => {
    expect(openCommand("file:///p/x.html", { BROWSER: "none" })).toEqual({ none: "BROWSER is set to none" });
    expect(openCommand("file:///p/x.html", { BROWSER: "/usr/bin/firefox" })).toEqual({ command: "/usr/bin/firefox", args: ["file:///p/x.html"] });
    // macOS: the default web browser by bundle id (so an editor that opens .html files never gets it), else plain open.
    expect(openCommand("file:///p/x.html", {}, "darwin", () => "com.apple.Safari")).toEqual({ command: "open", args: ["-b", "com.apple.Safari", "file:///p/x.html"] });
    expect(openCommand("file:///p/x.html", {}, "darwin", () => undefined)).toEqual({ command: "open", args: ["file:///p/x.html"] });
    expect(httpHandler(JSON.stringify({ LSHandlers: [{ LSHandlerContentType: "public.html", LSHandlerRoleAll: "com.microsoft.vscode" },
      { LSHandlerURLScheme: "http", LSHandlerRoleAll: "org.mozilla.firefox" }] }))).toBe("org.mozilla.firefox");
    expect([httpHandler("{}"), httpHandler("not json"), httpHandler(JSON.stringify({ LSHandlers: [{ LSHandlerURLScheme: "http", LSHandlerRoleAll: "a b; rm" }] }))])
      .toEqual([undefined, undefined, undefined]);
    expect(openCommand("file:///p/x.html", {}, "linux")).toEqual({ command: "xdg-open", args: ["file:///p/x.html"] });
    expect(openCommand("file:///p/x.html", {}, "win32")).toEqual({
      command: "C:\\Windows\\System32\\rundll32.exe",
      args: ["url.dll,FileProtocolHandler", "file:///p/x.html"]
    });
    expect(openCommand("https://auth.example.test/?a=1&b=2%22%26calc", { SystemRoot: "D:\\Win" }, "win32")).toEqual({
      command: "D:\\Win\\System32\\rundll32.exe",
      args: ["url.dll,FileProtocolHandler", "https://auth.example.test/?a=1&b=2%22%26calc"]
    });
  });

  it("hands the opener a 0600 page that forwards to the link, so the key is never on a command line; removed on close", async () => {
    const root = await temp("open");
    const record = path.join(root, "opened.txt");
    const opener = path.join(root, "opener.sh");
    writeFileSync(opener, `#!/bin/sh\nprintf '%s' "$1" > ${JSON.stringify(record)}\n`, { mode: 0o755 });
    const link = "http://127.0.0.1:4191/#t=" + mintStudioKey();
    const studio = studioOpener(root, link, { BROWSER: opener });
    expect(await studio.open()).toEqual({ opened: true });
    const page = path.join(root, STUDIO_OPEN_FILE);
    const argument = readFileSync(record, "utf8");
    expect(argument).toBe(`file://${page}`);
    expect(argument).not.toContain("#t=");
    expect(lstatSync(page).mode & 0o777).toBe(0o600);
    expect(readFileSync(page, "utf8")).toBe(forwardingPage(link));
    expect(forwardingPage('http://x/#t=a"<b>&')).toContain('content="0;url=http://x/#t=a&quot;&lt;b&gt;&amp;"');
    expect(await studioOpener(root, link, { BROWSER: path.join(root, "missing") }).open()).toMatchObject({ opened: false });
    studio.close();
    expect(existsSync(page)).toBe(false);
  });

  it("removes the page when the process exits before omega dev reached close (a signal while the browser was starting)", async () => {
    const root = await temp("open-exit");
    const exit = new EventEmitter();
    const link = "http://127.0.0.1:4191/#t=" + mintStudioKey();
    const studio = studioOpener(root, link, { BROWSER: "true" }, exit);
    const page = path.join(root, STUDIO_OPEN_FILE);
    expect(exit.listenerCount("exit")).toBe(0);
    expect(await studio.open()).toEqual({ opened: true });
    expect([existsSync(page), exit.listenerCount("exit")]).toEqual([true, 1]);
    exit.emit("exit");
    expect(existsSync(page)).toBe(false);
    // A normal close removes the page and its exit listener.
    const again = studioOpener(root, link, { BROWSER: "true" }, exit);
    await again.open();
    again.close();
    expect([existsSync(page), exit.listenerCount("exit")]).toEqual([false, 0]);
  });

  it("closing the terminal (SIGHUP) stops omega dev like q and SIGTERM do: the forwarding page is removed and the server closes", async () => {
    const root = await temp("hangup");
    writeFileSync(path.join(root, "workflow.mjs"), "export const workflow = { id: 'k', name: 'K', nodes: [{ id: 'input', kind: 'input' }], edges: [] };\n");
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [{ id: "k", kind: "workflow", module: "./workflow.mjs", export: "workflow" }] }));
    const record = path.join(root, "opened.txt");
    const opener = path.join(root, "opener.sh");
    writeFileSync(opener, `#!/bin/sh\nprintf '%s' "$1" > ${JSON.stringify(record)}\n`, { mode: 0o755 });
    expect(STOP_SIGNALS).toEqual(["SIGINT", "SIGTERM", "SIGHUP"]);
    const before = process.listenerCount("SIGHUP");
    const browser = process.env.BROWSER;
    process.env.BROWSER = opener;
    try {
      const args = parseStudioDevArgs(["--project", root, "--port", "0"], root);
      const handle = await startStudioDev(args);
      handles.push(handle);
      expect(process.listenerCount("SIGHUP")).toBe(before + 1);
      const lines: string[] = [];
      const terminal = runStudioDevInTerminal(handle, args, (line) => lines.push(line));
      const page = path.join(root, STUDIO_OPEN_FILE);
      await expect.poll(() => existsSync(record), { timeout: 10_000 }).toBe(true);
      expect(existsSync(page)).toBe(true);
      process.emit("SIGHUP");
      await terminal;
      expect(existsSync(page)).toBe(false);
      expect(process.listenerCount("SIGHUP")).toBe(before);
      await expect(fetch(`${handle.server.url}/studio/v1/info`)).rejects.toThrow();
      expect(lines[0]).toContain("opened in your browser");
    } finally {
      if (browser === undefined) delete process.env.BROWSER; else process.env.BROWSER = browser;
    }
  }, 60_000);

  it("o opens again; q, Ctrl+C and Ctrl+D stop; any other key does nothing", () => {
    expect(["o", "O", "q", "Q", "\u0003", "\u0004", "x", "\r"].map(keyAction)).toEqual(["open", "open", "stop", "stop", "stop", "stop", undefined, undefined]);
  });
});
