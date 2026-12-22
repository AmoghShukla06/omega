/**
 * Honesty fortress P0 — palette verbs must match the wire.
 * A summary that looks live while the command is a receipt is a lie.
 * `/yolo` must never advertise turning confirmations off, and must never grant full-access.
 * TUI-B09 (X19; lead ruling 147): a command that does nothing is not offered at all. `/yolo`, `/enable`, `/disable`,
 * `/heapdump`, `/image` and `/upgrade` left the palette; typed, each still reaches the backend and answers with one
 * line naming the real way. `/voice` is now a discoverable setup path for web microphone input and terminal dictation.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentSpec, Message, RunOutput, ToolDefinition } from "@omega/core";
import { describe, expect, it } from "vitest";
import { CHAT_COMMAND_PALETTE } from "../command-palette.js";
import { formatRetiredChatCommandLine } from "../command-retirement.js";
import { createTeamSlashCommands } from "../team-surface.js";
import { allSlashCommandEntries, resolveTuiSlash, routeChatSubmit, type TuiSubmitHandlers } from "./slash.js";
import { slashDiscoverySuggestions } from "./slash-discovery.js";
import { resolveTuiPermissionModeTarget } from "./permission-mode-target.js";
import {
  themeGlossIsHonest,
  TUI_SKIN_OPERATOR_GLOSSES,
  TUI_THEME_OPERATOR_GLOSSES
} from "./theme-operator-copy.js";

function paletteSummary(token: string): string {
  const row = CHAT_COMMAND_PALETTE.find(([name]) => name === token);
  expect(row, `${token} must stay in the palette so the operator can find the honest receipt`).toBeDefined();
  return row![1];
}

function spyHandlers(): TuiSubmitHandlers & { calls: Record<string, unknown[]> } {
  const calls: Record<string, unknown[]> = {};
  const mk = (k: string) => (...a: unknown[]) => {
    calls[k] = a;
  };
  return {
    calls,
    help: mk("help"),
    modelPicker: mk("modelPicker") as (q?: string) => void,
    onboarding: mk("onboarding"),
    clear: mk("clear"),
    exit: mk("exit"),
    interrupt: mk("interrupt"),
    verbosity: mk("verbosity") as (m: "toggle" | "compact" | "verbose") => void,
    sessions: mk("sessions"),
    continueTurn: mk("continueTurn"),
    theme: mk("theme") as (n?: string) => void,
    skin: mk("skin") as (n?: string) => void,
    indicator: mk("indicator") as (n?: string) => void,
    keys: mk("keys"),
    workflowMode: mk("workflowMode") as (m?: "auto" | "direct" | "organism" | "society" | "elastic") => void,
    societyMode: mk("societyMode") as (m: "toggle" | "on" | "off" | "auto" | "elastic") => void,
    talk: mk("talk") as (t?: string) => void,
    processes: mk("processes"),
    memory: mk("memory"),
    memorySearch: mk("memorySearch") as (q?: string) => void,
    remember: mk("remember") as (f: string) => void,
    forget: mk("forget") as (q?: string) => void,
    correction: mk("correction") as (c: "/correct" | "/learn", p?: string) => void,
    skills: mk("skills"),
    societyConfig: mk("societyConfig") as (v?: "depth" | "agents", n?: number) => void,
    overview: mk("overview"),
    mode: mk("mode") as (t?: string) => void,
    browserMode: mk("browserMode") as (t?: "auto" | "approve" | "status" | "toggle") => void,
    login: mk("login"),
    mcpAdd: mk("mcpAdd") as (a: readonly string[]) => void,
    mcpReconnect: mk("mcpReconnect") as (t: string | undefined) => void,
    mcpKey: mk("mcpKey") as (e: string) => void,
    schedule: mk("schedule") as (a: readonly string[]) => void,
    importConfig: mk("importConfig") as (t?: string) => void,
    diff: mk("diff") as (a: readonly string[]) => void,
    undo: mk("undo"),
    redo: mk("redo"),
    backendSlash: mk("backendSlash") as (c: string) => void,
    task: mk("task") as (t: string) => void
  };
}

/** A retired command: offered nowhere, and typed, it reaches the backend, whose one line says the truth. */
async function retiredOnly(token: string, lie: RegExp, truth: RegExp): Promise<void> {
  expect(CHAT_COMMAND_PALETTE.find(([name]) => name === token), `${token} is still in the palette`).toBeUndefined();
  expect((await allSlashCommandEntries()).find((entry) => entry.name === token), `${token} is still in the menu`).toBeUndefined();
  const line = formatRetiredChatCommandLine(token) ?? "";
  expect(line, `${token} still looks live: ${line}`).not.toMatch(lie);
  expect(line, `${token} missing honest copy: ${line}`).toMatch(truth);
  expect(line.split("\n")).toHaveLength(2);
  expect(resolveTuiSlash(token)).toEqual({ kind: "passthrough", text: token });
  const h = spyHandlers();
  expect(routeChatSubmit(token, h)).toBe("passthrough");
  expect(h.calls.backendSlash).toEqual([token]);
}

