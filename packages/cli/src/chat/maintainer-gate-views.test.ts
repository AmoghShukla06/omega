/**
 * OT-FIX-TUI-1-d (lead ruling 465, option B). TUI-B09's rule is the single gate: the ten maintainer commands
 * (`CHAT_MAINTAINER_COMMANDS`, command-retirement.ts) are offered only with OMEGA_MAINTAINER=1. These rows drive the
 * real line-mode chat (`chatCommand` with scripted stdin, a counting model and a fresh HOME, OMEGA_HOME and
 * OMEGA_BRAIN_DIR) and the human views it prints, once WITHOUT the variable (each view leaves the maintainer commands
 * out, and a typed one still runs) and once WITH OMEGA_MAINTAINER=1 (each view is as TUI-B09 printed it):
 *
 * - (4) `/help /release` says how to see a maintainer command instead of printing search hits that mention it;
 * - (5) the compact command home has no release path, component-audit or "PM order" line and no PM Priority section;
 * - (6) no human listing ends in the release-proof footer (TUI-B09 already removed it; pinned here);
 * - (7) `coverage.next` of a filtered `/commands --json` points at the full reference, not the release path;
 * - (8) a maintainer command or alias typed while a turn runs queues as the command-only command it is;
 * - (9) the `/home` cards (line mode, full screen, startup remediation) and `/now` name no maintainer command and
 *   print no release flow; the `/help <command>` card of an offered command names none either;
 * - (10) `/help guide`, `/help cheatsheet`, `/quickstart --full` and `/cheatsheet` print no "PM order:", "Owner
 *   commands:", release section or release phase.
 *
 * The `--json` records the release tooling reads (the `/help --json` and `/help release --json` home record, the
 * `commandCenter` and `quickstart` blocks of `/commands --json`, the `/home --json` priority, `/quickstart --json` and
 * `/help guide --json`) are a machine contract: the NOT CHANGED rows pin each byte for byte to
 * TUI-B09's output (f447af3302), with and without the variable, and check that each row's `learning` in
 * `/commands --all --json` keeps its maintainer next steps without the variable.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent
} from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { CHAT_COMMAND_GUIDE_LOOP } from "./command-center.js";
import { commandPaletteRecords, renderCommandPalette } from "./command-palette.js";
import { buildChatHomeReceipt, createHomeSlashCommand, formatChatHomeReceipt, type ChatHomeState } from "./home-surface.js";

/** The ten maintainer commands (TUI-B09's `CHAT_MAINTAINER_COMMANDS`), spelled out so each row stands alone. */
const MAINTAINER_COMMANDS = [
  "/release",
  "/release-notes",
  "/dogfood",
  "/readiness",
  "/progress",
  "/blockers",
  "/todos",
  "/components",
  "/framework",
  "/platforms"
] as const;

/** Their 18 aliases, each with its command. */
const MAINTAINER_ALIASES: readonly (readonly [alias: string, command: string])[] = [
  ["/ship", "/release"],
  ["/m1-release", "/release"],
  ["/release-status", "/release"],
  ["/tty-check", "/dogfood"],
  ["/dogfood-tty", "/dogfood"],
  ["/m1", "/readiness"],
  ["/daily-driver", "/readiness"],
  ["/left", "/progress"],
  ["/remaining", "/progress"],
  ["/todo", "/progress"],
  ["/m1-progress", "/progress"],
  ["/blocked", "/blockers"],
  ["/m1-blockers", "/blockers"],
  ["/next", "/blockers"],
  ["/routes", "/components"],
  ["/wiring", "/components"],
  ["/compat", "/platforms"],
  ["/parity", "/platforms"]
];

const MAINTAINER_TOKENS: readonly string[] = [...MAINTAINER_COMMANDS, ...MAINTAINER_ALIASES.map(([alias]) => alias)];

/** Every maintainer name or alias a text names as a whole command word (`/release`, not `/release-x`, not `a/release`). */
function maintainerNamed(text: string): string[] {
  const found = new Set<string>();
  for (const token of MAINTAINER_TOKENS) {
    const escaped = token.replace(/[-/]/g, (c) => `\\${c}`);
    if (new RegExp(`(^|[^\\w/-])${escaped}(?![\\w-])`, "m").test(text)) {
      found.add(token);
    }
  }
  return [...found].sort();
}

