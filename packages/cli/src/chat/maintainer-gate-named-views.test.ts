/**
 * OT-FIX-TUI-1-c: don't point a user at a command they can't run. TUI-B09's OMEGA_MAINTAINER=1
 * rule stays the one gate: the ten maintainer commands (`CHAT_MAINTAINER_COMMANDS`,
 * command-retirement.ts) and their 18 aliases are offered only with OMEGA_MAINTAINER=1.
 *
 * Each row drives a human view through the real line-mode chat (`chatCommand` with scripted stdin and a fresh HOME,
 * OMEGA_HOME and OMEGA_BRAIN_DIR per session; a counting model, or for the recent-diff card one that makes a scripted
 * edit) or the real full-screen controller (`createLiveTuiController`, the line resolved by `resolveTuiSlash` as the
 * full-screen composer resolves it; each of those sessions gets a fresh project and shares the file's fresh HOME):
 *
 * - WITHOUT the variable the view names none of the 28 tokens;
 * - WITH OMEGA_MAINTAINER=1 the view is byte-identical to TUI-B09 + OT-FIX-TUI-1-d (2c4c5af9f0): its text, with the
 *   temporary directory, the session id and the clock normalized, has the sha256 pinned here. A view whose wording was
 *   changed on purpose later is re-pinned, and its new wording is asserted beside the pin ({@link REWORDED_VIEWS}).
 *
 * (c) the guide's "Current Readiness" intent drops its "release proof" pointer without the variable, and the pinned
 * `/help guide --json` record (release-v1) stays byte-identical in both settings. NOT CHANGED: every `--json` record
 * these views print is byte-identical with and without the variable.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall
} from "@omega/core";
import { chatCommand, type ChatConfirmRequest } from "../chat-command.js";
import { renderCommandPalette } from "./command-palette.js";
import { answerSetupWizard, manualChatInput } from "./control-input.test-helper.js";
import { formatRecentEditDiffs } from "./diff-surface.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import { resolveTuiSlash } from "./tui/slash.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage } from "./tui/types.js";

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

/** Their 18 aliases. */
const MAINTAINER_ALIASES = [
  "/ship",
  "/m1-release",
  "/release-status",
  "/tty-check",
  "/dogfood-tty",
  "/m1",
  "/daily-driver",
  "/left",
  "/remaining",
  "/todo",
  "/m1-progress",
  "/blocked",
  "/m1-blockers",
  "/next",
  "/routes",
  "/wiring",
  "/compat",
  "/parity"
] as const;

const MAINTAINER_TOKENS: readonly string[] = [...MAINTAINER_COMMANDS, ...MAINTAINER_ALIASES];

/** Every maintainer name or alias a text names as a whole command word (`/release`, not `/release-x`, not `a/release`). */
function maintainerNamed(text: string): string[] {
  const found = new Set<string>();
  for (const token of MAINTAINER_TOKENS) {
    const escaped = token.replace(/[-/]/g, (c) => `\\${c}`);
    if (new RegExp(`(^|[^\\w/.-])${escaped}(?![\\w-])`, "m").test(text)) {
      found.add(token);
    }
  }
  return [...found].sort();
}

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

/** The edit {@link EditingProvider} makes: README.md ("# gate\n") rewritten. */
const README_EDIT: ToolCall = { id: "w1", name: "file_write", arguments: { path: "README.md", content: "# gate, edited\n" } as ToolCall["arguments"] };

/** What the chat's spec extraction gets back from a fixture model: a contract with nothing to check. */
const EMPTY_SPEC_CONTRACT = JSON.stringify({
  deliverables: [],
  statedCheck: null,
  properties: [],
  sizeLimits: [],
  requiredMechanisms: [],
  mechanismGroundings: [],
  examples: []
});

/**
 * A model that makes one edit: its first turn is the scripted {@link README_EDIT}, its follow-up "edited". The
 * chat's verifier and spec-extraction requests get fixed answers. It counts its calls.
 */
class EditingProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  calls = 0;
  private reply(request: ModelRequest): ModelResponse {
    this.calls += 1;
    if (request.agent.id === "chat-model-skeptic-verifier") return { content: "VERDICT: CORRECT" };
    if (request.messages.some((message) => typeof message.content === "string" && message.content.toLowerCase().includes("verification-contract extractor"))) {
      return { content: EMPTY_SPEC_CONTRACT };
    }
    return request.messages.some((message) => message.role === "assistant") ? { content: "edited" } : { content: "", toolCalls: [README_EDIT] };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.reply(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.reply(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    yield { kind: "model.stream.completed", response };
  }
}

async function* scriptedLines(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) yield line;
}

/**
 * The chat states a view is read in: a fresh chat, a set-up project, a chat after one model turn, and a set-up
 * project with pinned context ("ready": every `/now` lane is ready, so the receipts' next step is `/release checklist`).
 */
type ViewState = "fresh" | "configured" | "after-turn" | "ready";

/** Saved and restored around the file; the startup rows need no Anthropic credential in reach. */
const ENV_KEYS = ["HOME", "OMEGA_HOME", "OMEGA_BRAIN_DIR", "OMEGA_MAINTAINER", "ANTHROPIC_API_KEY", "OMEGA_CHAT_LIVE", "OMEGA_DEBUG"] as const;
const savedEnv = new Map<string, string | undefined>();
let root: string;
let runs = 0;

/** The gate reads process.env (TUI-B09): unset for "without", exactly "1" for "with". */
function setMaintainer(value: "1" | undefined): void {
  if (value === undefined) {
    delete process.env.OMEGA_MAINTAINER;
  } else {
    process.env.OMEGA_MAINTAINER = value;
  }
}

/** A fresh HOME, OMEGA_HOME, OMEGA_BRAIN_DIR and project for one session; `configured` and `ready` write a set-up chat config. */
function freshSession(state: ViewState, trusted = true): { readonly env: NodeJS.ProcessEnv; readonly workspace: string } {
  runs += 1;
  const dir = path.join(root, `s${runs}`);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: path.join(dir, "home"),
    OMEGA_HOME: path.join(dir, "omega-home"),
    OMEGA_BRAIN_DIR: path.join(dir, "brain")
  };
  const workspace = path.join(dir, "project");
  for (const target of [workspace, env.HOME!, env.OMEGA_BRAIN_DIR!]) mkdirSync(target, { recursive: true });
  mkdirSync(env.OMEGA_HOME!, { recursive: true, mode: 0o700 });
  chmodSync(env.OMEGA_HOME!, 0o700);
  writeFileSync(path.join(workspace, "README.md"), "# gate\n");
  if (state === "configured" || state === "ready") {
    mkdirSync(path.join(workspace, ".omega"), { recursive: true });
    writeFileSync(
      path.join(workspace, ".omega", "chat.config.json"),
      JSON.stringify({ backend: "echo", model: "echo", setup: { completedAt: "2026-10-01T00:00:00.000Z", smokePreference: "local-no-secret" } })
    );
    if (trusted) {
      // The operator trusted this workspace: an undecided directory runs reduced and keeps the project chat config's own setup out of the session.
      recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "fixture-trusted", env });
    }
  }
  return { env, workspace };
}