describe("HF-P0 palette honesty", () => {
  it("HF-P0-02 /yolo is not offered — typed, it names the real bypass: /mode full-access or launch --yolo", async () => {
    await retiredOnly("/yolo", /turn off safety confirmations/i, /^ {2}\/yolo → \/mode full-access lets Omega act without asking/);
    const line = formatRetiredChatCommandLine("/yolo")!;
    expect(line).toContain("--yolo");
    expect(line).toContain("/mode full-access");
    expect(resolveTuiSlash("/yolo")).toEqual({ kind: "passthrough", text: "/yolo" });
    const h = spyHandlers();
    expect(routeChatSubmit("/yolo", h)).toBe("passthrough");
    expect(h.calls.backendSlash).toEqual(["/yolo"]);
    expect(h.calls.mode).toBeUndefined();
    expect(resolveTuiPermissionModeTarget("yolo")).toEqual({ kind: "refuse-hidden-full-access", token: "yolo" });
    expect(resolveTuiPermissionModeTarget("full-access")).toEqual({ kind: "set", mode: "full-access" });
  });

  it("HF-P0-03 /enable /disable are not offered, and do not claim to flip a flag", async () => {
    await retiredOnly("/enable", /turn a feature flag on/i, /there are no feature flags to switch in chat/);
    await retiredOnly("/disable", /turn a feature flag off/i, /there are no feature flags to switch in chat/);
  });

  it("HF-P0-04 /heapdump is not offered, and dumps no process memory", async () => {
    await retiredOnly("/heapdump", /write a heap snapshot/i, /heap dumps are not taken from chat/);
  });

  it("HF-P0-05 /image is not offered, and attaches no image", async () => {
    await retiredOnly("/image", /→ attach an image/i, /use @<path>.*Ctrl\+V/);
  });

  it("HF-P0-06 /cd is offered because it moves the chat, and it says it asks for trust there", async () => {
    const row = CHAT_COMMAND_PALETTE.find(([name]) => name === "/cd");
    expect(row?.[1]).toMatch(/asks for trust there and keeps the history/);
    expect((await allSlashCommandEntries()).find((entry) => entry.name === "/cd")).toBeDefined();
    expect(formatRetiredChatCommandLine("/cd")).toBeUndefined();
    expect(resolveTuiSlash("/cd ../next")).toEqual({ kind: "passthrough", text: "/cd ../next" });
  });

  it("HF-P0-07 /voice is discoverable and names the supported input paths", async () => {
    const summary = paletteSummary("/voice");
    expect(summary).toMatch(/voice prompt/i);
    expect(summary).toContain("OMEGA_SPEECH_BASE_URL");
    expect((await allSlashCommandEntries()).find((entry) => entry.name === "/voice")).toBeDefined();
    expect(formatRetiredChatCommandLine("/voice")).toBeUndefined();
    expect(resolveTuiSlash("/voice")).toEqual({ kind: "passthrough", text: "/voice" });
  });

  it("HF-P0-08 /upgrade is not offered, and opens no billing", async () => {
    await retiredOnly("/upgrade", /account upgrade options/i, /billing is not in chat/);
  });

  it("HF-P0-09 /society form is proposal-only (executed: false)", async () => {
    const summary = paletteSummary("/society");
    expect(summary.toLowerCase()).not.toMatch(/form and manage/);
    expect(summary).toContain("form does not launch");
    expect(summary).toContain("/society-mode");
    expect(resolveTuiSlash("/society")).toEqual({ kind: "passthrough", text: "/society" });
    expect(resolveTuiSlash("/society-mode")).toEqual({ kind: "societyMode", mode: "toggle" });

    const buffer: string[] = [];
    const commands = createTeamSlashCommands({
      io: { stdout: { write(value: string): boolean { buffer.push(value); return true; } } },
      json: true,
      workspaceRoot: "/fixture/workspace",
      mainAgentId: "omega-chat",
      tools: [{ name: "delegate_to_society" } as unknown as ToolDefinition],
      mcpToolNames: new Set<string>(),
      getModel: () => "fixture-capture",
      getBackgroundTasks: () => [],
      getAgentSpec: () => ({ id: "omega-chat", name: "Omega Chat", model: "fixture-capture", instructions: "", tools: [] }) as AgentSpec,
      getHistory: () => [],
      runSubAgent: async (): Promise<RunOutput> => ({ content: "should-not-run" }) as unknown as RunOutput,
      persistTranscript: async (_history: Message[]) => undefined
    });
    await commands.roster.find((c) => c.name === "/society")!.run("/society form --json", undefined);
    const form = buffer
      .join("")
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as { societyForm?: { executed?: boolean; sideEffects?: { launchesAgents?: boolean } } })
      .find((line) => line.societyForm !== undefined)?.societyForm;
    expect(form).toMatchObject({ executed: false, sideEffects: { launchesAgents: false } });
  });

  it("does not advertise an ask-user picker that is not shipped", async () => {
    const entries = await allSlashCommandEntries();
    for (const entry of entries) {
      const blob = `${entry.name} ${entry.summary}`.toLowerCase();
      expect(blob, `${entry.name} looks like a fake ask-user verb`).not.toMatch(/ask-user|askuserquestion/);
    }
    expect(CHAT_COMMAND_PALETTE.some(([name]) => name === "/ask-user")).toBe(false);
  });

  it("merged slash-menu entries keep the honest summaries", async () => {
    const entries = await allSlashCommandEntries();
    const byName = new Map(entries.map((entry) => [entry.name, entry.summary]));
    expect(byName.get("/society")).toContain("form does not launch");
    // TUI-B09: the dead ends are not merged into the menu at all.
    expect(byName.get("/yolo")).toBeUndefined();
    expect(byName.get("/image")).toBeUndefined();
    expect(byName.get("/enable")).toBeUndefined();
  });
});