/** The release order the `/home` card and the compact command home print for maintainers. */
const RELEASE_FLOW = "first-run setup -> live status -> component audit -> manual handoff -> release readiness -> actions";

class CountingProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  calls = 0;
  async generate(_request: ModelRequest): Promise<{ content: string }> {
    this.calls += 1;
    return { content: "ok" };
  }
  async *stream(_request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.calls += 1;
    yield { kind: "model.stream.completed", response: { content: "ok" } };
  }
}

async function* scriptedLines(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) yield line;
}

interface ChatRun {
  readonly code: number;
  readonly text: string;
  readonly calls: number;
}

type JsonRecord = Record<string, unknown>;

const ENV_KEYS = ["HOME", "OMEGA_HOME", "OMEGA_BRAIN_DIR", "OMEGA_MAINTAINER"] as const;
const savedEnv = new Map<string, string | undefined>();
let root: string;
let workspace: string;

function freshEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: path.join(root, "home"),
    OMEGA_HOME: path.join(root, "omega-home"),
    OMEGA_BRAIN_DIR: path.join(root, "brain")
  };
}

/** The gate reads process.env (TUI-B09): unset for "without", exactly "1" for "with". */
function setMaintainer(value: "1" | undefined): void {
  if (value === undefined) {
    delete process.env.OMEGA_MAINTAINER;
  } else {
    process.env.OMEGA_MAINTAINER = value;
  }
}

/** One line-mode chat session: the given lines, then /exit. */
async function runChat(lines: readonly string[]): Promise<ChatRun> {
  const buffer: string[] = [];
  const provider = new CountingProvider();
  const code = await chatCommand([], {
    stdout: { write: (value: string) => (buffer.push(value), true) },
    stdin: scriptedLines([...lines, "/exit"]),
    isTty: false,
    workspace,
    provider,
    memory: new InMemoryMemoryStore(),
    env: freshEnv()
  });
  return { code, text: buffer.join(""), calls: provider.calls };
}

function jsonRecords(text: string): JsonRecord[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{"))
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as JsonRecord];
      } catch {
        return [];
      }
    });
}

function commandsOf(record: JsonRecord | undefined): JsonRecord {
  return (record?.commands ?? {}) as JsonRecord;
}

function rowNames(record: JsonRecord | undefined): string[] {
  return ((commandsOf(record).rows ?? []) as { name: string }[]).map((row) => row.name);
}

function coverageNext(record: JsonRecord | undefined): string[] {
  return ((commandsOf(record).coverage as { next?: string[] } | undefined)?.next) ?? [];
}

/** A `/home` state: set up or not, as the release-readiness line differs between the two. */
function homeState(setupConfigured: boolean, providerId = "echo"): ChatHomeState {
  return {
    agentId: "omega-chat",
    model: "echo",
    providerId,
    workspaceRoot: path.join(root ?? tmpdir(), "project"),
    projectId: "omega-home",
    sessionId: "home-session",
    setupConfigured,
    isTty: true,
    historyMessages: 4,
    userTurns: 2,
    pinnedContexts: 3,
    backgroundTasks: 1
  };
}

/** The `/home` card of one surface, as the real `/home` slash command prints it. */
async function homeCard(surface: "line" | "tui", setupConfigured: boolean): Promise<string> {
  const buffer: string[] = [];
  await createHomeSlashCommand({
    io: { stdout: { write: (value: string) => (buffer.push(value), true) } },
    json: false,
    surface,
    getHome: () => homeState(setupConfigured)
  }).run("/home", undefined as never);
  return buffer.join("");
}

const CHEATSHEET_LINES = ["/help guide", "/help cheatsheet", "/quickstart --full", "/cheatsheet"] as const;
const CHEATSHEET_RELEASE_SECTIONS = ["Release Today:", "PM Priority:", "Release Phase:", "Release Shortcuts:", "M-1 Guide:"] as const;
const FILTERED_LISTINGS = ["/commands --json", "/help --category setup --json", "/help --category capabilities --json", "/help governed --json"] as const;

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-maintainer-gate-"));
  workspace = path.join(root, "project");
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  const env = freshEnv();
  process.env.HOME = env.HOME;
  process.env.OMEGA_HOME = env.OMEGA_HOME;
  process.env.OMEGA_BRAIN_DIR = env.OMEGA_BRAIN_DIR;
  for (const dir of [workspace, env.HOME!, env.OMEGA_HOME!, env.OMEGA_BRAIN_DIR!]) mkdirSync(dir, { recursive: true });
});

