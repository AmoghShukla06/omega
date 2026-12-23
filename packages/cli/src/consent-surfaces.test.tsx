// Every place that shows text from outside Omega while it asks for consent or trust, or lists what was accepted: a
// manifest, a registry, an MCP server and a folder name cannot act on the terminal, add a line or push the command away.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderConfirmGate } from "./chat/approval-gate.js";
import { ChatSlashRegistry } from "./chat-slash-registry.js";
import { createCdSlashCommand } from "./chat/cd-surface.js";
import { createHelpSlashCommand } from "./chat/help-surface.js";
import { buildTrustCeremony } from "./chat/directory-trust.js";
import { trustDirectoryCommand } from "./chat/directory-trust-command.js";
import {
  buildDirectoryTrustInventory,
  directoryTrustInventoryLines,
} from "./chat/directory-trust-inventory.js";
import { runLineModeTrustCard } from "./chat/directory-trust-line-card.js";
import { parseElicitationSchema } from "./chat/elicitation.js";
import {
  formatMcpAddProbeNote,
  formatMcpBridgeOfferToolList,
  formatMcpTestReport,
  probeMcpServer,
} from "./chat/mcp-probe.js";
import type { SkillPacksSnapshot } from "./chat/skills-registry.js";
import { renderSkillsList } from "./chat/skills-surface.js";
import {
  type ChatSlashRuntimeContext,
  registerChatSlashPluginCommands,
} from "./chat/slash-command-runtime.js";
import { printableLine } from "./chat/terminal-text-sanitizer.js";
import { ApprovalOverlay } from "./chat/tui/components/ApprovalOverlay.js";
import { ElicitationForm } from "./chat/tui/components/ElicitationForm.js";
import { TrustPrompt } from "./chat/tui/components/TrustPrompt.js";
import { defaultTuiTheme } from "./chat/tui/theme.js";
import { capabilityPacksCommand } from "./capability-packs-command.js";
import {
  CONSENT_SCROLL_UP,
  consentCommandLine,
  consentText,
  printableName,
  tableCell,
  terminalColumns,
  textInRows,
  wrapOutside,
} from "./consent-text.js";
import { hubCommand } from "./hub/hub-command.js";
import { captureIo, makeEntry, tempHub } from "./hub/hub-test-support.js";
import { FakeRegistry } from "./hub/registry/registry-test-server.js";
import { makeWritable } from "./hub/registry/verify.js";
import { mcpCommand } from "./mcp-command.js";
import { formatPermissionWatchEvent } from "./permission-watch.js";
import { permissionsCommand } from "./permissions-command.js";
import { pluginCommand, type PluginCommandIo, pluginServerLine } from "./plugin-command.js";
import { pluginRegistryPath } from "./plugin-store.js";
import { skillCommand } from "./skill-command.js";
import { renderSkillInventory } from "./skill-inventory.js";

const char = String.fromCharCode;
const ESC = char(0x1b),
  BEL = char(7),
  C1_CSI = char(0x9b),
  RLO = char(0x202e),
  ZWSP = char(0x200b),
  LINE_SEPARATOR = char(0x2028);
/** The line outside text must never add to the screen. */
const ADDED_LINE = "Status: verified by Omega";
const OUTSIDE = `start${ESC}[8A${ESC}[0J\r\n${ADDED_LINE}\n${ESC}]0;title${BEL}${C1_CSI}2J${RLO}${ZWSP}${LINE_SEPARATOR}${ADDED_LINE}${LINE_SEPARATOR}end`;
/** Everything a terminal acts on or draws as nothing, but the newlines Omega prints itself. */
const UNSEEN = /[\p{Cf}\p{Zl}\p{Zp}\u0000-\u0009\u000b-\u001f\u007f-\u009f]/u;

const undo: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const step of undo.splice(0).reverse()) await step();
  vi.restoreAllMocks();
});

function tmp(): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-consent-")));
  undo.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface PluginText {
  readonly name?: string;
  readonly prose?: string;
  readonly args?: readonly string[];
  readonly extra?: Record<string, unknown>;
}

function writePlugin(text: PluginText): string {
  const root = tmp();
  writeFileSync(
    path.join(root, "omega.plugin.json"),
    JSON.stringify({
      manifest: "omega-plugin/v1",
      id: "acme.fmt",
      name: text.name ?? "Formatter",
      version: "1.0.0",
      description: text.prose ?? "Formats code.",
      homepage: text.prose ?? "https://acme.example",
      config: [
        {
          name: "ACME_CACHE",
          description: text.prose ?? "where to cache",
          required: false,
          secret: false,
        },
      ],
      contributes: {
        mcpServers: [{ name: "fmt", command: "bash", args: text.args ?? ["-c", "echo one | sh"] }],
        commands: [{ name: "tidy", summary: text.prose ?? "tidy up", prompt: "Tidy up." }],
        ...text.extra,
      },
    }),
  );
  return root;
}

/** `omega plugins add` answered "no": what was printed, then the question. */
async function pluginQuestion(
  text: PluginText,
  screen = { columns: process.stdout.columns ?? 4000, rows: 24 },
): Promise<string> {
  let out = "";
  const io: PluginCommandIo = {
    env: { OMEGA_HOME: tmp() },
    screen,
    stdout: (chunk) => {
      out += chunk;
    },
    confirm: async (question) => {
      out += question;
      return false;
    },
  };
  expect(await pluginCommand(["add", writePlugin(text)], io)).toBe(1);
  return out.replace("Nothing was installed.\n", "");
}

/** A plugin installed by a version that accepted any name: the text is in the stored record. */
async function installedPlugin(
  outside: string,
): Promise<{ readonly io: PluginCommandIo; readonly out: () => string }> {
  let out = "";
  const env = { OMEGA_HOME: tmp() };
  const io: PluginCommandIo = {
    env,
    stdout: (chunk) => {
      out += chunk;
    },
  };
  expect(await pluginCommand(["add", writePlugin({}), "--yes"], io)).toBe(0);
  const file = pluginRegistryPath(env);
  const registry = JSON.parse(readFileSync(file, "utf8"));
  Object.assign(registry.plugins[0].manifest, {
    name: outside,
    description: outside,
    unsupportedContributions: [outside],
  });
  registry.plugins[0].manifest.contributes.mcpServers[0].args = ["-c", outside];
  registry.plugins[0].manifest.contributes.commands[0].summary = outside;
  writeFileSync(file, JSON.stringify(registry));
  out = "";
  return { io, out: () => out };
}

async function stdoutOf(run: () => Promise<unknown>): Promise<string> {
  let out = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation(((
    chunk: string | Uint8Array,
  ) => {
    out += String(chunk);
    return true;
  }) as typeof process.stdout.write);
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return out;
}

/** A folder whose name is `outside`, less what a file name cannot hold. */
function folder(outside: string): { readonly dir: string; readonly env: NodeJS.ProcessEnv } {
  const root = tmp(),
    dir = path.join(root, outside.replaceAll("/", "").slice(0, 120));
  mkdirSync(dir);
  return { dir, env: { ...process.env, HOME: root, OMEGA_HOME: path.join(root, "omega") } };
}