/** The lines a state types before the view: one model turn for "after-turn", pinned context for "ready". */
function prelude(state: ViewState): readonly string[] {
  if (state === "after-turn") return ["/add README.md", "hello there"];
  return state === "ready" ? ["/add README.md"] : [];
}

/** How {@link lineModeView} runs its two sessions. */
interface LineModeOptions {
  readonly isTty?: boolean;
  /** The lines typed before the view, instead of the state's {@link prelude}. */
  readonly prelude?: readonly string[];
  /** A new model for each session (default: a {@link CountingProvider}). */
  readonly provider?: () => ModelProvider & { readonly calls: number };
  readonly confirm?: (request: ChatConfirmRequest) => Promise<boolean>;
  /** `false` leaves a set-up project with no trust decision (default: the operator trusted it). */
  readonly trusted?: boolean;
}

/**
 * Temporary paths, session ids and clock values, so a view's text compares across runs and machines. A missing file's
 * error ends in its absolute path cut at a fixed width, so how much of it shows depends on the machine's temporary
 * directory: that path is normalized whole.
 */
function normalize(text: string): string {
  return text
    .replace(/No such file or directory: [^"\s]*/g, "No such file or directory: <path>")
    .split(root).join("<root>")
    .replace(/<root>\/s\d+/g, "<session-dir>")
    .replace(/chat-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<session>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<time>")
    .replace(/\b\d+(\.\d+)?\s?ms\b/g, "<ms>");
}

function digest(text: string): string {
  return `${createHash("sha256").update(text).digest("hex")} ${text.length}`;
}

/**
 * A pinned view: its text carries the new wording {@link REWORDED_VIEWS} names for `key` and none of the old, and its
 * digest equals `pins[key]`.
 */
function expectPinned(pins: Readonly<Record<string, string>>, key: string, text: string): void {
  const reworded = Object.hasOwn(REWORDED_VIEWS, key) ? REWORDED_VIEWS[key] : undefined;
  for (const wording of reworded?.now ?? []) expect(text, key).toContain(wording);
  for (const wording of reworded?.gone ?? []) expect(text, key).not.toContain(wording);
  expect(digest(text), key).toBe(pins[key]);
}

/**
 * One line-mode chat session: the state's prelude, then the view's line (or live interview), then /exit. Returns the text the
 * view printed: everything after what the same session prints for the prelude alone (the banner, the turn), without
 * the final "session ... ended" lines, and the model calls the view made.
 */
async function lineModeView(
  view: string | typeof answerSetupWizard,
  state: ViewState,
  options: LineModeOptions = {}
): Promise<{ text: string; calls: number }> {
  const first = options.prelude ?? prelude(state);
  const run = async (lines: readonly string[], drive?: typeof answerSetupWizard): Promise<{ text: string; calls: number }> => {
    const { env, workspace } = freshSession(state, options.trusted !== false);
    const buffer: string[] = [];
    const provider = options.provider?.() ?? new CountingProvider();
    const input = drive === undefined ? undefined : manualChatInput();
    const chat = chatCommand([], {
      stdout: { write: (value: string) => (buffer.push(value), true) },
      stdin: input?.stdin ?? scriptedLines([...lines, "/exit"]),
      isTty: options.isTty === true,
      color: false,
      workspace,
      provider,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      env,
      ...(options.confirm !== undefined ? { confirm: options.confirm } : {})
    });
    try {
      if (input !== undefined && drive !== undefined) {
        for (const line of lines) await input.submit(line);
        await drive(input, () => buffer.join(""));
        await input.submit("/exit");
      }
    } finally {
      input?.close();
      await chat;
    }
    return { text: normalize(buffer.join("")), calls: provider.calls };
  };
  const before = await run(first);
  const after = typeof view === "string" ? await run([...first, view]) : await run(first, view);
  const end = (text: string): string => text.replace(/\nsession <session> ended[\s\S]*$/, "\n");
  const head = end(before.text);
  const full = end(after.text);
  let common = 0;
  while (common < head.length && head[common] === full[common]) common += 1;
  return { text: full.slice(common), calls: after.calls - before.calls };
}

/**
 * The startup screen: the real line-mode chat started on `--backend anthropic` with no credential and no model
 * injected, which opens the command-only startup remediation shell. Returns what `line` printed there (as
 * {@link lineModeView} does).
 */
async function startupView(line: string): Promise<string> {
  const run = async (lines: readonly string[]): Promise<string> => {
    const { env, workspace } = freshSession("fresh");
    delete env.ANTHROPIC_API_KEY;
    delete env.OMEGA_CHAT_LIVE;
    const buffer: string[] = [];
    await chatCommand(["--backend", "anthropic"], {
      stdout: { write: (value: string) => (buffer.push(value), true) },
      stdin: scriptedLines([...lines, "/exit"]),
      isTty: false,
      color: false,
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      env
    });
    return normalize(buffer.join(""));
  };
  const head = await run([]);
  expect(head, "the startup remediation shell opened").toContain("can't chat yet");
  const full = await run([line]);
  let common = 0;
  while (common < head.length && head[common] === full[common]) common += 1;
  return full.slice(common).replace(/\nstartup remediation ended[\s\S]*$/, "\n");
}

/** Every `{...}` JSON line of a text, parsed. */
function jsonLines(text: string): unknown[] {
  return text
    .split("\n")
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith("{"))
    .flatMap((entry) => {
      try {
        return [JSON.parse(entry) as unknown];
      } catch {
        return [];
      }
    });
}

const startedControllers: { controller: ChatTuiController }[] = [];

/**
 * One full-screen session: the real live controller, with `line` resolved as the full-screen composer resolves it.
 * Returns the system text the controller printed for the line (normalized), or the resolved action when the
 * full-screen terminal answers the line itself.
 */
async function fullScreenView(line: string): Promise<{ text: string; action: string }> {
  const action = resolveTuiSlash(line);
  if (action.kind !== "passthrough") {
    return { text: "", action: action.kind };
  }
  const { workspace } = freshSession("fresh");
  execFileSync("git", ["-C", workspace, "init", "--quiet"], { stdio: "ignore" });
  const messages: TuiMessage[] = [];
  const noop = (): void => {};
  const handlers: TuiEventHandlers = {
    onMessage: (m) => messages.push(m),
    onStreamDelta: noop,
    onStreamEnd: noop,
    onTool: noop,
    onThinking: noop,
    onStatus: noop,
    onApproval: noop,
    onModelOptions: noop,
    onExit: noop
  };
  const controller = createLiveTuiController({
    io: { provider: new CountingProvider(), memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore(), workspace },
    args: ["--model", "fixture", "--no-society-auto"],
    workspaceRoot: workspace
  });
  startedControllers.push({ controller });
  await controller.start(handlers);
  const before = messages.length;
  controller.dispatchSlash!(action.text);
  await vi.waitFor(() => expect(messages.length).toBeGreaterThan(before), { timeout: 15_000 });
  let seen = -1;
  while (seen !== messages.length) {
    seen = messages.length;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const text = messages.slice(before).filter((m) => m.role === "system").map((m) => m.text).join("\n");
  return { text: normalize(text), action: `passthrough ${action.text}` };
}

/**
 * The human views of lead ruling 507 (a), and the views the sweep of every offered command and subcommand found
 * naming a maintainer command at 2c4c5af9f0 (an alias prints its command's view). [line, state].
 */
const LINE_MODE_VIEWS: readonly (readonly [line: string, state: ViewState])[] = [
  ["/help release", "fresh"],
  ["/help --release", "fresh"],
  ["/help runbook", "fresh"],
  ["/now --debug", "fresh"],
  ["/now --debug", "ready"],
  ["/today --debug", "fresh"],
  ["/mcp list", "fresh"],
  ["/setup progress", "fresh"],
  ["/setup progress", "configured"],
  ["/setup bootstrap", "fresh"],
  ["/setup", "configured"],
  ["/setup status", "configured"],
  ["/onboarding progress", "fresh"],
  ["/actions", "fresh"],
  ["/actions", "after-turn"],
  ["/after-turn", "after-turn"],
  ["/shortcuts", "fresh"],
  ["/context next", "fresh"],
  ["/context release", "fresh"],
  ["/context m1", "fresh"],
  ["/context progress", "fresh"],
  ["/context repair", "fresh"],
  ["/context todo", "fresh"],
  ["/handoff", "fresh"],
  ["/handoff", "after-turn"],
  ["/handover", "fresh"],
  ["/handoff next", "fresh"],
  ["/handoff progress", "fresh"],
  ["/recap", "after-turn"],
  ["/summary", "after-turn"],
  ["/workflow", "fresh"],
  ["/workflow context-diff", "fresh"],
  ["/recipe", "fresh"],
  ["/workflows", "fresh"],
  ["/workflows help", "fresh"],
  ["/verify", "fresh"],
  ["/verify target", "fresh"],
  ["/verify m1 release", "fresh"],
  ["/workflow m1", "fresh"],
  ["/acceptance", "fresh"],
  ["/first-task", "fresh"]
];

/** The same views in the full-screen terminal (`/workflow` there is the routing control, run as `/route`). */
const FULL_SCREEN_VIEWS: readonly string[] = [
  "/help release",
  "/now --debug",
  "/mcp list",
  "/setup progress",
  "/actions",
  "/context next",
  "/context release",
  "/handoff",
  "/handoff next",
  "/recap",
  "/workflow context-diff",
  "/workflows",
  "/workflows help",
  "/verify",
  "/workflow m1",
  "/acceptance"
];

/** Wording a re-pinned view must now carry, and wording it must no longer carry. */
interface RewordedView {
  readonly now: readonly string[];
  readonly gone: readonly string[];
}

/** The `/recap` safety line names what not to supply instead of claiming "no secrets". */
const RECAP_SAFETY: RewordedView = { now: ["no writes · do not supply credentials"], gone: ["no writes · no secrets"] };
/** The m1 setup step's safety names what not to supply instead of claiming "no secret values in receipts". */
const M1_SETUP_SAFETY: RewordedView = {
  now: ["do not supply secret values as receipt evidence"],
  gone: ["no secret values in receipts"]
};
/** The organism cockpit's memory organ inspects stored memory; it no longer claims to ground work in learned rules. */
const MEMORY_ORGAN_PURPOSE: RewordedView = {
  now: ["inspect stored memory, project conventions, and pinned context"],
  gone: ["ground work in durable memory, learned rules, and pinned context"]
};
/**
 * the command palette gained /continue-task and /workflow-approve, so the home record counts 152 commands
 * instead of 150. inventory.visible (50), the sections and every other field are unchanged.
 * (Agents step 3, "Unknown slash command: /trust" in line mode): line mode answers /trust, so the palette lists
 * it. SUB-5: the palette gained /scripts (orchestration-script runs). The home record counts 154. inventory.visible
 * (50) and every other field stay as pinned.
 */
const PALETTE_INVENTORY_OME74: RewordedView = {
  now: ['"inventory":{"total":154,"visible":50}'],
  gone: ['"inventory":{"total":150,', '"inventory":{"total":152,', '"inventory":{"total":153,']
};

/**
 * /workflows help in text leads with saving, running and fixing a saved workflow, then points at
 * `/recipe list` for the setup guides and `/workflows --json` for the receipt it used to print in full. Its --json
 * record keeps its bytes. The user-scope path is written from $OMEGA_HOME so the full-screen terminal, which redacts
 * `~/.omega/...` paths, prints it whole.
 */
const WORKFLOWS_HELP_OME74: RewordedView = {
  now: [
    "  Saved workflows: save, run and fix",
    "$OMEGA_HOME/workflows/<name>.workflow.json (default ~/.omega),",
    "  Setup guides: /recipe list; full receipt (JSON): /workflows --json"
  ],
  gone: ["receipt        omega-chat-workflows/v0", "review loop    /diff --json -> omega-chat-diff-review/v0"]
};
/**
 * the /workflows inventory footer names what /workflows help covers instead of "Setup help" and a second docs
 * link, and the empty-inventory row wraps to fit 80 columns. Its --json record keeps its bytes.
 */
const WORKFLOWS_INVENTORY_OME74: RewordedView = {
  now: ["  Save, run or fix a saved workflow: /workflows help", "    restart omega chat, then run /<name>."],
  gone: ["Setup help: /workflows help", "#run-work-in-the-background"]
};
/**
 * The startup remediation shell registered /model so users can inspect or see how to change the configured model
 * before chat starts, adding it to the startup command list (20 -> 21 with OMEGA_MAINTAINER=1; 18 -> 19 without).
 */
const STARTUP_COMMANDS_WITH_MODEL: RewordedView = {
  now: ["Work now (21):", "/summary · /model · /help"],
  gone: ["Work now (20):"]
};

/** /mcp list names what it does not do in one sentence instead of three chips. */
const MCP_LIST_SAFETY: RewordedView = {
  now: ["this view starts no server and sends no network probe"],
  gone: ["no auto-start · no network probe · no secrets"]
};

/**
 * The pinned views whose wording was changed on purpose after they were first pinned, by pin key (the same keys as
 * {@link PINNED_WITH_MAINTAINER} and {@link PINNED_JSON_RECORDS}). Each is re-pinned, and the rest of its text stays
 * pinned. On the startup screen's /home, the welcome line no longer shows a "sandbox on" chip, `/init` scans the
 * project instead of learning it, and the memory organ lists stored conventions instead of learned ones.
 */
const REWORDED_VIEWS: Readonly<Record<string, RewordedView>> = {
  "line after-turn /recap": RECAP_SAFETY,
  "line after-turn /summary": RECAP_SAFETY,
  "tui fresh /recap": RECAP_SAFETY,
  "line fresh /workflow m1": M1_SETUP_SAFETY,
  "line fresh /acceptance": M1_SETUP_SAFETY,
  "line fresh /setup wizard": {
    now: ["Setup · foreground"],
    gone: ["kept default for Terminal theme;"]
  },
  "tui fresh /workflow m1": M1_SETUP_SAFETY,
  "tui fresh /acceptance": M1_SETUP_SAFETY,
  "line fresh /workflows help": WORKFLOWS_HELP_OME74,
  "tui fresh /workflows help": WORKFLOWS_HELP_OME74,
  "line fresh /workflows": WORKFLOWS_INVENTORY_OME74,
  "tui fresh /workflows": WORKFLOWS_INVENTORY_OME74,
  "line fresh /mcp list": MCP_LIST_SAFETY,
  "tui fresh /mcp list": MCP_LIST_SAFETY,
  "startup fresh /commands --all": STARTUP_COMMANDS_WITH_MODEL,
  "startup fresh /help all": STARTUP_COMMANDS_WITH_MODEL,
  "startup fresh /home": {
    now: ["/init           scan this project", "inspect scoped memory, stored conventions, provenance"],
    gone: ["· sandbox on", "learn this project", "learned conventions"]
  },
  "fresh /now --debug --json": MEMORY_ORGAN_PURPOSE,
  "ready /now --debug --json": MEMORY_ORGAN_PURPOSE,
  "fresh /today --debug --json": MEMORY_ORGAN_PURPOSE,
  "fresh /workflow m1 --json": M1_SETUP_SAFETY,
  "fresh /acceptance --json": M1_SETUP_SAFETY,
  "fresh /help release --json": PALETTE_INVENTORY_OME74,
  "fresh /help --release --json": PALETTE_INVENTORY_OME74,
  "fresh /help runbook --json": PALETTE_INVENTORY_OME74
};

/**
 * sha256 and length of each view's normalized text WITH OMEGA_MAINTAINER=1, by key "<surface> <state> <line>". The
 * rows {@link REWORDED_VIEWS} names were re-pinned after their wording changed; the others are as first pinned.
 */
const PINNED_WITH_MAINTAINER: Readonly<Record<string, string>> = {
  "line fresh /help release": "07fb3c6c57344780c1b5e490cd2d5b7108de7b429eced49f41432210796c3be2 4978",
  "line fresh /help --release": "07fb3c6c57344780c1b5e490cd2d5b7108de7b429eced49f41432210796c3be2 4978",
  "line fresh /help runbook": "07fb3c6c57344780c1b5e490cd2d5b7108de7b429eced49f41432210796c3be2 4978",
  "line fresh /now --debug": "10b558344b0c2603b8a55519a132302093c2920f25cb8dc517424166b589fffc 4850",
  // Ruling 713: accepted SOC-S1 (5cae754afb) says recommended, not default; every other byte remains pinned.
  "line ready /now --debug": "97de5d8d79e1c1ef1946500ec5a7d062eefa54f1be9fe35c13e11c40ed8f0778 4844",
  "line fresh /today --debug": "10b558344b0c2603b8a55519a132302093c2920f25cb8dc517424166b589fffc 4850",
  "line fresh /mcp list": "bc9506d87387115b2b7b0a5570797042c52b36166c028fc3a1d8a5b741f1ad13 419",
  "line fresh /setup progress": "26f7f747fb8024ed75bc952e97905b3d7b625e287c943efb9200414f88089879 4710",
  "line configured /setup progress": "a7905c76f53677531468f374860ec7a8f3c68ecada08e98642ff350407bf82de 5382",
  "line fresh /setup bootstrap": "5a2200064d873131072024ec7588ef655cd6555f75ace225e2b865bfd01b6113 2550",
  "line configured /setup": "42ff78072f289a29cd7c80e6c7418f80cb7a72e0b5e21c5eeabe7826c04b4912 1217",
  "line configured /setup status": "42ff78072f289a29cd7c80e6c7418f80cb7a72e0b5e21c5eeabe7826c04b4912 1217",
  "line fresh /onboarding progress": "26f7f747fb8024ed75bc952e97905b3d7b625e287c943efb9200414f88089879 4710",
  "line fresh /actions": "f6afaecf98e116d0d0a58e777bd5f8d8276f790e565569da0fe112cfc9cad2e4 2680",
  "line after-turn /actions": "a2805cd7c6a019d79f77d63eb6dc1994d0f724ce9c639bdfe62e0eaecfefc0ca 1866",
  "line after-turn /after-turn": "a2805cd7c6a019d79f77d63eb6dc1994d0f724ce9c639bdfe62e0eaecfefc0ca 1866",
  "line fresh /shortcuts": "f6afaecf98e116d0d0a58e777bd5f8d8276f790e565569da0fe112cfc9cad2e4 2680",
  "line fresh /context next": "57a28941fa4ee59f1aa73550c8b91701f604215dcc71572aa240a4eea17b804b 1580",
  "line fresh /context release": "4a27e5bb889b938e5e20935195f8dc21e3476fb892a9817c5e01eb9e5f3ca263 692",
  "line fresh /context m1": "4a27e5bb889b938e5e20935195f8dc21e3476fb892a9817c5e01eb9e5f3ca263 692",
  "line fresh /context progress": "57a28941fa4ee59f1aa73550c8b91701f604215dcc71572aa240a4eea17b804b 1580",
  "line fresh /context repair": "57a28941fa4ee59f1aa73550c8b91701f604215dcc71572aa240a4eea17b804b 1580",
  "line fresh /context todo": "57a28941fa4ee59f1aa73550c8b91701f604215dcc71572aa240a4eea17b804b 1580",
  "line fresh /handoff": "4227e6ad456281bb9b771645f267811f8ae8c81274b2a4130ba48b45f8870aa8 1666",
  "line after-turn /handoff": "54669d91146acd857cee52b041507555f92991a85dfc130b7b9ddd01e9d9496d 1710",
  "line fresh /handover": "4227e6ad456281bb9b771645f267811f8ae8c81274b2a4130ba48b45f8870aa8 1666",
  "line fresh /handoff next": "e32bc0471400f808ead0cce620698d0fad9e7c7b23ff0b378833e1bb3b05ac34 1697",
  "line fresh /handoff progress": "e32bc0471400f808ead0cce620698d0fad9e7c7b23ff0b378833e1bb3b05ac34 1697",
  "line after-turn /recap": "7069c3d837c44f81d4b1b4849f507827899f4f1374561cdace84e87055344a85 901",
  "line after-turn /summary": "7069c3d837c44f81d4b1b4849f507827899f4f1374561cdace84e87055344a85 901",
  "line fresh /workflow": "6a415740ccc31395f392d6b25b47bac80193752461ed49c85f5f201c4b96f56c 3199",
  "line fresh /workflow context-diff": "6a415740ccc31395f392d6b25b47bac80193752461ed49c85f5f201c4b96f56c 3199",
  "line fresh /recipe": "6a415740ccc31395f392d6b25b47bac80193752461ed49c85f5f201c4b96f56c 3199",
  "line fresh /workflows help": "65f8fe3e16a5a6f03c80bb8eaaafc91226df66ac10907f6d9900536300c31855 1196",
  "line fresh /workflows": "24ba4704969fb264c00d8654f918fd7f729e1fe08aa49e6ac20512a1a24118f3 190",
  "line fresh /verify": "ea129d23057a02053d608707cadcf73d5962bd540fcab26cb73f297498a99037 262",
  "line fresh /verify target": "5c8f825abb795788f4f73e773d8beaf9587e8b2c8be2e542d1a096ccd844071c 261",
  "line fresh /verify m1 release": "8649abb5770bcff1ed1dbd5c4497005c0406862a1fe8ef3679b064a521ffdc94 283",
  "line fresh /workflow m1": "452dbc2ac496605415f18f6a3451cddadfdd8067ad4a81bb8d55bf0462f6c801 11564",
  "line fresh /acceptance": "452dbc2ac496605415f18f6a3451cddadfdd8067ad4a81bb8d55bf0462f6c801 11564",
  "line fresh /first-task": "6a415740ccc31395f392d6b25b47bac80193752461ed49c85f5f201c4b96f56c 3199",
  "line edited /diff": "520bb6d00663373a141756a77be77a06d508c135873732ad175064bb6963f7ea 566",
  "line fresh /setup wizard": "c6136c46588cb468726859ab198f81f14d6bc851f2cce92e3e809fa00ca260a6 5569",
  "tui fresh /help release": "2818c53b91d5885c5fc9112872188be662c55365b702d4422a6526b009c5109a 4976",
  "tui fresh /now --debug": "34d11aa56e091ab64b541b65954c6934712ab89461e58efd36efc2ae80b654d8 4848",
  "tui fresh /mcp list": "39b49b2c88c37d5bea80b87c05d0b3ed3be3ab4ad13c2d6a5517d388ec288510 417",
  "tui fresh /setup progress": "0fbb25d87cacc1a7336b733743209196891b8884d7fa70a25d67dbc0e75b68c5 4708",
  "tui fresh /actions": "ecd3c78537658d009586754c56f9b4fb4e013155b3b673d82fbf0ae7838c4d1d 2678",
  "tui fresh /context next": "4888b25761337ba6cb0d84599368b330ae21c7a91852c9bbbdbe1f78f7d5f742 1578",
  "tui fresh /context release": "6df979084c98d3384ea40b13da5f64ec21017353940e979917ef9ccfa88b8f2f 690",
  "tui fresh /handoff": "b32474c2376b5354d064b0c32b639e8b7921d364cb69be85492b56d9e699149f 1664",
  "tui fresh /handoff next": "035a6b6a325ace724941c01efac95304583cd65b2ba4a9bef2fd8c8dbdc4c750 1695",
  "tui fresh /recap": "526bdfb6f089b31c3f2b1ebdcce151dd1b058a92e8b153c7de75484826a90525 858",
  "tui fresh /workflow context-diff": "1195de685fca2e8a1fd9c63bd24233e42bcaf5b5da4a44fad4d2bf6f886a61a7 3197",
  "tui fresh /workflows help": "55b04036d5bfc5f503de40fed22555c8612b29eeb7d12dbb71df5d91b151ee2c 1194",
  "tui fresh /workflows": "eb794c27154cb44bb0c49de0fadf33124582c0f97ad1760378a3b14c8ddb4da4 188",
  "tui fresh /verify": "b2081b9909b4e0887d283f924e6a7e93c352d4863b4d8814304f60e1f03bc97a 260",
  "tui fresh /workflow m1": "16fbfe1f17ad5f3bd0066fca3c6cbf0e7ab23d51fa072cb71afb5a99912cd3e7 11562",
  "tui fresh /acceptance": "16fbfe1f17ad5f3bd0066fca3c6cbf0e7ab23d51fa072cb71afb5a99912cd3e7 11562",
  "tui fresh /recipe": "1195de685fca2e8a1fd9c63bd24233e42bcaf5b5da4a44fad4d2bf6f886a61a7 3197",
  "tui fresh /recipe context-diff": "1195de685fca2e8a1fd9c63bd24233e42bcaf5b5da4a44fad4d2bf6f886a61a7 3197",
  "line fresh /help guide": "cfd7edfa416b473359c643cada6e7cc9360f70d348686126b0d237b2e8990c5f 7749",
  "line fresh /help cheatsheet": "cfd7edfa416b473359c643cada6e7cc9360f70d348686126b0d237b2e8990c5f 7749",
  "line fresh /cheatsheet": "cfd7edfa416b473359c643cada6e7cc9360f70d348686126b0d237b2e8990c5f 7749",
  "line fresh /quickstart --full": "cfd7edfa416b473359c643cada6e7cc9360f70d348686126b0d237b2e8990c5f 7749",
  "startup fresh /commands --all": "e52bb5fb005be18d3cb3cf13e48f82f73cf07bd033ae657ee17710b6926ff657 647",
  "startup fresh /help all": "e52bb5fb005be18d3cb3cf13e48f82f73cf07bd033ae657ee17710b6926ff657 647",
  "startup fresh /actions": "24196d296119ca95489ba109db99ebb9dfade8af78a20d2955d0c3a98e9a136a 2544",
  "startup fresh /home": "bc41f5734300455ad8663c81265934dc31269f4700b48288336e780f065c2379 8614"
};

/** The guide: every human spelling of it. */
const GUIDE_LINES = ["/help guide", "/help cheatsheet", "/cheatsheet", "/quickstart --full"] as const;
const READINESS_INTENT_WITH_PROOF = "read the local readiness strip, then jump to setup, context, work, release proof, or handoff";
const READINESS_INTENT_OFFERED = "read the local readiness strip, then jump to setup, context, work, or handoff";

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-maintainer-named-"));
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  process.env.HOME = path.join(root, "home");
  process.env.OMEGA_HOME = path.join(root, "omega-home");
  process.env.OMEGA_BRAIN_DIR = path.join(root, "brain");
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.OMEGA_CHAT_LIVE;
  // The pins include the workflow receipt line, which shows only under /verbose or OMEGA_DEBUG.
  process.env.OMEGA_DEBUG = "1";
  for (const dir of [process.env.HOME, process.env.OMEGA_BRAIN_DIR]) mkdirSync(dir, { recursive: true });
  mkdirSync(process.env.OMEGA_HOME, { recursive: true, mode: 0o700 });
  chmodSync(process.env.OMEGA_HOME, 0o700);
});

afterEach(async () => {
  setMaintainer(undefined);
  while (startedControllers.length > 0) {
    const { controller } = startedControllers.pop()!;
    if (controller.shutdown !== undefined) await controller.shutdown();
    else controller.stop();
  }
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

describe("(a) line mode: without OMEGA_MAINTAINER a view names no maintainer command; with it the view is unchanged", () => {
  it.each(LINE_MODE_VIEWS)("%s (%s)", async (line, state) => {
    setMaintainer(undefined);
    const unset = await lineModeView(line, state);
    expect(unset.text.trim().length, `${line} printed nothing`).toBeGreaterThan(0);
    expect(unset.calls, "a view is command-only").toBe(0);
    expect(maintainerNamed(unset.text), unset.text).toEqual([]);

    setMaintainer("1");
    const listed = await lineModeView(line, state);
    expect(listed.calls).toBe(0);
    if (line === "/now --debug" && state === "ready") {
      expect(listed.text).toContain("route the next complex task through the recommended elastic team");
      expect(listed.text).not.toContain("elastic society by default");
      expect(unset.text).toContain("route the next complex task through the recommended elastic team");
      expect(unset.text).not.toContain("elastic society by default");
    }
    expectPinned(PINNED_WITH_MAINTAINER, `line ${state} ${line}`, listed.text);
  }, 60_000);

  it("the post-turn footer a person reads after a turn names no maintainer command; with the variable it is TUI-B09's", async () => {
    const footerOf = (text: string): string | undefined => text.split("\n").map((entry) => entry.trim()).find((entry) => entry.startsWith("Next: /copy"));
    setMaintainer(undefined);
    const unset = await lineModeView("hello again", "after-turn", { isTty: true });
    expect(footerOf(unset.text)).toBe("Next: /copy | /last | /now | /diff | /test [command] | /handoff | /actions");
    setMaintainer("1");
    const listed = await lineModeView("hello again", "after-turn", { isTty: true });
    expect(footerOf(listed.text)).toBe("Next: /copy | /last | /now | /diff | /test [command] | /release checklist | /handoff | /actions");
  }, 60_000);
});

describe("(a) the views a session reaches after an edit, through the setup wizard, and once it is ready", () => {
  it("the recent-diff card (/diff after an edit) names /test as the verify step; with the variable it is TUI-B09's", async () => {
    const edited: LineModeOptions = {
      prelude: ["edit it"],
      provider: () => new EditingProvider(),
      confirm: async (request) => request.factor === "file_edit"
    };
    const card = (): string => formatRecentEditDiffs([{ path: "note.txt", before: "before\n", after: "after\n" }], false, false);
    setMaintainer(undefined);
    const unset = await lineModeView("/diff", "fresh", edited);
    expect(unset.calls, "a view is command-only").toBe(0);
    expect(unset.text).toContain("recent agent edits · 1");
    expect(unset.text).toContain("\n    verify   /test [command]\n");
    expect(maintainerNamed(unset.text), unset.text).toEqual([]);
    expect(card()).toContain("\n    verify   /test [command]\n");
    expect(maintainerNamed(card())).toEqual([]);

    setMaintainer("1");
    const listed = await lineModeView("/diff", "fresh", edited);
    expect(listed.calls).toBe(0);
    expect(listed.text).toContain("\n    verify   /test [command] -> /release checklist --json\n");
    expect(card()).toContain("\n    verify   /test [command] -> /release checklist --json\n");
    expectPinned(PINNED_WITH_MAINTAINER, "line edited /diff", listed.text);
  }, 60_000);

  it("the /setup wizard result names only offered acceptance steps and drops its release-seq line; with the variable it is TUI-B09's", async () => {
    setMaintainer(undefined);
    const unset = await lineModeView(answerSetupWizard, "fresh");
    expect(unset.calls, "the wizard is command-only").toBe(0);
    expect(unset.text).toContain("setup wizard: wrote project config");
    expect(unset.text).toContain("\n    accept       /workflow m1 --json | /acceptance --json\n");
    expect(unset.text).not.toMatch(/^ *release seq/m);
    expect(maintainerNamed(unset.text), unset.text).toEqual([]);

    setMaintainer("1");
    const listed = await lineModeView(answerSetupWizard, "fresh");
    expect(listed.calls).toBe(0);
    expect(listed.text).toContain("\n    accept       /readiness --json | /workflow m1 --json | /acceptance --json | /release --json\n");
    expect(listed.text).toContain(
      "\n    release seq  /release package --json -> releasePackage.finalSequence (omega-chat-m1-release-package-sequence/v0)\n"
    );
    expectPinned(PINNED_WITH_MAINTAINER, "line fresh /setup wizard", listed.text);
  }, 60_000);

  it("where the next step is a maintainer command, a ready /now --debug and a set-up /setup point at an offered one", async () => {
    setMaintainer(undefined);
    const now = await lineModeView("/now --debug", "ready");
    expect(now.text).toContain("\n    next     /actions --json\n");
    expect(now.text).toContain(" next=/actions --json | ");
    // The hint names the replacement once.
    expect(now.text).toContain("\n    hint     next /actions --json | /help now | /commands --json\n");
    const setup = await lineModeView("/setup", "configured");
    expect(setup.text).toContain("\n    copy command   /workflow m1\n");
    expect(setup.text).toContain("\n    next           /workflow m1   (or omega setup for credential onboarding)\n");

    setMaintainer("1");
    const listedNow = await lineModeView("/now --debug", "ready");
    expect(listedNow.text).toContain("\n    next     /release checklist --json\n");
    expect(listedNow.text).toContain(" next=/release checklist --json | ");
    expect(listedNow.text).toContain("\n    hint     next /release checklist --json | /components --json | /help now | /commands --json | /actions --json\n");
    const listedSetup = await lineModeView("/setup", "configured");
    expect(listedSetup.text).toContain("\n    copy command   /readiness\n");
    expect(listedSetup.text).toContain("\n    next           /readiness   (or omega setup for credential onboarding)\n");
  }, 60_000);

  it("an undecided set-up project runs reduced: its own setup stays out, so `/setup` and a pinned `/now --debug` point at first-run setup", async () => {
    setMaintainer(undefined);
    const undecided: LineModeOptions = { trusted: false };
    const setup = await lineModeView("/setup", "configured", undecided);
    expect(setup.calls, "a view is command-only").toBe(0);
    expect(setup.text).toContain("\n    status         needs-setup\n");
    expect(setup.text).toContain("\n    • projectConfig  not run\n");
    expect(setup.text).toContain("\n    next           /setup bootstrap --write --yes   (or omega setup for credential onboarding)\n");
    expect(setup.text).not.toContain("/workflow m1");
    expect(maintainerNamed(setup.text), setup.text).toEqual([]);
    const pinned = await lineModeView("/now --debug", "ready", undecided);
    expect(pinned.calls, "a view is command-only").toBe(0);
    expect(pinned.text).toContain("\n    next     /onboarding --json\n");
    expect(pinned.text).toContain(" | setup=not-configured | context=1 | ");
    expect(pinned.text).not.toContain("\n    next     /actions --json\n");
    expect(maintainerNamed(pinned.text), pinned.text).toEqual([]);
  }, 60_000);
});

/** The startup screen's views that list commands (a backend with no credential opens it). */
const STARTUP_VIEWS: readonly string[] = ["/commands --all", "/help all", "/actions", "/home"];

describe("(a) the startup screen: its command list names no maintainer command without the variable", () => {
  it.each(STARTUP_VIEWS.map((line) => [line] as const))("%s", async (line) => {
    setMaintainer(undefined);
    const unset = await startupView(line);
    expect(unset.trim().length, `${line} printed nothing`).toBeGreaterThan(0);
    expect(maintainerNamed(unset), unset).toEqual([]);

    setMaintainer("1");
    const listed = await startupView(line);
    expectPinned(PINNED_WITH_MAINTAINER, `startup fresh ${line}`, listed);
  }, 60_000);
});

describe("(a) full screen: the same views through the live controller", () => {
  it.each(FULL_SCREEN_VIEWS.map((line) => [line] as const))("%s", async (line) => {
    setMaintainer(undefined);
    const unset = await fullScreenView(line);
    expect(unset.action).toMatch(/^passthrough /);
    expect(unset.text.trim().length, `${line} printed nothing`).toBeGreaterThan(0);
    expect(maintainerNamed(unset.text), unset.text).toEqual([]);

    setMaintainer("1");
    const listed = await fullScreenView(line);
    expectPinned(PINNED_WITH_MAINTAINER, `tui fresh ${line}`, listed.text);
  }, 60_000);

  it("/workflow in the full-screen terminal is its own routing card; the guide it is in line mode runs there as /recipe", async () => {
    // The full-screen composer answers /workflow itself (the routing card, tui/slash.ts), so the line-mode guide's
    // view is reached as /recipe, which the controller runs like any other line.
    expect(resolveTuiSlash("/workflow")).toEqual({ kind: "workflowMode" });
    for (const line of ["/recipe", "/recipe context-diff"]) {
      setMaintainer(undefined);
      const unset = await fullScreenView(line);
      expect(unset.action).toBe(`passthrough ${line}`);
      expect(maintainerNamed(unset.text), unset.text).toEqual([]);
      setMaintainer("1");
      const listed = await fullScreenView(line);
      expectPinned(PINNED_WITH_MAINTAINER, `tui fresh ${line}`, listed.text);
    }
  }, 60_000);
});

describe("(c) the guide's Current Readiness intent", () => {
  it("without the variable it names only steps the user can run; with it, it keeps the release-proof pointer", async () => {
    for (const line of GUIDE_LINES) {
      setMaintainer(undefined);
      const unset = await lineModeView(line, "fresh");
      expect(unset.text, line).toContain(READINESS_INTENT_OFFERED);
      expect(unset.text, line).not.toContain("release proof");
      expect(maintainerNamed(unset.text), line).toEqual([]);
      setMaintainer("1");
      const listed = await lineModeView(line, "fresh");
      expect(listed.text, line).toContain(READINESS_INTENT_WITH_PROOF);
      expectPinned(PINNED_WITH_MAINTAINER, `line fresh ${line}`, listed.text);
    }
  }, 120_000);

  it("the compact command home reads the same Current Readiness intent in each setting", () => {
    setMaintainer(undefined);
    const unset = renderCommandPalette([]);
    expect(unset).toContain(`Current Readiness: ${READINESS_INTENT_OFFERED}`);
    // (/verify's own safety line says it runs no "release proof commands"; that is not a pointer.)
    expect(unset).not.toContain(READINESS_INTENT_WITH_PROOF);
    setMaintainer("1");
    expect(renderCommandPalette([])).toContain(`Current Readiness: ${READINESS_INTENT_WITH_PROOF}`);
  });

  it("the /help guide --json record (release-v1) is byte-identical in both settings and keeps the pointer", async () => {
    const records: string[] = [];
    for (const variant of [undefined, "1"] as const) {
      setMaintainer(variant);
      const view = await lineModeView("/help guide --json", "fresh");
      const parsed = jsonLines(view.text);
      expect(parsed).toHaveLength(1);
      records.push(JSON.stringify(parsed[0]));
    }
    expect(records[0]).toBe(records[1]);
    expect(records[0]).toContain(READINESS_INTENT_WITH_PROOF);
    expectPinned({ "/help guide --json": PINNED_GUIDE_JSON }, "/help guide --json", records[0]!);
  }, 60_000);
});

/** `/help guide --json` at 2c4c5af9f0 (OT-FIX-TUI-1-d pins the same record: 97ac0662... 27463). */
const PINNED_GUIDE_JSON = "97ac0662feef373acec68f44b4a20f032e3613acc76e052d5faa2a17a0cdf0b7 27463";

/**
 * The `--json` form of every line-mode view above, by key "<state> <line> --json"; the rows {@link REWORDED_VIEWS}
 * names were re-pinned after their wording changed.
 */
const PINNED_JSON_RECORDS: Readonly<Record<string, string>> = {
  "fresh /help release --json": "c0a2a08c9928f5588f89438d72fbe4ef72ba95f9a43fee11f3e14b8a05c6445a 18242",
  "fresh /help --release --json": "c0a2a08c9928f5588f89438d72fbe4ef72ba95f9a43fee11f3e14b8a05c6445a 18242",
  "fresh /help runbook --json": "c0a2a08c9928f5588f89438d72fbe4ef72ba95f9a43fee11f3e14b8a05c6445a 18242",
  "fresh /now --debug --json": "088042238e3b76fb3f0b1a4f7ef666cbd4378f3bcc0b0a81c9cfb06f073cb1ad 33099",
  "ready /now --debug --json": "606a8bf8cd5c656d7ea2aa8b6cd8a54827e01af6303d0f3c5faa2f98e31c92bb 33118",
  "fresh /today --debug --json": "7e645906c4ab7af8b3c40fcf4d1e7bd8ae5499fed24206af4dcb4d9b8f4c3436 33103",
  "fresh /mcp list --json": "2444b26a8073bd69a76236cc9bde58cad8f435afb8c4cfe5aba496374eb6f3ce 1294",
  "fresh /setup progress --json": "16424259211600a9680c1ecb587b75aca29f1482ec8847721bb5e4824e5a41ea 96616",
  "configured /setup progress --json": "8c125ef20e15a9a3ebeb0ffb475232d4aa7e75c958ab8c47c29f32e9feb51c32 96974",
  "fresh /setup bootstrap --json": "3f59888822247c9f1ee5e0a41eff4218be57136e4167ba6b950f0d1c2b198063 13141",
  "configured /setup --json": "560b7064da5d11a484ef79a2b1bb60fb8ba66750eb1bcedc5ee39c3a8cebb5a8 22275",
  "configured /setup status --json": "560b7064da5d11a484ef79a2b1bb60fb8ba66750eb1bcedc5ee39c3a8cebb5a8 22275",
  "fresh /onboarding progress --json": "16424259211600a9680c1ecb587b75aca29f1482ec8847721bb5e4824e5a41ea 96616",
  "fresh /actions --json": "8bcda3cc4f236e212126b9b5b182ce85ba5a4753e5a28347bb01378eb8b464c0 22664",
  "after-turn /actions --json": "8e4de98de6da4b0da9fa8b0473f2172cff48c1c1f779df97c93542c97bdcfc85 21295",
  "after-turn /after-turn --json": "f0cb8bf07ea0cc6eb51d05595e579a7338f0c9b9eda8575c0ae08e14cb8ac534 21298",
  "fresh /shortcuts --json": "c61ef139d3b1724772a40d20e48895011c515a63b03199e9debf312585c363db 22666",
  "fresh /context next --json": "7d01c6e1521839ec74f4867051d58b96d058ae92b845de6b7dfcd4e670bd6321 9071",
  "fresh /context release --json": "33e9334cfa35fc69219d393d8bc4107ee72d2d974a8e1834a86bae84fb2cb44a 1441",
  "fresh /context m1 --json": "33e9334cfa35fc69219d393d8bc4107ee72d2d974a8e1834a86bae84fb2cb44a 1441",
  "fresh /context progress --json": "7d01c6e1521839ec74f4867051d58b96d058ae92b845de6b7dfcd4e670bd6321 9071",
  "fresh /context repair --json": "7d01c6e1521839ec74f4867051d58b96d058ae92b845de6b7dfcd4e670bd6321 9071",
  "fresh /context todo --json": "7d01c6e1521839ec74f4867051d58b96d058ae92b845de6b7dfcd4e670bd6321 9071",
  "fresh /handoff --json": "7c4db996a6429da6b66acc4d7b5e4452a6536c40ace2fbf06b54a359916bb738 9334",
  "after-turn /handoff --json": "43692b080ccdfe030b236ac79e927c974da1f51debb33ec44f32eae8c085bcc8 9728",
  "fresh /handover --json": "7c4db996a6429da6b66acc4d7b5e4452a6536c40ace2fbf06b54a359916bb738 9334",
  "fresh /handoff next --json": "918c9db8316b25c0d7fbd3853b96be502d1011e1d997434c85c99176af44917a 11642",
  "fresh /handoff progress --json": "918c9db8316b25c0d7fbd3853b96be502d1011e1d997434c85c99176af44917a 11642",
  "after-turn /recap --json": "c3396606be67de900643c2b45a87070a2724786c090ae0064263838b194118f1 3116",
  "after-turn /summary --json": "c3396606be67de900643c2b45a87070a2724786c090ae0064263838b194118f1 3116",
  "fresh /workflow --json": "f40c9de651ee85cca987c283aef6f1ba1f8f0bf696813fbacc3e217244e3f0f1 3320",
  "fresh /workflow context-diff --json": "f40c9de651ee85cca987c283aef6f1ba1f8f0bf696813fbacc3e217244e3f0f1 3320",
  "fresh /recipe --json": "f40c9de651ee85cca987c283aef6f1ba1f8f0bf696813fbacc3e217244e3f0f1 3320",
  "fresh /workflows --json": "846bde8f7ccd59ef4117316af66e45d2f9b2cbd0daf02479c0d15670a6ffa3da 4945",
  "fresh /workflows help --json": "846bde8f7ccd59ef4117316af66e45d2f9b2cbd0daf02479c0d15670a6ffa3da 4945",
  "fresh /verify --json": "28cce4ed340fb27fffadb27b4abc9289d53beb1437e0a34e85c3f87dc8c1389d 1432",
  "fresh /verify target --json": "d411bf22f7591e3adb3a597c3d3e707c5491740270d60cd88c538951420285db 1446",
  "fresh /verify m1 release --json": "8419933b537dd47216fd05d4e55571abdce53ee9e082c1e0bbad3fcaa7e8f972 2988",
  "fresh /workflow m1 --json": "a0769ab7f8f2b0792fa04bcbee7437e84311171e070100c3d139b49a17008f93 27421",
  "fresh /acceptance --json": "a0769ab7f8f2b0792fa04bcbee7437e84311171e070100c3d139b49a17008f93 27421",
  "fresh /first-task --json": "f40c9de651ee85cca987c283aef6f1ba1f8f0bf696813fbacc3e217244e3f0f1 3320"
};

describe("NOT CHANGED: each view's --json record is byte-identical with and without the variable", () => {
  it.each(LINE_MODE_VIEWS)("%s --json (%s)", async (line, state) => {
    const records: string[] = [];
    for (const variant of [undefined, "1"] as const) {
      setMaintainer(variant);
      const view = await lineModeView(`${line} --json`, state);
      const parsed = jsonLines(view.text);
      expect(parsed.length, view.text).toBeGreaterThan(0);
      records.push(parsed.map((record) => JSON.stringify(record)).join("\n"));
    }
    expect(records[0]).toBe(records[1]);
    if ((line === "/now --debug" && (state === "fresh" || state === "ready")) || (line === "/today --debug" && state === "fresh")) {
      expect(records[0]).toContain("choose the recommended elastic team, a direct answer, the full Omega task tree, or fixed society execution, and inspect the last route receipt");
      expect(records[0]).not.toContain("elastic society by default");
      if (state === "ready") expect(records[0]).toContain("route the next complex task through the recommended elastic team");
    }
    expectPinned(PINNED_JSON_RECORDS, `${state} ${line} --json`, records[0]!);
  }, 60_000);
});