afterEach(() => {
  setMaintainer(undefined);
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe("without OMEGA_MAINTAINER: no view offers a maintainer command, and a typed one still runs", () => {
  it("typed, each maintainer command and each alias prints its own receipt, with no model call (TUI-B09; control)", async () => {
    setMaintainer(undefined);
    const run = await runChat(MAINTAINER_TOKENS.map((token) => `${token} --json`));
    const records = jsonRecords(run.text);
    expect(run.code, run.text).toBe(0);
    expect(run.calls).toBe(0);
    expect(records.filter((record) => "commandError" in record), run.text).toEqual([]);
    expect(records).toHaveLength(MAINTAINER_TOKENS.length);
  }, 120_000);

  it("(4) /help /release and /help /m1 say how to see the command, not search hits that mention it", async () => {
    setMaintainer(undefined);
    const release = await runChat(["/help /release"]);
    expect(release.text).toContain("/release is a maintainer command");
    expect(release.text).toContain("set OMEGA_MAINTAINER=1, then /help /release");
    expect(release.text).toContain("Typed, it runs.");
    expect(release.text).not.toContain('Commands matching "/release"');

    const alias = await runChat(["/help /m1"]);
    expect(alias.text).toContain("/m1 is an alias of /readiness, a maintainer command");
    expect(alias.text).toContain("set OMEGA_MAINTAINER=1, then /help /readiness");
  }, 60_000);

  it("(4) /help <name> --json, for each of the ten and an alias: no rows, and a maintainerCommand record", async () => {
    setMaintainer(undefined);
    const run = await runChat([...MAINTAINER_COMMANDS.map((name) => `/help ${name} --json`), "/help /m1 --json"]);
    const records = jsonRecords(run.text);
    expect(records).toHaveLength(MAINTAINER_COMMANDS.length + 1);
    MAINTAINER_COMMANDS.forEach((name, index) => {
      expect(rowNames(records[index]), name).toEqual([]);
      expect(commandsOf(records[index]).maintainerCommand, name).toEqual({ name, runsWhenTyped: true, listedWhen: "OMEGA_MAINTAINER=1" });
    });
    expect(commandsOf(records[MAINTAINER_COMMANDS.length]).maintainerCommand).toEqual({
      name: "/m1",
      aliasOf: "/readiness",
      runsWhenTyped: true,
      listedWhen: "OMEGA_MAINTAINER=1"
    });
  }, 60_000);

  it("(4) a word query is still a search (control): /help next is not read as the /next alias", async () => {
    setMaintainer(undefined);
    const word = await runChat(["/help next"]);
    expect(word.text).toContain('Commands matching "next"');
    expect(word.text).not.toContain("a maintainer command");
  }, 60_000);

  it("(5) the compact command home has no release path, component-audit or PM order line and no PM Priority section", () => {
    setMaintainer(undefined);
    const home = renderCommandPalette([]);
    expect(home).toContain("Omega chat help:");
    expect(home).not.toContain("PM order");
    expect(home).not.toContain("PM Priority");
    expect(home).not.toMatch(/^ {4}path /m);
    expect(home).not.toMatch(/^ {4}components /m);
    expect(maintainerNamed(home)).toEqual([]);
  });

  it("(6) no human listing ends in the release-proof footer (TUI-B09 removed it; pinned)", async () => {
    setMaintainer(undefined);
    const run = await runChat(["/help governed", "/help all", "/help --category setup"]);
    expect(run.text).toContain('Commands matching "governed"');
    expect(run.text).not.toMatch(/Release (proof|checklist|run|evidence|package|notes|handoff|discovery)/u);
  }, 60_000);

  it("(7) coverage.next of a filtered /commands --json points at the full reference, not the release inspection path", async () => {
    setMaintainer(undefined);
    const run = await runChat([...FILTERED_LISTINGS]);
    const records = jsonRecords(run.text);
    expect(records).toHaveLength(FILTERED_LISTINGS.length);
    FILTERED_LISTINGS.forEach((line, index) => {
      expect(coverageNext(records[index]), line).toEqual([...CHAT_COMMAND_GUIDE_LOOP, "/commands --all --json"]);
      expect(maintainerNamed(coverageNext(records[index]).join("\n")), line).toEqual([]);
    });
  }, 60_000);

  it("(9) the line-mode /home card names no maintainer command and prints no release flow (fresh chat, and set up or not)", async () => {
    setMaintainer(undefined);
    const chat = await runChat(["/home"]);
    expect(chat.code).toBe(0);
    expect(chat.text).toContain("command center:");
    for (const text of [chat.text, await homeCard("line", true), await homeCard("line", false)]) {
      expect(maintainerNamed(text), text).toEqual([]);
      expect(text).not.toContain(RELEASE_FLOW);
      expect(text).not.toContain("Release readiness");
      expect(text).not.toContain("Component audit");
      // The user's own lines stay.
      expect(text).toContain("/copy-context");
      expect(text).toContain("/actions");
    }
  }, 60_000);

  it("(9) the full-screen /home card and the startup-remediation /home card name no maintainer command either", async () => {
    setMaintainer(undefined);
    for (const text of [await homeCard("tui", true), await homeCard("tui", false)]) {
      expect(maintainerNamed(text), text).toEqual([]);
      expect(text).toContain("command center:");
    }
    const remediation = formatChatHomeReceipt(buildChatHomeReceipt(homeState(false, "startup-remediation")), false);
    expect(remediation).toContain("/retry-start");
    expect(maintainerNamed(remediation), remediation).toEqual([]);
    expect(remediation).not.toContain(RELEASE_FLOW);
  });

  it("(9) /now prints its three lines and names no maintainer command (TUI-B09; pinned)", async () => {
    setMaintainer(undefined);
    const now = await runChat(["/now"]);
    expect(now.text).toMatch(/^ {2}next {5}/m);
    expect(maintainerNamed(now.text), now.text).toEqual([]);
  }, 60_000);

  it("(9) the /help <command> card of every offered command names no maintainer command (TUI-B09; pinned)", () => {
    setMaintainer(undefined);
    const offenders = commandPaletteRecords([])
      .map((record) => [record.name, maintainerNamed(renderCommandPalette([], { query: record.name }))] as const)
      .filter(([, named]) => named.length > 0);
    expect(offenders).toEqual([]);
  });

  it("(10) /help guide, /help cheatsheet, /quickstart --full and /cheatsheet print no PM order, owner commands or release section", async () => {
    setMaintainer(undefined);
    for (const line of CHEATSHEET_LINES) {
      const run = await runChat([line]);
      expect(run.text, line).toContain("Omega chat quickstart:");
      expect(run.text, line).not.toContain("PM order:");
      expect(run.text, line).not.toContain("Owner commands:");
      expect(run.text, line).not.toContain("Release phase:");
      for (const section of CHEATSHEET_RELEASE_SECTIONS) {
        expect(run.text, `${line}: ${section}`).not.toContain(section);
      }
      expect(maintainerNamed(run.text), line).toEqual([]);
      // The user's sections stay, each without its maintainer commands.
      expect(run.text, line).toContain("Start Here:");
      expect(run.text, line).toContain("Do Work:");
      expect(run.text, line).toContain("/workflows --json  ->  /workflow context-diff");
    }
  }, 120_000);
});

describe("with OMEGA_MAINTAINER=1: every view is as TUI-B09 printed it (controls)", () => {
  it("typed, each maintainer command and each alias prints its own receipt, with no model call", async () => {
    setMaintainer("1");
    const run = await runChat(MAINTAINER_TOKENS.map((token) => `${token} --json`));
    const records = jsonRecords(run.text);
    expect(run.code, run.text).toBe(0);
    expect(run.calls).toBe(0);
    expect(records.filter((record) => "commandError" in record), run.text).toEqual([]);
    expect(records).toHaveLength(MAINTAINER_TOKENS.length);
  }, 120_000);

  it("(4) /help /release prints the /release card", async () => {
    setMaintainer("1");
    const run = await runChat(["/help /release", "/help /release --json"]);
    expect(run.text).toMatch(/^ {2}\/release — /m);
    expect(run.text).not.toContain("a maintainer command");
    const record = jsonRecords(run.text)[0];
    expect(rowNames(record)).toEqual(["/release"]);
    expect(commandsOf(record).maintainerCommand).toBeUndefined();
  }, 60_000);

  it("(5) the compact command home keeps its release path, component-audit and PM order lines and the PM Priority section", () => {
    setMaintainer("1");
    const home = renderCommandPalette([]);
    expect(home).toContain("  PM order: 1. First-run setup -> 2. Live status -> 3. Component audit");
    expect(home).toContain("  PM Priority: build and verify in order");
    expect(home).toMatch(/^ {4}path first-run setup -> live status -> component audit/m);
    expect(home).toMatch(/^ {4}components \/components --json -> \/framework --json/m);
  });

  it("(6) no human listing ends in the release-proof footer here either", async () => {
    setMaintainer("1");
    const run = await runChat(["/help governed", "/help all"]);
    expect(run.text).not.toMatch(/Release (proof|checklist|run|evidence|package|notes|handoff|discovery)/u);
  }, 60_000);

  it("(7) coverage.next of a filtered /commands --json points at the release inspection path", async () => {
    setMaintainer("1");
    const run = await runChat([...FILTERED_LISTINGS]);
    const records = jsonRecords(run.text);
    FILTERED_LISTINGS.forEach((line, index) => {
      const next = coverageNext(records[index]);
      expect(next.slice(0, CHAT_COMMAND_GUIDE_LOOP.length), line).toEqual([...CHAT_COMMAND_GUIDE_LOOP]);
      expect(next, line).toEqual(expect.arrayContaining(["/release --json", "/release checklist --json", "/components --json", "/blockers --json"]));
    });
  }, 60_000);

  it("(9) the /home cards keep the release flow, the release-readiness shortcut and the component audit", async () => {
    setMaintainer("1");
    const chat = await runChat(["/home"]);
    expect(chat.text).toContain(RELEASE_FLOW);
    expect(chat.text).toContain("[4] Release readiness /release checklist");
    const configured = await homeCard("line", true);
    expect(configured).toContain(`      priority ${RELEASE_FLOW}`);
    expect(configured).toContain("      release  proof   /release checklist");
    expect(configured).toMatch(/Component audit +receipt-only +\/components/);
    expect(configured).toContain("component-audit:/components --json");
    const tui = await homeCard("tui", true);
    expect(tui).toContain("      parts    ready   /components | /framework");
    expect(tui).toContain("      release  proof   /release checklist");
  }, 60_000);

  it("(10) the cheatsheet keeps its PM order, owner commands, release sections and release phase", async () => {
    setMaintainer("1");
    for (const line of CHEATSHEET_LINES) {
      const run = await runChat([line]);
      expect(run.text, line).toContain("PM order: 1. First-run setup");
      expect(run.text, line).toContain("Owner commands: /instructions --json  ->  /components --json");
      expect(run.text, line).toContain("Release phase: /release --json  ->  /release checklist --json");
      for (const section of CHEATSHEET_RELEASE_SECTIONS) {
        expect(run.text, `${line}: ${section}`).toContain(section);
      }
      expect(run.text, line).toContain("/workflows --json  ->  /todos --json  ->  /workflow context-diff");
    }
  }, 120_000);
});

describe("a maintainer command typed while a turn runs (both settings)", () => {
  it.each([[undefined], ["1"]] as const)(
    "OMEGA_MAINTAINER=%s: each of the ten and each alias queues as the command-only command it is, not as input for the model",
    async (value) => {
      setMaintainer(value);
      let activeLine: ((line: string) => void) | undefined;
      let turnSeen = 0;
      const userInputs: string[] = [];
      const provider: ModelProvider = {
        id: "fixture-active-maintainer",
        supports: ["text"] as const,
        generate: async () => ({ content: "ok" }),
        async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
          const user = [...request.messages].reverse().find((message) => message.role === "user");
          userInputs.push(typeof user?.content === "string" ? user.content : "");
          if (turnSeen <= 1) {
            yield { kind: "model.stream.delta", content: "first " };
            for (const token of MAINTAINER_TOKENS) activeLine?.(`${token} --json`);
            yield { kind: "model.stream.completed", response: { content: "first done" } };
            return;
          }
          yield { kind: "model.stream.completed", response: { content: "ok" } };
        }
      };
      const buffer: string[] = [];
      const code = await chatCommand([], {
        stdout: { write: (text: string) => (buffer.push(text), true) },
        stdin: scriptedLines(["go", "/exit"]),
        isTty: false,
        workspace,
        provider,
        memory: new InMemoryMemoryStore(),
        env: freshEnv(),
        onActiveTurnLine: (handler) => {
          activeLine = handler;
          return () => {
            activeLine = undefined;
          };
        },
        onTurnStart: (turn) => {
          turnSeen = turn;
        }
      });
      const transcript = buffer.join("");
      expect(code, transcript).toBe(0);
      for (const token of MAINTAINER_TOKENS) {
        expect(transcript, token).toContain(`queued command-only slash after active turn: ${token} --json`);
      }
      expect(transcript).not.toContain("queued unknown slash input");
      // After the turn each one ran: one receipt per line, no command error (/todos's is `todos`).
      const records = jsonRecords(transcript);
      expect(records.filter((record) => "commandError" in record), transcript).toEqual([]);
      expect(records.some((record) => "todos" in record), transcript).toBe(true);
      expect(userInputs.filter((input) => MAINTAINER_TOKENS.some((token) => input.includes(`${token} --json`))), "no line reached the model").toEqual([]);
    },
    60_000
  );
});

/**
 * The machine contract: sha256 of JSON.stringify of each block, and its length, as TUI-B09
 * (f447af3302) printed it in a fresh chat, without and with OMEGA_MAINTAINER=1. A change to any of them after the
 * 11-03 cut needs a deprecation note and a major-version decision.
 *
 * re-pinned "/help --json home" and "/help release --json home" in both variants. The command palette gained
 * /continue-task and /workflow-approve, so home.inventory.total went from 150 to 152. That count is the only byte that
 * changed, and the test below asserts it. No field was removed or renamed. The change is additive, and
 * .changeset/chat-lane-continue-and-saved-workflows.md records it as a minor @omega/cli change.
 *
 * re-pinned the same two blocks in both variants. Line mode answers /trust (Agents step 3: line mode printed
 * "Unknown slash command: /trust"), so the palette lists it. SUB-5 re-pinned the same four records: the palette
 * gained /scripts (list, inspect or cancel orchestration script runs). Together home.inventory.total went from 152 to
 * 154. That count is the only byte that changed, and the test below asserts it. The change is additive, and
 * .changeset/chat-line-mode-trust.md records it as a minor @omega/cli change.
 */
const PINNED_JSON: Readonly<Record<"unset" | "1", Readonly<Record<string, string>>>> = {
  unset: {
    "/commands --json commandCenter": "549a413f101459f5073d2f47ffc36b401aa1e0b8b7d57d337b12aa3778b8260e 2893",
    "/commands --json quickstart": "6d6a7655e39b26e197d84e13017150f56f164b396b8c80e538e50aa4fc4cd134 2686",
    "/commands --all --json commandCenter": "3099fb338c7111f38c09ad01433b8fa512b15ddb4d0bd6c02d28153e4d00a441 2899",
    "/commands --all --json quickstart": "6d6a7655e39b26e197d84e13017150f56f164b396b8c80e538e50aa4fc4cd134 2686",
    "/help --json home": "0fe659f9019a035d26497a81cc3868859273e52f52fc6a281d6da651b1d19032 18233",
    "/help release --json home": "0fe659f9019a035d26497a81cc3868859273e52f52fc6a281d6da651b1d19032 18233",
    "/home --json priority": "d6a616756ce1be84854b9419498d4902b4027c4085294a271bccc4dc873af55a 4050",
    "/quickstart --json": "53cd3e42da62f3f8840d0e7d89ead4cfffa31a0dfbc837521bf6a5c98205939e 5395",
    "/help guide --json": "97ac0662feef373acec68f44b4a20f032e3613acc76e052d5faa2a17a0cdf0b7 27463"
  },
  "1": {
    "/commands --json commandCenter": "549a413f101459f5073d2f47ffc36b401aa1e0b8b7d57d337b12aa3778b8260e 2893",
    "/commands --json quickstart": "74edc9f401ff0d833b1d7ed6661bef21bc80d0604a651d9b6f110c5b34a95d1c 2996",
    "/commands --all --json commandCenter": "3099fb338c7111f38c09ad01433b8fa512b15ddb4d0bd6c02d28153e4d00a441 2899",
    "/commands --all --json quickstart": "74edc9f401ff0d833b1d7ed6661bef21bc80d0604a651d9b6f110c5b34a95d1c 2996",
    "/help --json home": "0fe659f9019a035d26497a81cc3868859273e52f52fc6a281d6da651b1d19032 18233",
    "/help release --json home": "0fe659f9019a035d26497a81cc3868859273e52f52fc6a281d6da651b1d19032 18233",
    "/home --json priority": "d6a616756ce1be84854b9419498d4902b4027c4085294a271bccc4dc873af55a 4050",
    "/quickstart --json": "53cd3e42da62f3f8840d0e7d89ead4cfffa31a0dfbc837521bf6a5c98205939e 5395",
    "/help guide --json": "97ac0662feef373acec68f44b4a20f032e3613acc76e052d5faa2a17a0cdf0b7 27463"
  }
};

describe("NOT CHANGED: the release --json contract records", () => {
  it.each([["unset"], ["1"]] as const)(
    "OMEGA_MAINTAINER=%s: the home records, commandCenter, quickstart, /home --json priority, /quickstart --json and /help guide --json are byte-identical to TUI-B09's",
    async (variant) => {
      setMaintainer(variant === "1" ? "1" : undefined);
      const run = await runChat([
        "/commands --json",
        "/commands --all --json",
        "/help --json",
        "/help release --json",
        "/home --json",
        "/quickstart --json",
        "/help guide --json"
      ]);
      const records = jsonRecords(run.text);
      expect(records).toHaveLength(7);
      const blocks: Record<string, unknown> = {
        "/commands --json commandCenter": commandsOf(records[0]).commandCenter,
        "/commands --json quickstart": commandsOf(records[0]).quickstart,
        "/commands --all --json commandCenter": commandsOf(records[1]).commandCenter,
        "/commands --all --json quickstart": commandsOf(records[1]).quickstart,
        "/help --json home": records[2]?.home,
        "/help release --json home": records[3]?.home,
        "/home --json priority": (records[4]?.home as JsonRecord | undefined)?.priority,
        "/quickstart --json": records[5],
        "/help guide --json": records[6]
      };
      const digests = Object.fromEntries(Object.entries(blocks).map(([key, value]) => {
        const json = JSON.stringify(value) ?? "undefined";
        return [key, `${createHash("sha256").update(json).digest("hex")} ${json.length}`];
      }));
      for (const key of ["/help --json home", "/help release --json home"]) {
        expect((blocks[key] as JsonRecord | undefined)?.inventory, `${key} inventory (+3 palette rows; +1, line mode answers /trust)`).toEqual({ total: 154, visible: 50 });
      }
      expect(digests).toEqual(PINNED_JSON[variant]);
    },
    120_000
  );

  it("each row's learning in /commands --all --json is the same with and without the variable and keeps its maintainer next steps", async () => {
    const learningByRow = async (variant: "1" | undefined): Promise<Map<string, unknown>> => {
      setMaintainer(variant);
      const records = jsonRecords((await runChat(["/commands --all --json"])).text);
      expect(records).toHaveLength(1);
      const rows = (commandsOf(records[0]).rows ?? []) as { name: string; learning?: unknown }[];
      return new Map(rows.map((row) => [row.name, row.learning]));
    };
    const nextOf = (learning: unknown): string =>
      ((learning as { rows?: { label: string; value: string }[] } | undefined)?.rows ?? []).find((row) => row.label === "next")?.value ?? "";
    const unset = await learningByRow(undefined);
    const listed = await learningByRow("1");
    // The two rows whose full-screen cards drop a maintainer next step (item 9); their --json learning keeps it.
    expect(nextOf(unset.get("/copy-context"))).toContain("/readiness --json");
    expect(nextOf(unset.get("/realtime"))).toContain("/framework --json");
    const shared = [...unset.keys()].filter((name) => listed.has(name));
    expect(shared.length).toBe(unset.size);
    for (const name of shared) expect(unset.get(name), name).toEqual(listed.get(name));
  }, 120_000);
});

// Keep the env helper honest: a stray stubEnv elsewhere must not leak into these rows.
afterEach(() => {
  vi.unstubAllEnvs();
});