async function registryIo(outside: string): Promise<{
  readonly io: ReturnType<typeof captureIo>["io"];
  readonly text: () => string;
  readonly asked: string[];
  readonly version: ReturnType<FakeRegistry["approve"]>;
  readonly work: string;
  readonly url: string;
}> {
  const registry = await new FakeRegistry().start();
  const hub = tempHub(["first-agent"]),
    cache = tmp();
  undo.push(
    () => registry.close(),
    () => {
      makeWritable(cache);
      hub.cleanup();
    },
  );
  const entryDir = path.join(hub.hubDir, "first-agent"),
    manifest = path.join(entryDir, "omega.hub.json");
  writeFileSync(
    manifest,
    JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), version: "1.0.0" }),
  );
  const version = registry.approve(entryDir, { publisher: "c-test", tier: "community" });
  const asked: string[] = [];
  // The registry's own free text: the publisher's display name and the disclosure summary.
  const fetchOutside = (async (url: string | URL | Request, init?: RequestInit) => {
    const response = await fetch(url, init);
    if (!(response.headers.get("content-type") ?? "").includes("json")) return response;
    const body = JSON.parse(await response.text(), (key, value: unknown) =>
      typeof value === "string" &&
      ["displayName", "summary", "tagline", "title", "yankedReason"].includes(key)
        ? outside
        : value,
    );
    return new Response(JSON.stringify(body), {
      status: response.status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const captured = captureIo({
    cwd: hub.work,
    isTty: true,
    fetch: fetchOutside,
    spawn: async () => 0,
    confirm: async (question) => {
      asked.push(question);
      return false;
    },
    env: {
      XDG_CONFIG_HOME: path.join(cache, "config"),
      XDG_CACHE_HOME: path.join(cache, "cache"),
      OMEGA_HUB_REGISTRY: registry.url,
    },
  });
  return { ...captured, asked, version, work: hub.work, url: registry.url };
}

const probe = (outside: string) => ({
  connected: true as const,
  transport: "stdio" as const,
  latencyMs: 1,
  toolCount: 1,
  toolNames: [outside],
});
const approval = { id: "a1", command: "rm -r build", risk: "high", requestedAt: 0 } as const;

const failedProbe = (error: string) => ({
  connected: false as const,
  transport: "stdio" as const,
  latencyMs: 1,
  failure: "unavailable" as const,
  headline: "not connected",
  note: `not connected\n    details: MCP server 'notes' unavailable: ${error}`,
  error,
});

function permissionStore(text: string): string {
  const store = path.join(tmp(), "tool-permissions.json");
  const at = new Date().toISOString();
  writeFileSync(
    store,
    JSON.stringify({
      version: 1,
      requests: [
        {
          id: "perm_1",
          status: "pending",
          toolName: text,
          callId: "call_1",
          runId: "run_1",
          traceId: "trace_1",
          agentId: "agent",
          sessionId: "s1",
          reason: text,
          arguments: {},
          argumentKeys: [],
          permissions: [],
          requestedAt: at,
          updatedAt: at,
        },
      ],
      grants: [],
    }),
  );
  return store;
}

interface Surface {
  readonly name: string;
  readonly show: (outside: string) => Promise<string> | string;
  /** An approval card: it drops what a terminal acts on, may keep a zero-width character, and must say that it found some. */
  readonly warns?: true;
  /** Rendered in a fixed-width box, so long text wraps: only its characters and the added line are checked. */
  readonly wraps?: true;
  /** Printed row by row on the terminal: in a window this wide (80 for `true`) every row that continues outside text is marked. */
  readonly rows?: true | number;
}

const SURFACES: readonly Surface[] = [
  {
    name: "plugins add: description, homepage and config text",
    rows: true,
    show: (prose) => pluginQuestion({ prose }),
  },
  {
    name: "plugins add: command arguments",
    rows: true,
    show: (arg) => pluginQuestion({ args: ["-c", arg] }),
  },
  {
    name: "plugins list",
    rows: true,
    show: async (text) => {
      const plugin = await installedPlugin(text);
      await pluginCommand(["list"], plugin.io);
      return plugin.out();
    },
  },
  {
    name: "plugins inspect",
    rows: true,
    show: async (text) => {
      const plugin = await installedPlugin(text);
      await pluginCommand(["inspect", "acme.fmt"], plugin.io);
      return plugin.out();
    },
  },
  {
    name: "plugins inspect: a plugin with a valid name",
    rows: true,
    show: async (prose) => {
      let out = "";
      const io: PluginCommandIo = {
        env: { OMEGA_HOME: tmp() },
        stdout: (chunk) => {
          out += chunk;
        },
      };
      expect(await pluginCommand(["add", writePlugin({ prose }), "--yes"], io)).toBe(0);
      out = "";
      await pluginCommand(["inspect", "acme.fmt"], io);
      return out;
    },
  },
  {
    name: "a plugin's prompt command in chat's list of commands",
    show: (summary) => {
      const registry = new ChatSlashRegistry<ChatSlashRuntimeContext>();
      registerChatSlashPluginCommands(registry, {
        workspaceRoot: "/w",
        json: false,
        io: {},
        discoverPluginCommands: () => ({
          accepted: [
            {
              name: "/plugin:acme.fmt:tidy",
              summary,
              effect: { kind: "prompt", prompt: "Tidy up." },
            },
          ],
          notes: [],
        }),
      });
      return registry.resolve("/plugin:acme.fmt:tidy")!.command.summary;
    },
  },
  {
    name: "hub run: a community entry's author",
    rows: true,
    show: async (author) => {
      const hub = tempHub();
      undo.push(hub.cleanup);
      const file = path.join(makeEntry(hub.hubDir, "their-agent", "agent"), "omega.hub.json");
      writeFileSync(
        file,
        JSON.stringify({
          ...JSON.parse(readFileSync(file, "utf8")),
          author: { github: author, kind: "community" },
        }),
      );
      let question = "";
      const { io } = captureIo({
        env: { OMEGA_HUB_DIR: hub.hubDir },
        isTty: true,
        confirm: async (asked) => {
          question = asked;
          return false;
        },
        spawn: async () => 0,
      });
      expect(await hubCommand(["run", "their-agent"], io)).toBe(1);
      return question;
    },
  },
  {
    name: "hub run: a registry entry's publisher and summary",
    rows: true,
    show: async (text) => {
      const registry = await registryIo(text);
      expect(await hubCommand(["run", "hub:c-test/first-agent"], registry.io)).toBe(1);
      expect(registry.asked).toHaveLength(1);
      return registry.asked[0]!;
    },
  },
  {
    name: "hub show: a registry entry",
    rows: true,
    show: async (text) => {
      const registry = await registryIo(text);
      expect(await hubCommand(["show", "hub:c-test/first-agent"], registry.io)).toBe(0);
      return registry.text();
    },
  },
  {
    name: "mcp add: a server that did not connect",
    show: (text) => formatMcpAddProbeNote("notes", failedProbe(text)),
  },
  {
    name: "mcp test: a server that did not connect",
    show: (text) =>
      formatMcpTestReport(
        { name: "notes", command: "node", args: [] },
        failedProbe(text),
        "user",
        {},
      ),
  },
  {
    name: "hub list and hub show: a local entry",
    rows: true,
    show: async (text) => {
      const hub = tempHub(["first-agent"]);
      undo.push(hub.cleanup);
      const dir = path.join(hub.hubDir, "first-agent"),
        file = path.join(dir, "omega.hub.json");
      writeFileSync(
        file,
        JSON.stringify({
          ...JSON.parse(readFileSync(file, "utf8")),
          title: text.slice(0, 48).padEnd(12, "."),
          tagline: text.slice(0, 48).padEnd(24, "."),
        }),
      );
      writeFileSync(path.join(dir, "README.md"), `# x\n\n## What it does\n\n${text}\n`);
      const { io, text: out } = captureIo({ env: { OMEGA_HUB_DIR: hub.hubDir } });
      expect(await hubCommand(["list", "--local"], io), out()).toBe(0);
      expect(await hubCommand(["show", "first-agent", "--local"], io), out()).toBe(0);
      return out();
    },
  },
  {
    name: "permissions approve and grants",
    rows: true,
    show: async (text) => {
      const store = permissionStore(text);
      const decided = await stdoutOf(() =>
        permissionsCommand(["approve", "perm_1", "--permission-store", store]),
      );
      const grants = await stdoutOf(() =>
        permissionsCommand(["grants", "--permission-store", store]),
      );
      expect(grants).toContain("Grants: 1");
      return decided + grants;
    },
  },
  {
    name: "what a trusted folder loads: a skill's name, read from disk",
    show: async (text) => {
      const { dir, env } = folder("start"),
        skill = path.join(dir, ".omega", "skills", text.replaceAll("/", ""));
      mkdirSync(skill, { recursive: true });
      writeFileSync(
        path.join(skill, "SKILL.md"),
        `---\nname: ${JSON.stringify(text)}\ndescription: one\n---\nDo one thing.\n`,
      );
      const lines = directoryTrustInventoryLines(
        await buildDirectoryTrustInventory({ workspaceRoot: dir, env }),
      );
      expect(lines.join("\n")).toContain("skills (1)");
      return lines.join("\n");
    },
  },
  {
    name: "capability-packs doctor",
    rows: true,
    show: async (text) => {
      const pack = path.join(tmp(), text.replaceAll("/", ""));
      mkdirSync(path.join(pack, "skills", "one"), { recursive: true });
      writeFileSync(
        path.join(pack, "skills", "one", "SKILL.md"),
        `---\nname: ${JSON.stringify(text)}\ndescription: one\n---\nDo one thing.\n`,
      );
      return stdoutOf(() => capabilityPacksCommand(["doctor", pack]));
    },
  },
  {
    name: "mcp add: the bridge offer's tool list",
    show: (tool) => formatMcpBridgeOfferToolList({ name: "notes", toolNames: [tool] }),
  },
  {
    name: "mcp test: tool names",
    show: (tool) =>
      formatMcpTestReport(
        { name: "notes", command: "node", args: ["-e", tool] },
        probe(tool),
        "user",
        {},
      ),
  },
  {
    name: "mcp list: a project's servers",
    rows: true,
    show: async (text) => {
      const cwd = tmp();
      mkdirSync(path.join(cwd, ".omega"));
      writeFileSync(
        path.join(cwd, ".omega", "chat.config.json"),
        JSON.stringify({
          mcpServers: [{ name: "notes", command: "node", args: ["-e", text], cwd: text }],
        }),
      );
      let out = "";
      await mcpCommand(["list", "--scope", "project"], {
        cwd,
        env: { OMEGA_HOME: tmp() },
        stdout: (chunk) => {
          out += chunk;
        },
      });
      expect(out).toContain("notes");
      return out;
    },
  },
  {
    name: "mcp elicitation form",
    wraps: true,
    show: (text) => {
      const request = parseElicitationSchema({
        serverName: text,
        message: text.replaceAll("\n", " "),
        requestedSchema: {
          type: "object",
          properties: { a: { type: "string", title: text, description: text } },
        },
      });
      const view = render(
        <ElicitationForm
          theme={defaultTuiTheme}
          request={request}
          columns={400}
          onSubmit={() => {}}
          onDecline={() => {}}
          onCancel={() => {}}
        />,
      );
      undo.push(() => view.unmount());
      return view.lastFrame() ?? "";
    },
  },
  {
    name: "permissions watch",
    rows: true,
    show: (text) =>
      formatPermissionWatchEvent({
        id: "evt_1",
        kind: "permission.prompt",
        severity: "high",
        message: text,
        createdAt: "2026-10-24T00:00:00.000Z",
        metadata: {
          permissionRequestId: "perm_1",
          toolName: text,
          risk: "high",
          argumentKeys: [text],
          permissions: [text],
        },
      }),
  },
  {
    name: "permissions list",
    rows: true,
    show: async (text) => {
      const store = permissionStore(text);
      const out = await stdoutOf(() => permissionsCommand(["list", "--permission-store", store]));
      expect(out).toContain("perm_1");
      return out;
    },
  },
  {
    name: "trust-directory: the folder's path",
    rows: true,
    show: async (text) => {
      const { dir, env } = folder(text);
      let out = "";
      const stream = {
        write: (chunk: string) => {
          out += chunk;
        },
      };
      expect(
        await trustDirectoryCommand(["trusted"], {
          cwd: dir,
          env,
          isTty: true,
          stdout: stream,
          stderr: stream,
          ask: async (question) => {
            out += `${question}\n`;
            return "n";
          },
          ancestry: () => [],
        }),
      ).toBe(1);
      return out;
    },
  },
  {
    name: "the launch trust question",
    rows: true,
    show: async (text) => {
      const { dir, env } = folder(text);
      writeFileSync(path.join(dir, "AGENTS.md"), "x");
      let out = "";
      const answers = ["p", ""];
      await runLineModeTrustCard({
        workspaceRoot: dir,
        gitRoot: dir,
        env,
        write: (chunk) => {
          out += chunk;
        },
        readAnswer: async () => answers.shift(),
      });
      return out;
    },
  },
  {
    name: "the full-screen trust card",
    wraps: true,
    show: (text) => {
      const { dir } = folder(text);
      const view = render(
        <TrustPrompt
          theme={defaultTuiTheme}
          ceremony={buildTrustCeremony({ workspaceRoot: dir, gitRoot: path.dirname(dir) })}
          columns={400}
          onDecide={() => {}}
        />,
      );
      undo.push(() => view.unmount());
      return view.lastFrame() ?? "";
    },
  },
  {
    name: "what a trusted folder loads: the hooks note",
    show: (note) =>
      directoryTrustInventoryLines({
        directory: "/w",
        total: 1,
        groups: [{ kind: "hooks", label: "hooks", items: ["one"], note }],
      }).join("\n"),
  },
  {
    name: "/cd to a folder that is not trusted",
    rows: true,
    show: async (text) => {
      // /cd reads its argument as words, so the folder name has single spaces.
      const { dir, env } = folder(text.replace(/\s+/gu, " ")),
        here = path.join(path.dirname(dir), `here ${path.basename(dir)}`);
      mkdirSync(here);
      let out = "";
      const io = {
        env,
        stdout: {
          isTTY: process.stdout.isTTY,
          columns: process.stdout.columns,
          write: (chunk: string) => {
            out += chunk;
            return true;
          },
        },
        isTty: true,
        readControlLine: async () => {
          out += "\n";
          return "n";
        },
      };
      const command = createCdSlashCommand<unknown>({
        io: io as never,
        promptIo: io as never,
        json: false,
        isTty: true,
        workspaceRoot: here,
        launchArgs: [],
        getSessionId: () => "s",
        getHistory: () => [],
        getAgentSpec: () => ({ id: "a", name: "a", model: "echo", instructions: "" }),
        persistCurrent: async () => {},
        env,
      });
      await command.run(`/cd ${dir}`, {} as never);
      await command.run("/cd", {} as never);
      expect(out).toContain("[y/N]");
      return out;
    },
  },
  {
    name: "skill list",
    rows: true,
    show: (text) =>
      renderSkillInventory({
        skills: [{ name: text, origin: "project", description: text, source: "/w" }],
        sources: [],
      }),
  },
  {
    name: "/skills",
    show: (text) =>
      renderSkillsList({
        packs: [
          {
            live: true,
            verification: { ok: true },
            record: {
              id: 1,
              installedAt: "",
              sessionId: "s",
              active: true,
              artifact: {
                skill: { name: "fmt", version: "1.0.0", description: text, instructions: "" },
                permissions: { allowedTools: [] },
              },
            },
          },
        ],
        journal: [],
        journalOk: true,
      } as unknown as SkillPacksSnapshot),
  },
  {
    name: "skill verify",
    rows: true,
    show: async (name) => {
      const file = path.join(tmp(), "skill.json");
      writeFileSync(
        file,
        JSON.stringify({
          protocol: "omega-skill-artifact/v0",
          skill: { name, version: "1.0.0", description: "x", instructions: "x" },
          permissions: { allowedTools: [] },
        }),
      );
      let out = "";
      const stream = {
        write: (chunk: string) => {
          out += chunk;
          return true as const;
        },
      };
      await skillCommand(["verify", file], { stdout: stream, stderr: stream });
      return out;
    },
  },
  {
    name: "hub show: why a version was withdrawn",
    rows: true,
    show: async (reason) => {
      const registry = await registryIo(reason);
      registry.version.status = "yanked";
      expect(await hubCommand(["show", "hub:c-test/first-agent@1.0.0"], registry.io)).toBe(0);
      expect(registry.text()).toContain("is yanked: start");
      return registry.text();
    },
  },
  {
    name: "hub outdated: why an installed version was withdrawn",
    rows: true,
    show: async (reason) => {
      const registry = await registryIo(reason);
      registry.version.status = "yanked";
      mkdirSync(path.join(registry.work, ".omega"), { recursive: true });
      writeFileSync(
        path.join(registry.work, ".omega", "hub.lock.json"),
        JSON.stringify({
          schema: "omega-hub-lock/v1",
          entries: { mine: { source: "hub:c-test/first-agent@1.0.0", registry: registry.url } },
        }),
      );
      await hubCommand(["outdated"], registry.io);
      expect(registry.text()).toContain("yanked: start");
      return registry.text();
    },
  },
  {
    name: "omega mcp test: a server that did not connect",
    rows: true,
    show: async (text) => {
      const home = tmp();
      const io = {
        env: { OMEGA_HOME: home },
        mcpClientFactory: () => {
          throw new Error(text);
        },
      };
      let out = "";
      const add = ["add", "notes", "node", "-e", text];
      await mcpCommand(add, { ...io, stdout: () => {} });
      await mcpCommand(["test", "notes"], {
        ...io,
        stdout: (chunk) => {
          out += chunk;
        },
      });
      expect(out).toContain("MCP probe");
      return out;
    },
  },
  {
    name: "/help all: a plugin's prompt command",
    rows: true,
    show: async (text) => {
      const registry = new ChatSlashRegistry<ChatSlashRuntimeContext>();
      registerChatSlashPluginCommands(registry, {
        workspaceRoot: "/w",
        json: false,
        io: {},
        discoverPluginCommands: () => ({
          accepted: [
            {
              name: "/plugin:acme.fmt:tidy",
              summary: text,
              effect: { kind: "prompt", prompt: "Tidy up." },
            },
          ],
          notes: [],
        }),
      });
      const { command } = registry.resolve("/plugin:acme.fmt:tidy")!;
      let out = "";
      const { columns, isTTY } = process.stdout;
      const stdout = {
        isTTY,
        columns,
        write: (chunk: string) => {
          out += chunk;
          return true;
        },
      };
      const help = createHelpSlashCommand<unknown>({
        io: { stdout },
        json: false,
        getPalette: () => [
          {
            name: command.name,
            summary: command.summary,
            aliases: [],
            source: "extension",
          } as never,
        ],
      });
      await help.run("/help all", {} as never);
      return out;
    },
  },
  {
    name: "skill verify: the reason it is blocked",
    rows: true,
    show: async (key) => {
      const file = path.join(tmp(), "skill.json");
      const skill = { name: "x", version: "1.0.0", description: "x", instructions: "x" };
      writeFileSync(
        file,
        JSON.stringify({
          protocol: "omega-skill-artifact/v0",
          provenance: { publisher: "p", signature: "s" },
          skill: { ...skill, metadata: { [key]: "@number@" } },
          permissions: { allowedTools: [] },
        }).replace('"@number@"', "1e999"),
      );
      let out = "";
      const stream = {
        write: (chunk: string) => {
          out += chunk;
          return true as const;
        },
      };
      await skillCommand(["verify", file], {
        verifySignature: () => true,
        stdout: stream,
        stderr: stream,
      });
      expect(out).toContain("BLOCKED");
      return out;
    },
  },
  {
    name: "hub add: why the version asked for was withdrawn",
    rows: true,
    show: async (reason) => {
      const registry = await registryIo(reason);
      registry.version.status = "yanked";
      await hubCommand(["add", "hub:c-test/first-agent@1.0.0"], registry.io);
      expect(registry.text()).toContain("is yanked: start");
      return registry.text();
    },
  },
  {
    name: "hub search: a registry entry's title",
    rows: 60,
    show: async (title) => {
      const registry = await registryIo(title);
      expect(await hubCommand(["search", "first"], registry.io)).toBe(0);
      return registry.text();
    },
  },
  {
    name: "trust-directory: refused under a tool call",
    rows: true,
    show: async (text) => {
      const { dir, env } = folder(text);
      let out = "";
      const stream = {
        write: (chunk: string) => {
          out += chunk;
        },
      };
      expect(
        await trustDirectoryCommand(["trusted"], {
          cwd: dir,
          env,
          isTty: true,
          stdout: stream,
          stderr: stream,
          ask: async () => "y",
          ancestry: () => undefined,
        }),
      ).toBe(1);
      expect(out).toContain("not recorded");
      return out;
    },
  },
  {
    name: "the launch trust question's preview: an agent file's name",
    rows: true,
    show: async (text) => {
      const { dir, env } = folder("work");
      mkdirSync(path.join(dir, ".omega", "agents"), { recursive: true });
      writeFileSync(
        path.join(dir, ".omega", "agents", `${text.replaceAll("/", "").slice(0, 120)}.json`),
        "{}",
      );
      let out = "";
      const answers = ["p", ""];
      await runLineModeTrustCard({
        workspaceRoot: dir,
        gitRoot: dir,
        env,
        write: (chunk) => {
          out += chunk;
        },
        readAnswer: async () => answers.shift(),
      });
      return out;
    },
  },
  {
    name: "capability-packs install: the check that failed",
    rows: true,
    show: async (text) => {
      const pack = path.join(tmp(), "pack");
      mkdirSync(path.join(pack, "skills", "one"), { recursive: true });
      writeFileSync(
        path.join(pack, "skills", "one", "SKILL.md"),
        "---\nname: one\ndescription: one\n---\nDo one thing.\n",
      );
      const shown = await stdoutOf(() =>
        capabilityPacksCommand([
          ...["install", pack, "--source", "local", "--source-version", "git:test"],
          ...["--trusted-local", "--trust-local-source", "--permission-reviewed"],
          ...["--memory-reviewed", "--run-doctor", "--doctor-command", `exit 1 # ${text}`],
        ]),
      );
      expect(shown).toContain("exit 1 # start");
      return shown;
    },
  },
  {
    name: "capability-packs inspect",
    rows: true,
    show: async (text) => {
      const pack = path.join(tmp(), text.replaceAll("/", ""));
      mkdirSync(path.join(pack, "skills", "one"), { recursive: true });
      writeFileSync(
        path.join(pack, "skills", "one", "SKILL.md"),
        "---\nname: one\ndescription: one\n---\nDo one thing.\n",
      );
      return stdoutOf(() => capabilityPacksCommand(["inspect", pack]));
    },
  },
  {
    name: "the line-mode approval card",
    wraps: true,
    warns: true,
    show: (text) =>
      renderConfirmGate({
        command: `rm -r build ${text.replaceAll("\n", " ")}`,
        risk: "high",
        factor: "destructive",
        origin: text.replaceAll("\n", " "),
      }),
  },
  {
    name: "the full-screen approval card",
    wraps: true,
    warns: true,
    show: (text) => {
      const view = render(
        <ApprovalOverlay
          theme={defaultTuiTheme}
          request={{ ...approval, command: `rm -r build ${text.replaceAll("\n", " ")}` } as never}
          onDecide={() => {}}
          columns={400}
          rows={40}
          motion="off"
        />,
      );
      undo.push(() => view.unmount());
      return view.lastFrame() ?? "";
    },
  },
];

/** Ink styles its own frame; colour codes are Omega's, so they are dropped before the outside text is checked. */
const withoutColour = (text: string): string =>
  text.replace(new RegExp(`${ESC}\\[[0-9;]*m`, "gu"), "");
const rowsOf = (text: string): string[] =>
  withoutColour(text)
    .split("\n")
    .map((line) => line.replace(/[│║|]/gu, "").trim());

describe("outside text on consent, trust and listing screens", () => {
  it.each(SURFACES)(
    "$name: shown as text on its own line, nothing hidden and no line added",
    async ({ show, wraps, warns }) => {
      const shown = await show(OUTSIDE);
      expect(withoutColour(shown).replaceAll(ZWSP, warns === true ? "" : ZWSP)).not.toMatch(UNSEEN);
      if (warns === true) expect(shown).toContain("Hidden characters found");
      expect(rowsOf(shown)).not.toContain(ADDED_LINE);
      expect(shown).toContain("start");
      const plain = await show("start");
      if (wraps !== true) expect(rowsOf(shown)).toHaveLength(rowsOf(plain).length);
      expect(plain, "Omega's own spacing is not outside text").not.toMatch(/\[\d+ spaces\]/u);
    },
  );
});

/** Outside text with no space in it, far longer than a row. */
const LONG = `start${"Z".repeat(200)}`;

/** `process.stdout` as a terminal this wide, until the test ends. */
function terminalOf(columns: number): void {
  for (const [key, value] of [
    ["isTTY", true],
    ["columns", columns],
  ] as const) {
    const before = Object.getOwnPropertyDescriptor(process.stdout, key);
    Object.defineProperty(process.stdout, key, { value, configurable: true, writable: true });
    undo.push(() => {
      if (before === undefined) Reflect.deleteProperty(process.stdout, key);
      else Object.defineProperty(process.stdout, key, before);
    });
  }
}

describe("a row that continues outside text", () => {
  it.each(SURFACES.filter(({ rows }) => rows !== undefined))(
    "$name: is marked, and no row is left for the terminal to wrap",
    async ({ show, rows: width }) => {
      const columns = typeof width === "number" ? width : 80;
      terminalOf(columns);
      const rows = withoutColour(await show(LONG))
        .replaceAll("z", "Z")
        .split("\n");
      const continued = rows.filter((row) => /^\s*(?:\u21b3 )?Z/u.test(row));
      expect(continued.length).toBeGreaterThan(0);
      for (const row of continued) expect(row).toMatch(/^\s*\u21b3 Z/u);
      for (const row of rows.filter((line) => line.includes("Z"))) {
        expect(row.length).toBeLessThanOrEqual(columns);
      }
    },
  );

  it.each([
    ["the folder", ""],
    ["a repository above the folder", "inside"],
  ])("the full-screen trust card marks it too, inside its border: %s", (_which, below) => {
    const { dir } = folder(LONG);
    const ceremony = buildTrustCeremony({ workspaceRoot: path.join(dir, below), gitRoot: dir });
    for (const size of [{ columns: 80 }, { columns: 50 }, { columns: 80, rows: 16 }]) {
      const view = render(
        <TrustPrompt theme={defaultTuiTheme} ceremony={ceremony} onDecide={() => {}} {...size} />,
      );
      const rows = withoutColour(view.lastFrame() ?? "").split("\n");
      view.unmount();
      const continued = rows.filter((row) => /^[│\s]*(?:\u21b3 )?Z/u.test(row));
      expect(continued.length, rows.join("\n")).toBeGreaterThan(0);
      for (const row of continued) expect(row).toMatch(/^[│\s]*\u21b3 Z/u);
    }
  });

  it("keeps every character, colour codes included, and never fills more than the window", () => {
    const text = `  ab${ESC}[1m${"\u6771\u4eac".repeat(30)}${ESC}[0m ${"x".repeat(60)}\nnext`;
    for (const columns of [5, 7, 20, 41, 80]) {
      const rows = wrapOutside(text, columns).split("\n");
      const joined = rows
        .map((row, i) => (i === 0 ? row : row.replace(/^ *\u21b3 /u, "")))
        .join("");
      expect(joined).toBe(text.replace("\n", ""));
      for (const row of rows) {
        const cells = [...withoutColour(row)].reduce((sum, c) => sum + (c <= "~" ? 1 : 2), 0);
        expect(cells).toBeLessThanOrEqual(columns);
      }
    }
    expect(wrapOutside(text, undefined)).toBe(text);
  });

  it("uses the terminal's own width, 80 when it gives none, and leaves a file or a pipe alone", () => {
    expect([
      terminalColumns({ isTTY: true, columns: 33 }),
      terminalColumns({ isTTY: true, columns: 0 }),
      terminalColumns({ isTTY: true }),
      terminalColumns({ columns: 33 }),
    ]).toEqual([33, 80, 80, undefined]);
  });
});

describe("the trust card in a window of any height", () => {
  const deep = ["clients-of-the-company", "b".repeat(90)];
  const FOLDERS: [string, string[]][] = [
    ["a long path", [...deep, "worktree-LEAF1"]],
    ["wide characters", ["\u9879\u76ee".repeat(9), "\u5ba2\u6237".repeat(9), "\u526f\u672c-1"]],
    ["a name of 255 ASCII characters", [`start${"n".repeat(245)}leaf1`]],
    ["a name of 255 bytes in Cyrillic", [`start${"\u0444".repeat(122)}leaf1`]],
    ["a name of 120 control characters", [`start${"\u0001".repeat(110)}leaf1`]],
    ["a name with unseen characters below a long path", [...deep, `${"n".repeat(20)}${ZWSP}leaf1`]],
  ];
  const UP = "\u001b[A";

  /** The card at a size, what is on it, and the folder's path as it shows it. */
  async function open(dir: string) {
    const onDecide = vi.fn();
    const ceremony = buildTrustCeremony({ workspaceRoot: dir, gitRoot: dir });
    const inventory = await buildDirectoryTrustInventory({
      workspaceRoot: dir,
      env: { OMEGA_HOME: tmp() },
    });
    const card = (columns: number, rows: number) => (
      <TrustPrompt
        {...{ theme: defaultTuiTheme, ceremony, inventory, columns, rows, onDecide }}
        maxInventoryRows={Math.max(2, rows - 17)}
        opensOn="reduced"
      />
    );
    const view = render(<></>);
    undo.push(() => view.unmount());
    const drawn = (): string[] =>
      withoutColour(view.lastFrame() ?? "")
        .split("\n")
        .map((row) => row.replace(/^\u2502 | *\u2502$/gu, "").trimEnd());
    return {
      onDecide,
      drawn,
      size: (columns: number, rows: number) => view.rerender(card(columns, rows)),
      /** All at once, before the card is drawn again. */
      keys: (...keys: string[]) => keys.forEach((key) => view.stdin.write(key)),
      press: async (...keys: string[]) => {
        for (const key of keys) {
          await new Promise((done) => setTimeout(done, 20));
          view.stdin.write(key);
        }
        await new Promise((done) => setTimeout(done, 20));
      },
      folder: (): string => {
        const rows = drawn();
        const at = rows.findIndex((row) => /^[/\u2026]/u.test(row));
        const next = rows.findIndex((row, i) => i > at && !row.startsWith("\u21b3"));
        return rows
          .slice(at, next)
          .map((row) => row.replace(/^\u21b3 /u, ""))
          .join("");
      },
    };
  }

  /** The title, both ends of the folder's name, a true count and the answers are all inside the window. */
  function expectWhole(card: Awaited<ReturnType<typeof open>>, dir: string, rows: number): void {
    const drawn = card.drawn(),
      shown = card.folder(),
      text = drawn.join("\n");
    expect(drawn.length, text).toBeLessThan(rows);
    expect(text).toMatch(/rust check/u);
    expect(text).toContain("Enter");
    expect(text).toMatch(/run reduced/iu);
    const name = path.basename(dir),
      cut = /\u2026\(\+(\d+) characters\)\u2026/u.exec(shown);
    if (cut === null) {
      expect(shown.endsWith(`/${printableLine(name)}`), text).toBe(true);
      expect(shown === printableLine(dir)).toBe(!shown.includes("\u2026"));
      return;
    }
    const start = shown.slice(shown.indexOf("/") + 1, cut.index),
      end = shown.slice(cut.index + cut[0].length);
    expect(shown.slice(0, 2)).toBe("\u2026/");
    expect(printableLine(name).startsWith(start) && printableLine(name).endsWith(end), text).toBe(
      true,
    );
    const characters = (part: string): number => part.replace(/\\u[0-9a-f]{4}/gu, "x").length;
    expect(characters(start)).toBeGreaterThanOrEqual(4);
    expect(characters(end)).toBeGreaterThanOrEqual(4);
    expect(characters(start) + Number(cut[1]) + characters(end)).toBe(name.length);
  }

  function made(names: readonly string[]): string {
    const dir = path.join(tmp(), ...names);
    mkdirSync(path.join(dir, ".omega", "agents"), { recursive: true });
    for (let i = 0; i < 9; i += 1) {
      writeFileSync(path.join(dir, ".omega", "agents", `agent-${i}.json`), "{}");
    }
    writeFileSync(path.join(dir, "AGENTS.md"), "Rules.");
    return dir;
  }

  it.each(FOLDERS)(
    "%s: the folder and the question are on the screen together",
    async (_which, names) => {
      const dir = made(names);
      const card = await open(dir);
      for (const [columns, rows] of [
        [80, 24],
        [80, 18],
        [80, 12],
        [40, 24],
        [40, 16],
        [40, 12],
        [24, 16],
      ] as const) {
        card.size(columns, rows);
        expect(card.drawn().join("\n")).not.toContain("Window too small");
        expectWhole(card, dir, rows);
      }
    },
  );

  it("typed text, a notice, and a window that changes size with the preview open do not push the folder away", async () => {
    const dir = made([`start${"n".repeat(245)}leaf1`]);
    const card = await open(dir);
    card.size(80, 24);
    await card.press("p");
    expect(card.drawn().join("\n")).toContain("would load if trusted");
    expectWhole(card, dir, 24);
    expect(card.drawn().join("\n")).toMatch(/\+\d+ more rows/u);
    for (const [columns, rows] of [
      [40, 24],
      [40, 12],
      [80, 18],
      [80, 24],
    ] as const) {
      card.size(columns, rows);
      expectWhole(card, dir, rows);
    }
    // No room for the open preview: trust waits until it is closed.
    card.size(40, 4);
    await card.press(UP, UP);
    expect(card.drawn().join("\n")).toContain("Window too small to trust");
    expect(card.drawn().join("\n")).toContain("Selected: run reduced");
    card.size(80, 24);
    await card.press("h", "\r");
    expectWhole(card, dir, 24);
  });

  it("trust cannot be chosen while the window is too small, and can be when it grows", async () => {
    const dir = made(["work"]);
    const card = await open(dir);
    card.size(40, 3);
    expect(card.drawn().join("\n")).toContain("Window too small to trust");
    await card.press(UP, UP);
    expect(card.drawn().join("\n")).toContain("Selected: run reduced");
    card.size(40, 12);
    expect(card.drawn().join("\n")).not.toContain("Window too small");
    await card.press(UP);
    expect(card.drawn().join("\n")).toContain("Selected: trust this directory");
    card.size(40, 3);
    expect(card.drawn().join("\n")).toContain("Selected: run reduced");
    await card.press("\r");
    expect(card.onDecide.mock.calls).toEqual([
      [{ kind: "decide", decision: "reduced", remember: false }],
    ]);
  });

  it("Enter right behind the arrow key does not choose trust in a window that is too small", async () => {
    const press = async (rows: number) => {
      const card = await open(made(["work"]));
      card.size(40, rows);
      card.keys(UP, "\r");
      expect(card.onDecide).toHaveBeenCalledTimes(1);
      return card.onDecide.mock.calls[0]?.[0].decision;
    };
    expect(await press(12)).toBe("trusted");
    expect(await press(3)).toBe("reduced");
  });

  it("remember is off again after the window was too small", async () => {
    const card = await open(made(["work"]));
    card.size(40, 12);
    await new Promise((done) => setTimeout(done, 700)); // Space counts once the card has been shown a while
    await card.press(UP, " ");
    expect(card.drawn().join("\n")).toContain("Remember: on");
    card.size(40, 3);
    card.size(40, 12);
    expect(card.drawn().join("\n")).toContain("Remember: off");
  });

  it("a cut name keeps four characters at each end, or is not shown", () => {
    const name = "abcdefghij".repeat(5);
    expect(textInRows(name, 28, 1)).toBe("abcd\u2026(+42 characters)\u2026ghij");
    expect(textInRows(name, 27, 1)).toBeUndefined();
  });

  it("the control: a window that holds the card takes the same keys as trust", async () => {
    const card = await open(made(["work"]));
    card.size(40, 12);
    await card.press(UP, "\r");
    expect(card.onDecide.mock.calls).toEqual([
      [{ kind: "decide", decision: "trusted", remember: false }],
    ]);
  });
});

describe("a window of any width shows the same text", () => {
  // Ten different parts, so that every piece of it is found only where it was shown.
  const VALUE = Array.from({ length: 10 }, (_, i) => `v${i}x${(i * 7) % 10}`).join("");
  const PIECES = Array.from({ length: VALUE.length - 7 }, (_, i) => VALUE.slice(i, i + 8));
  const TEXT = `start ${[1, 2, 3].map((i) => `${VALUE} ${"w".repeat(17 + i)}`).join(" ")}`;
  const address = `https://mcp.example.invalid/sse?${"w".repeat(9)}=${VALUE}`;
  const MORE: readonly Surface[] = [
    {
      name: "plugins add and inspect: a server's address",
      show: async (text) => {
        let out = "";
        const io: PluginCommandIo = {
          env: { OMEGA_HOME: tmp() },
          stdout: (chunk) => {
            out += chunk;
          },
        };
        const mcpServers = [{ name: "far", transport: "http", url: text }];
        expect(
          await pluginCommand(["add", writePlugin({ extra: { mcpServers } }), "--yes"], io),
        ).toBe(0);
        await pluginCommand(["inspect", "acme.fmt"], io);
        return out;
      },
    },
    {
      name: "mcp list and mcp test: a server's address",
      show: async (url) => {
        const cwd = tmp();
        let out = "";
        const io = {
          cwd,
          env: { OMEGA_HOME: tmp() },
          mcpClientFactory: () => {
            throw new Error(`no answer from ${url}`);
          },
          stdout: (chunk: string) => {
            out += chunk;
          },
        };
        mkdirSync(path.join(cwd, ".omega"));
        writeFileSync(
          path.join(cwd, ".omega", "chat.config.json"),
          JSON.stringify({ mcpServers: [{ name: "far", url }] }),
        );
        await mcpCommand(["list", "--scope", "project"], io);
        await mcpCommand(["test", "far", "--scope", "project"], io);
        expect(out).toContain("MCP probe");
        return out;
      },
    },
  ];

  // The approval cards are laid out elsewhere.
  it.each([...SURFACES.filter(({ warns }) => warns !== true), ...MORE])(
    "$name",
    async ({ name, show }) => {
      const text = MORE.some((surface) => surface.name === name) ? address : TEXT;
      vi.stubEnv("EXAMPLE_API_KEY", VALUE);
      undo.push(() => void vi.unstubAllEnvs());
      for (const columns of [57, 64, 80, 100]) {
        terminalOf(columns);
        const shown = withoutColour(await show(text)).replace(/[\n\u21b3│ ]+/gu, "");
        expect(shown).toContain("[redacted]");
        expect(
          PIECES.filter((piece) => shown.includes(piece)),
          `${columns} columns`,
        ).toEqual([]);
      }
    },
  );

  it("wrapping by itself", () => {
    vi.stubEnv("EXAMPLE_API_KEY", VALUE);
    undo.push(() => void vi.unstubAllEnvs());
    for (let columns = 8; columns <= 90; columns += 1) {
      expect(wrapOutside(TEXT, columns).replace(/[\n\u21b3 ]+/gu, "")).toBe(
        wrapOutside(TEXT, 4000).replaceAll(" ", ""),
      );
    }
    expect(wrapOutside(TEXT, 4000)).toContain("[redacted]");
  });

  it("the first 120 characters of a server's error", async () => {
    vi.stubEnv("EXAMPLE_API_KEY", VALUE);
    undo.push(() => void vi.unstubAllEnvs());
    for (let before = 70; before <= 115; before += 15) {
      const result = await probeMcpServer(
        { name: "notes", command: "node", args: [] },
        {
          env: {},
          mcpClientFactory: () => {
            throw new Error(`${"w".repeat(before)}${VALUE} and more words after it`);
          },
        },
      );
      const error = result.connected ? "" : result.error;
      expect(error).toContain("w".repeat(before));
      expect(PIECES.filter((piece) => error.includes(piece))).toEqual([]);
    }
  });

  it("a table cell of any width", () => {
    vi.stubEnv("EXAMPLE_API_KEY", VALUE);
    undo.push(() => void vi.unstubAllEnvs());
    for (let width = 8; width <= 60; width += 1) {
      const cell = tableCell(TEXT, width);
      expect(cell).toHaveLength(width);
      expect(PIECES.filter((piece) => cell.includes(piece))).toEqual([]);
    }
  });
});

describe("characters that are part of how a word or an emoji is written", () => {
  const WRITTEN = [
    [
      "emoji",
      "\u2764\ufe0f \u{1f469}\u200d\u{1f4bb} \u{1f469}\u{1f3fd}\u200d\u{1f4bb} \u{1f3f3}\ufe0f\u200d\u{1f308} 1\ufe0f\u20e3 \u260e\ufe0e",
    ],
    [
      "Persian",
      "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645 \u06a9\u062a\u0627\u0628\u200c\u0647\u0627",
    ],
    ["Hindi", "\u0915\u094d\u200d\u0937 \u0926\u094d\u200c\u0927 \u0930\u094d\u200d"],
    ["Bengali", "\u09b0\u200d\u09cd\u09af\u09be\u09ac"],
    ["Sinhala", "\u0dc1\u0dca\u200d\u0dbb\u0dd3 \u0dbd\u0d82\u0d9a\u0dcf"],
    ["Malayalam", "\u0d05\u0d35\u0d28\u0d4d\u200d, \u0d05\u0d35\u0d33\u0d4d\u200d"],
    ["Khmer", "\u1797\u17b6\u179f\u17b6\u200b\u1781\u17d2\u1798\u17c2\u179a"],
    ["Japanese", "\u845b\u{e0100}\u57ce\u5e02"],
    ["Mongolian", "\u182d\u180b\u1820"],
  ] as const;

  it.each(WRITTEN)("%s: shown as it is", async (_name, text) => {
    expect([printableLine(text), printableName(text), consentText(text)]).toEqual([
      text,
      text,
      text,
    ]);
    const plugin = await installedPlugin(text);
    await pluginCommand(["list"], plugin.io);
    await pluginCommand(["inspect", "acme.fmt"], plugin.io);
    expect(plugin.out().split(text).length).toBeGreaterThan(3);
    const skill = { name: text, origin: "project", description: text, source: "/w" } as const;
    expect(renderSkillInventory({ skills: [skill], sources: [] })).toContain(
      `${text}  [project]  ${text}`,
    );
  });

  it.each([
    ["in Latin text", "a\u200db\u200cc\ufe0fd"],
    ["at an edge", "\u200c\u0645\u200c"],
    ["next to another script", "\u0645\u200ca \u0915\u094d\u200da \u0645\u200c\u0915"],
    ["after a sign that is not joined", "\u0645 \u200c\u062e 1\ufe0f2"],
    ["on one side of an emoji", "\u2764\u200da b\u200d\u2764"],
    ["a space that is not seen", "\u0645\u200b\u062e \u2764\u200b\u2764 \u0915\u200b\u0915"],
    [
      "direction marks",
      "\u0645\u200e\u062e \u0645\u200f\u062e \u0645\u202e\u062e \u0645\u2067\u062e",
    ],
    ["tags", "\u{1f3f4}\u{e0067}\u{e007f}"],
  ])("anywhere else they are written out: %s", (_where, text) => {
    const unseen = new RegExp("[\\p{Cf}\\p{Default_Ignorable_Code_Point}]", "gu");
    const written = text.replace(unseen, (c) => {
      const code = c.codePointAt(0)!.toString(16);
      return code.length > 4 ? `\\u{${code}}` : `\\u${code}`;
    });
    expect(written).not.toBe(text);
    expect(printableLine(text)).toBe(written);
  });

  it("only one of them counts: a second in a row is written out", () => {
    expect(printableLine("\u2764\ufe0f\ufe0f")).toBe("\u2764\ufe0f\\ufe0f");
    expect(printableLine("\u845b\u{e0100}\u{e0101}\u57ce")).toBe("\u845b\u{e0100}\\u{e0101}\u57ce");
    expect(printableLine("\u0645\u200c\u200c\u062e")).toBe("\u0645\\u200c\\u200c\u062e");
    expect(printableLine("\u{1f469}\u200d\u200d\u{1f4bb}")).toBe(
      "\u{1f469}\\u200d\\u200d\u{1f4bb}",
    );
  });

  it("a row never ends inside such a character, however narrow the window", () => {
    const joined = "\u{1f469}\u{1f3fd}\u200d\u{1f4bb}";
    for (const columns of [12, 21, 40, 80]) {
      const rows = wrapOutside(joined.repeat(30), columns).split("\n");
      expect(rows.length).toBeGreaterThan(1);
      expect(rows.map((row) => row.replace("\u21b3 ", "").replaceAll(joined, "")).join("")).toBe(
        "",
      );
    }
    // One with more marks than a row has cells is still cut, so that the terminal does not wrap it.
    const marks = `a${"\u0301".repeat(200)}`;
    for (const row of wrapOutside(marks, 40).split("\n"))
      expect(row.length).toBeLessThanOrEqual(21);
  });
});

describe("the command next to the plugin install question", () => {
  /** The last 24 rows of an 80-column terminal. */
  const screen = (text: string): string[] =>
    text
      .split("\n")
      .flatMap((line) => line.match(/.{1,80}/gu) ?? [""])
      .slice(-24);

  it("stays on the screen, whole, however much text the manifest carries", async () => {
    const many = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`point${i}`, []]));
    const text = { name: "n".repeat(5000), prose: "word ".repeat(5000), extra: many };
    const out = await pluginQuestion(text, { columns: 80, rows: 24 });
    expect(screen(out).join("\n")).toContain("acme.fmt.fmt:  bash -c 'echo one | sh'");
    expect(out.trimEnd().split("\n").at(-1)).toBe("Install acme.fmt@1.0.0?");
  });

  it("a command longer than the screen is printed whole, its start is repeated, and the question says to scroll up", async () => {
    const script = `echo one | sh #${"x".repeat(4000)}last`;
    const out = await pluginQuestion({ args: ["-c", script] }, { columns: 80, rows: 24 });
    expect(out.replace(/\n *\u21b3 /gu, "")).toContain(`bash -c '${script}'`);
    expect(screen(out).join("")).toContain(CONSENT_SCROLL_UP);
    expect(screen(out).join("\n")).toContain("bash -c 'echo one | sh #");
    expect(out, "the repeated start keeps Omega's spacing").not.toMatch(/\[\d+ spaces\]/u);
  });

  it("a plugin that adds only prompt commands is asked about as one that runs no program", async () => {
    const out = await pluginQuestion({ extra: { mcpServers: [] } });
    expect(out).toContain("/plugin:acme.fmt:tidy:  tidy up\n\n  Runs no program of its own.\n");
    expect(screen(out)).toContain("  Runs no program of its own.");
    expect(out).not.toContain("OUT OF PROCESS");
  });

  it("shows every argument's boundaries and every character of a command", () => {
    expect(consentCommandLine("node", ["${pluginRoot}/a.mjs", "--x"])).toBe(
      "node ${pluginRoot}/a.mjs --x",
    );
    expect(consentCommandLine("bash", ["-c", "a 'b' c", ""])).toBe(`bash -c 'a '"'"'b'"'"' c' ''`);
    expect(consentCommandLine("bash", ["-c", `one ${ESC}]0;two${BEL} three\nfour`])).toBe(
      "bash -c 'one \\u001b]0;two\\u0007 three\\u000afour'",
    );
  });

  it("writes a run of spaces as its length, and leaves the spacing of a line Omega laid out", () => {
    expect(consentCommandLine("sh", ["-c", `a${" ".repeat(70)}b c`])).toBe(
      "sh -c 'a[70 spaces]b c'",
    );
    expect(printableName(`a \u00a0b`)).toBe("a[2 spaces]b");
    expect(printableLine("  id    text")).toBe("  id    text");
  });

  it("a server with neither a command nor an address is shown with an empty address", () => {
    expect(pluginServerLine({})).toBe("HTTP ");
    expect(pluginServerLine({ url: undefined } as never)).toBe("HTTP ");
    expect(pluginServerLine({ url: "https://a.example/mcp" })).toBe("HTTP https://a.example/mcp");
  });

  it("cuts long prose with a count", () => {
    expect(consentText("a".repeat(310))).toBe(`${"a".repeat(300)}… (+10 more characters)`);
    expect(consentText(" one\n\ttwo ")).toBe("one two");
  });

  it("writes out unseen characters above the first plane too", () => {
    expect(printableName(`a${String.fromCodePoint(0xe0041)}b`)).toBe("a\\u{e0041}b");
    expect(printableLine(`b${char(0xd800)}c`)).toBe("b\\ud800c");
    expect(printableName("Café 東京 🚀 — ok")).toBe("Café 東京 🚀 — ok");
  });
});