const TUI_DIR = path.dirname(fileURLToPath(import.meta.url));

function readTuiSource(file: string): string {
  return readFileSync(path.join(TUI_DIR, file), "utf8");
}

/** The object literal App.tsx hands to `routeChatSubmit`, extracted by brace matching. */
function appSubmitHandlerBlock(): string {
  const source = readTuiSource("App.tsx");
  const start = source.indexOf("routeChatSubmit(line, {");
  expect(start, "App.tsx must route submits through routeChatSubmit").toBeGreaterThan(-1);
  let depth = 0;
  for (let index = source.indexOf("{", start); index < source.length; index += 1) {
    const char = source[index];
    if (char === "{") depth += 1;
    if (char === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error("unbalanced routeChatSubmit handler object in App.tsx");
}

/**
 * X-7 — A COMMAND MAY NOT SILENTLY NO-OP BECAUSE ITS HANDLER IS OPTIONAL.
 *
 * `routeChatSubmit` calls several handlers through `?.` / `??`, so a host that omits one routes the
 * command, reports the action kind, and does absolutely nothing — no effect and no message, which is
 * the palette-lie class arriving through the type system instead of the copy. The shipping App wires
 * every one of them; nothing pinned that, so the next optional handler could ship unwired and silent.
 *
 * The pin reads the optional names out of the router itself, so a handler added later is covered
 * without editing this test.
 */
describe("X-7 optional handlers are all wired (no silent no-op)", () => {
  it("every optionally-called submit handler is supplied by App.tsx", () => {
    const router = readTuiSource("slash.ts");
    const optional = new Set<string>([
      ...[...router.matchAll(/handlers\.([A-Za-z]+)\?\./g)].map((match) => match[1]!),
      ...[...router.matchAll(/handlers\.([A-Za-z]+)\s*\?\?/g)].map((match) => match[1]!)
    ]);
    expect(optional.size, "the router must still call some handlers optionally").toBeGreaterThan(0);
    const block = appSubmitHandlerBlock();
    for (const name of optional) {
      expect(block, `${name} is optional in routeChatSubmit but App.tsx never supplies it — /${name} would route and do nothing`)
        .toMatch(new RegExp(`\\b${name}\\s*:`));
    }
  });
});

/**
 * X-7 — `--json` IS A RECEIPT FLAG, NEVER A VALUE.
 *
 * Measured against the live slash registry (`dispatchBackendSlashCommand`, echo backend, isolated HOME):
 * every TUI-native command that takes a value used to swallow a bare `--json` as that value. Three of
 * them MUTATED STATE from what reads like a read-only flag.
 */
describe("X-7 --json is a receipt flag, never a value", () => {
  it("never lands in a value slot on a native command", () => {
    // Was: `{ kind: "talk", target: "--json" }` — addressed a solver literally named "--json".
    expect(resolveTuiSlash("/talk --json")).toEqual({ kind: "talk" });
    // Was: `{ kind: "modelPicker", query: "--json" }` — picker pre-filtered by an impossible model name.
    expect(resolveTuiSlash("/model --json")).toEqual({ kind: "passthrough", text: "/model --json" });
    // Was: `{ kind: "skin", name: "--json" }` / `{ kind: "indicator", name: "--json" }`.
    expect(resolveTuiSlash("/skin --json")).toEqual({ kind: "skin" });
    expect(resolveTuiSlash("/indicator --json")).toEqual({ kind: "indicator" });
    expect(resolveTuiSlash("/motion --json")).toEqual({ kind: "motion" });
    // Was: `{ kind: "import", tool: "--json" }` — ran a world import of "--json".
    expect(resolveTuiSlash("/import --json")).toEqual({ kind: "import" });
    expect(resolveTuiSlash("/schedule --json")).toEqual({ kind: "schedule", argv: [] });
    expect(resolveTuiSlash("/society-config --json")).toEqual({ kind: "societyConfig" });
    // A real argument is still a real argument; only the receipt flag is stripped.
    expect(resolveTuiSlash("/talk researcher --json")).toEqual({ kind: "talk", target: "researcher" });
    expect(resolveTuiSlash("/skin neon --json")).toEqual({ kind: "skin", name: "neon" });
    expect(resolveTuiSlash("/diff --staged")).toEqual({ kind: "diff", argv: ["--staged"] });
    // `/remember` and `/forget` already treated it as a flag — that behavior is unchanged.
    expect(resolveTuiSlash("/remember --json")).toEqual({ kind: "memory" });
    expect(resolveTuiSlash("/forget --json")).toEqual({ kind: "forget" });
  });

  it("routes to a backend JSON receipt only when the backend owns the SAME state", () => {
    // Each was dispatched through the live registry to confirm the receipt exists, and each describes
    // state the chat session shares (project memory, the git worktree, operatorState.permissionMode).
    for (const [line, backend] of [
      ["/memory --json", "/memory --json"],
      ["/memories --json", "/memories --json"],
      ["/recall --json", "/recall --json"],
      ["/diff --json", "/diff --json"],
      ["/mode --json", "/mode --json"],
      // The TUI's `/workflow` is the routing control; the backend `/workflow` is a recipe guide. The
      // routing receipt is `/route` (sweep flow f0027: `/workflow --json` printed a workflowGuide).
      ["/workflow --json", "/route --json"]
    ] as const) {
      expect(resolveTuiSlash(line), line).toEqual({ kind: "passthrough", text: backend });
    }
    // A receipt about the WRONG copy of the state is a worse lie than a dropped flag: the App keeps
    // theme/vim/keymap in React + preferences and never tells operatorState, and the TUI reverts from
    // the controller's own undoStack. These must stay native — see TUI_NATIVE_JSON_RECEIPT_BACKEND.
    for (const line of ["/theme --json", "/vim --json", "/keymap --json", "/undo --json", "/redo --json", "/skills --json"]) {
      expect(resolveTuiSlash(line).kind, `${line} must not be answered from a different store`).not.toBe("passthrough");
    }
  });

  it.each(["/browser --json", "  /BROWSER   --JSON  "])("DX9-FH01 passes %s to the JSON backend without changing autonomy", (line) => {
    // Native status invokes `/browser` without flags; JSON must bypass that handler.
    expect(resolveTuiSlash(line)).toEqual({ kind: "passthrough", text: "/browser --json" });
    const handlers = spyHandlers();
    expect(routeChatSubmit(line, handlers)).toBe("passthrough");
    expect(handlers.calls.backendSlash).toEqual(["/browser --json"]);
    expect(handlers.calls.browserMode).toBeUndefined();
    expect(handlers.calls.task).toBeUndefined();
  });

  it("keeps browser status, explicit autonomy changes and takeover verbs on their existing routes", () => {
    for (const line of ["/browser", "/browser status"]) {
      expect(resolveTuiSlash(line)).toEqual({ kind: "browserMode", target: "status" });
    }
    for (const target of ["auto", "approve", "toggle"] as const) {
      expect(resolveTuiSlash(`/browser ${target}`)).toEqual({ kind: "browserMode", target });
      expect(resolveTuiSlash(`/browser ${target} --json`)).toEqual({ kind: "browserMode", target });
    }
    for (const verb of ["take", "give", "close"]) {
      for (const suffix of ["", " --json"]) {
        const text = `/browser ${verb}${suffix}`;
        expect(resolveTuiSlash(text)).toEqual({ kind: "passthrough", text });
      }
    }
  });
});

/**
 * X-7 — A COMMAND THAT CANNOT RUN MUST STILL SAY WHAT YOU MEANT.
 *
 * The did-you-mean card is the only place the TUI gets to answer an unrunnable command, and it was
 * measurably silent: over 709 one-edit typos of 46 real commands, the scorer returned NOTHING for 29
 * of them (every one an adjacent transposition of a short command) and put the right command first
 * 51.9% of the time. Damerau distance plus identity-over-label ranking took that to 0 silent / 95.5%.
 */
describe("X-7 typo recovery never leaves the card blank", () => {
  function typos(token: string): readonly string[] {
    const body = token.slice(1);
    const out = new Set<string>();
    for (let index = 0; index < body.length; index += 1) {
      out.add(`/${body.slice(0, index)}${body.slice(index + 1)}`);
      out.add(`/${body.slice(0, index)}${body[index]}${body[index]}${body.slice(index + 1)}`);
      if (index + 1 < body.length) {
        out.add(`/${body.slice(0, index)}${body[index + 1]}${body[index]}${body.slice(index + 2)}`);
      }
    }
    out.delete(token);
    return [...out];
  }

  const TARGETS = [
    "/help", "/new", "/resume", "/model", "/login", "/add", "/diff", "/undo", "/agents", "/connect",
    "/memory", "/settings", "/stop", "/exit", "/status", "/sessions", "/clear", "/compact", "/review",
    "/code", "/run", "/test", "/redo", "/tasks", "/background", "/workflow", "/mcp", "/tools", "/skills",
    "/mode", "/permissions", "/theme", "/onboard", "/quickstart", "/history", "/export", "/doctor",
    "/plugins", "/society", "/effort", "/remember", "/forget", "/keys", "/vim", "/motion", "/browser"
  ] as const;

  it("named regressions: a transposed short command is never answered with silence", async () => {
    // Every one of these returned ZERO suggestions before Damerau distance landed.
    const all = await allSlashCommandEntries();
    const entries = all.filter((entry) => entry.isAlias !== true); // the real card hides alias stubs
    for (const [typed, intended] of [
      ["/hlep", "/help"], ["/ehlp", "/help"], ["/hepl", "/help"], ["/nwe", "/new"], ["/dad", "/add"],
      ["/idff", "/diff"], ["/nudo", "/undo"], ["/sotp", "/stop"], ["/eixt", "/exit"], ["/cdoe", "/code"],
      ["/rnu", "/run"], ["/erdo", "/redo"], ["/cmp", "/mcp"], ["/kyes", "/keys"], ["/ivm", "/vim"]
    ] as const) {
      const names = slashDiscoverySuggestions(typed, entries, 3).map((entry) => entry.name);
      expect(names, `${typed} must suggest something`).not.toEqual([]);
      expect(names[0], `${typed} should lead with ${intended}, got ${names.join(", ")}`).toBe(intended);
    }
  });

  it("a command name outranks a category label with the same spelling", async () => {
    const all = await allSlashCommandEntries();
    const entries = all.filter((entry) => entry.isAlias !== true);
    // `/diff` `/undo` `/review` all carry the label "Workflow and Code", and `/new` the category
    // "session" — those labels used to beat the commands the user was actually spelling.
    expect(slashDiscoverySuggestions("/sesions", entries, 3).map((entry) => entry.name)[0]).toBe("/sessions");
    expect(slashDiscoverySuggestions("/worflow", entries, 3).map((entry) => entry.name)[0]).toBe("/workflow");
    expect(slashDiscoverySuggestions("/cdoe", entries, 3).map((entry) => entry.name)[0]).toBe("/code");
    // Intent words with no name match still route semantically — that path must not be lost.
    expect(slashDiscoverySuggestions("/watsapp", entries, 3).length).toBeGreaterThan(0);
  });

  it("no one-edit typo of a real command returns an empty did-you-mean", async () => {
    const all = await allSlashCommandEntries();
    const entries = all.filter((entry) => entry.isAlias !== true);
    const known = new Set(all.map((entry) => entry.name));
    const blank: string[] = [];
    let tested = 0;
    let leading = 0;
    for (const target of TARGETS) {
      for (const typed of typos(target)) {
        if (known.has(typed)) {
          continue; // a different real command, not a typo
        }
        tested += 1;
        const names = slashDiscoverySuggestions(typed, entries, 3).map((entry) => entry.name);
        if (names.length === 0) {
          blank.push(typed);
          continue;
        }
        if (names[0] === target) {
          leading += 1;
        }
      }
    }
    expect(tested).toBeGreaterThan(600);
    expect(blank, `these typos leave the recovery card blank: ${blank.join(" ")}`).toEqual([]);
    // Measured 677/709 (95.5%) at the time of writing; the floor guards the ranking, not the exact run.
    expect(leading / tested, `only ${leading}/${tested} typos led with the intended command`).toBeGreaterThan(0.85);
    // This walks every command and every one-edit typo of it, so its cost grows with the catalog.
    // It runs in ~1.6s alone but exceeded the 5s default under full-suite contention once the
    // catalog grew (OMEGA-QA-012/041/048 registered /schedule, /connectors, /webhooks,
    // /retry-start). Give it room rather than let a load-dependent timeout read as a real failure.
  }, 20000);
});

describe("VIS-TUI-03 App.tsx theme glosses", () => {
  it("operator /theme /skin glosses describe the palettes that exist — no aurora teal leftover", () => {
    expect(TUI_THEME_OPERATOR_GLOSSES.color).toContain("neutral");
    expect(TUI_THEME_OPERATOR_GLOSSES.dark).toContain("neutral");
    expect(TUI_THEME_OPERATOR_GLOSSES.forge).toContain("forge copper");
    expect(TUI_THEME_OPERATOR_GLOSSES.nebula).toMatch(/ember|dusk/);
    expect(TUI_THEME_OPERATOR_GLOSSES.matrix).toContain("ember");
    expect(TUI_THEME_OPERATOR_GLOSSES.ice).toMatch(/parchment|silver/);
    expect(TUI_SKIN_OPERATOR_GLOSSES.default).toContain("accent");
    for (const gloss of [...Object.values(TUI_THEME_OPERATOR_GLOSSES), ...Object.values(TUI_SKIN_OPERATOR_GLOSSES)]) {
      expect(themeGlossIsHonest(gloss), `lying hue leftover: ${gloss}`).toBe(true);
    }
    const appSrc = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "App.tsx"), "utf8");
    expect(appSrc).toContain("TUI_THEME_OPERATOR_GLOSSES");
    expect(appSrc).toContain("TUI_SKIN_OPERATOR_GLOSSES");
    expect(appSrc).not.toMatch(/\baurora teal\b/i);
    expect(appSrc).not.toMatch(/\baurora\b/i);
  });
});