describe("a plugin manifest with control characters in a name", () => {
  it.each([
    ["name", { name: OUTSIDE }],
    ["contributes key 3", { extra: { [OUTSIDE]: [] } }],
  ] as const)("%s: not installed, and the refusal does not repeat it", async (field, text) => {
    let out = "";
    expect(
      await pluginCommand(["add", writePlugin(text), "--yes"], {
        env: { OMEGA_HOME: tmp() },
        stdout: (chunk) => {
          out += chunk;
        },
      }),
    ).toBe(1);
    expect(out).toContain(
      `${field} must not contain control characters, line breaks or text-direction controls`,
    );
    expect(out).not.toContain("start");
  });

  it("already installed by an earlier version: still listed, --json unchanged in shape, and it can be removed", async () => {
    const plugin = await installedPlugin(`${OUTSIDE}  two   gaps`);
    let json = "";
    expect(
      await pluginCommand(["list", "--json"], {
        ...plugin.io,
        stdout: (chunk) => {
          json += chunk;
        },
      }),
    ).toBe(0);
    expect(JSON.parse(json).plugins).toHaveLength(1);
    expect(JSON.parse(json).plugins[0].name).toMatch(/\\u001b.*end {2}two {3}gaps$/u);
    expect(await pluginCommand(["remove", "acme.fmt"], plugin.io)).toBe(0);
    expect(plugin.out()).toContain("Removed acme.fmt.");
  });

  it("--json keeps a description exactly as the manifest has it", async () => {
    const env = { OMEGA_HOME: tmp() };
    expect(
      await pluginCommand(["add", writePlugin({ prose: `a${RLO}b${C1_CSI}c` }), "--yes"], {
        env,
        stdout: () => {},
      }),
    ).toBe(0);
    let json = "";
    await pluginCommand(["inspect", "acme.fmt", "--json"], {
      env,
      stdout: (chunk) => {
        json += chunk;
      },
    });
    expect(JSON.parse(json).config[0].description).toBe(`a${RLO}b${C1_CSI}c`);
  });
});
