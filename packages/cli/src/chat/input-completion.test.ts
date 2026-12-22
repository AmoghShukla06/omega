import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox } from "@omega/core";
import { describe, expect, it } from "vitest";
import {
  CHAT_COMMAND_CATEGORY_ORDER,
  CHAT_COMMAND_TURN_EFFECT_ORDER
} from "./command-discovery-metadata.js";
import { createReadlineCompleter } from "./input-source.js";
import {
  activeMentionToken,
  completeMentionPath,
  completeMentionPathEntries,
  completeMentionPathFromEntries,
  completeSlashCommand,
  createChatCompletionSource,
  listMentionPathEntries
} from "./input-completion.js";
import { resolveFileMentions } from "./input-workflow.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";

function listFilesFromTree(tree: Record<string, readonly string[]>, denied: readonly string[] = []) {
  return async (path: string): Promise<readonly string[]> => {
    if (denied.includes(path)) {
      throw new Error(`anti-leak denied: ${path}`);
    }
    const entries = tree[path];
    if (entries === undefined) {
      throw new Error(`ENOTDIR: not a directory, scandir '${path}'`);
    }
    return entries;
  };
}

describe("chat input completion", () => {
  it("keeps slash command completion behavior", async () => {
    expect(completeSlashCommand("/sta", ["/status", "/statusline", "/setup"])).toEqual([
      ["/status", "/statusline"],
      "/sta"
    ]);
    expect(completeSlashCommand("hello", ["/help"])).toEqual([[], "hello"]);

    const complete = createChatCompletionSource({
      commandNames: ["/help", "/health", "/handoff"]
    });
    await expect(complete("/he")).resolves.toEqual([["/health", "/help"], "/he"]);
  });

  it("completes bridge slash subcommands when their parent command is available", () => {
    const bridgeCommands = ["/actions", "/approve", "/channels", "/clear", "/context", "/copy-context", "/delete", "/fast", "/handoff", "/help", "/import", "/keymap", "/mcp", "/memories", "/memory", "/notifications", "/permissions", "/prompts", "/realtime", "/release", "/setup", "/society", "/workflow"];

    expect(completeSlashCommand("/release ", bridgeCommands)).toEqual([
      [
        "/release checklist",
        "/release run",
        "/release evidence",
        "/release package",
        "/release package-proof",
        "/release package-evidence",
        "/release notes",
        "/release package-run",
        "/release handoff-proof",
        "/release package-artifact",
        "/release handoff-evidence"
      ],
      "/release "
    ]);
    expect(completeSlashCommand("/release checklist ", bridgeCommands)).toEqual([
      ["/release checklist --json"],
      "/release checklist "
    ]);
    expect(completeSlashCommand("/release run ", bridgeCommands)).toEqual([
      ["/release run --json"],
      "/release run "
    ]);
    expect(completeSlashCommand("/release evidence ", bridgeCommands)).toEqual([
      ["/release evidence --json"],
      "/release evidence "
    ]);
    expect(completeSlashCommand("/release package ", bridgeCommands)).toEqual([
      ["/release package --json"],
      "/release package "
    ]);
    expect(completeSlashCommand("/release package-", bridgeCommands)).toEqual([
      [
        "/release package-proof",
        "/release package-evidence",
        "/release package-run",
        "/release package-artifact"
      ],
      "/release package-"
    ]);
    expect(completeSlashCommand("/release handoff-", bridgeCommands)).toEqual([
      ["/release handoff-proof", "/release handoff-evidence"],
      "/release handoff-"
    ]);
    expect(completeSlashCommand("/release n", bridgeCommands)).toEqual([
      ["/release notes"],
      "/release n"
    ]);
    expect(completeSlashCommand("/setup ", bridgeCommands)).toEqual([
      [
        "/setup next",
        "/setup wizard",
        "/setup verify",
        "/setup progress",
        "/setup status",
        "/setup bootstrap",
        "/setup check",
        "/setup questions",
        "/setup plan",
        "/setup apply",
        "/setup smoke"
      ],
      "/setup "
    ]);
    expect(completeSlashCommand("/setup next ", bridgeCommands)).toEqual([
      ["/setup next --json"],
      "/setup next "
    ]);
    expect(completeSlashCommand("/setup v", bridgeCommands)).toEqual([
      ["/setup verify"],
      "/setup v"
    ]);
    expect(completeSlashCommand("/setup verify ", bridgeCommands)).toEqual([
      ["/setup verify --json"],
      "/setup verify "
    ]);
    expect(completeSlashCommand("/help ", bridgeCommands)).toEqual([
      ["/help --home", "/help --quickstart", "/help setup", "/help commands", "/help onboarding", "/help components", "/help actions"],
      "/help "
    ]);
    expect(completeSlashCommand("/copy-context ", bridgeCommands)).toEqual([
      ["/copy-context --json"],
      "/copy-context "
    ]);
    expect(completeSlashCommand("/handoff ", bridgeCommands)).toEqual([
      ["/handoff --json"],
      "/handoff "
    ]);
    expect(completeSlashCommand("/channels ", bridgeCommands)).toEqual([
      ["/channels --json"],
      "/channels "
    ]);
    expect(completeSlashCommand("/notifications ", bridgeCommands)).toEqual([
      ["/notifications --json"],
      "/notifications "
    ]);
    expect(completeSlashCommand("/workflow ", bridgeCommands)).toEqual([
      ["/workflow context-diff", "/workflow m1", "/workflow list"],
      "/workflow "
    ]);
    expect(completeSlashCommand("/workflow c", bridgeCommands)).toEqual([
      ["/workflow context-diff"],
      "/workflow c"
    ]);
    expect(completeSlashCommand("/context ", bridgeCommands)).toEqual([
      ["/context next", "/context repair", "/context progress", "/context todo"],
      "/context "
    ]);

    expect(completeSlashCommand("/mcp ", bridgeCommands)).toEqual([
      ["/mcp list", "/mcp get", "/mcp reconnect", "/mcp enable", "/mcp disable"],
      "/mcp "
    ]);
    expect(completeSlashCommand("/permissions ", bridgeCommands)).toEqual([
      ["/permissions queue", "/permissions grants", "/permissions rules", "/permissions revoke"],
      "/permissions "
    ]);
    expect(completeSlashCommand("/permissions g", bridgeCommands)).toEqual([
      ["/permissions grants"],
      "/permissions g"
    ]);
    expect(completeSlashCommand("/memory ", bridgeCommands)).toEqual([
      ["/memory search", "/memory ops", "/memory conflicts", "/memory conflict"],
      "/memory "
    ]);
    expect(completeSlashCommand("/memory o", bridgeCommands)).toEqual([
      ["/memory ops"],
      "/memory o"
    ]);
    expect(completeSlashCommand("/memory c", bridgeCommands)).toEqual([
      ["/memory conflicts", "/memory conflict"],
      "/memory c"
    ]);
    expect(completeSlashCommand("/memory conflict ", bridgeCommands)).toEqual([
      ["/memory conflict policy"],
      "/memory conflict "
    ]);
    expect(completeSlashCommand("/memories ", bridgeCommands)).toEqual([
      ["/memories search", "/memories ops", "/memories conflicts", "/memories conflict"],
      "/memories "
    ]);
    expect(completeSlashCommand("/memories conflict ", bridgeCommands)).toEqual([
      ["/memories conflict policy"],
      "/memories conflict "
    ]);
    // OT-FIX-TUI-2: line mode refuses `/keymap vim|default` (no vim editing), so Tab no longer offers them.
    expect(completeSlashCommand("/keymap ", bridgeCommands)[0]).not.toEqual(expect.arrayContaining(["/keymap vim"]));
    expect(completeSlashCommand("/keymap ", bridgeCommands)[0]).not.toEqual(expect.arrayContaining(["/keymap default"]));
    expect(completeSlashCommand("/approve ", bridgeCommands)).toEqual([
      ["/approve list", "/approve revoke", "/approve clear"],
      "/approve "
    ]);
    expect(completeSlashCommand("/approve r", bridgeCommands)).toEqual([
      ["/approve revoke"],
      "/approve r"
    ]);
    expect(completeSlashCommand("/clear ", bridgeCommands)).toEqual([
      ["/clear chat", "/clear context", "/clear screen"],
      "/clear "
    ]);
    expect(completeSlashCommand("/clear s", bridgeCommands)).toEqual([
      ["/clear screen"],
      "/clear s"
    ]);
    expect(completeSlashCommand("/fast ", bridgeCommands)).toEqual([
      ["/fast on", "/fast off", "/fast status"],
      "/fast "
    ]);
    expect(completeSlashCommand("/fast st", bridgeCommands)).toEqual([
      ["/fast status"],
      "/fast st"
    ]);
    expect(completeSlashCommand("/import ", bridgeCommands)).toEqual([
      ["/import status", "/import agents"],
      "/import "
    ]);
    expect(completeSlashCommand("/import s", bridgeCommands)).toEqual([
      ["/import status"],
      "/import s"
    ]);
    expect(completeSlashCommand("/delete ", bridgeCommands)).toEqual([
      ["/delete confirm"],
      "/delete "
    ]);
    expect(completeSlashCommand("/realtime ", bridgeCommands)).toEqual([
      [
        "/realtime list",
        "/realtime get",
        "/realtime events",
        "/realtime replay",
        "/realtime stats",
        "/realtime close"
      ],
      "/realtime "
    ]);
    expect(completeSlashCommand("/realtime r", bridgeCommands)).toEqual([
      ["/realtime replay"],
      "/realtime r"
    ]);
    expect(completeSlashCommand("/society ", bridgeCommands)).toEqual([
      ["/society form", "/society optimize", "/society schedule-plan"],
      "/society "
    ]);
    expect(completeSlashCommand("/society schedule", bridgeCommands)).toEqual([
      ["/society schedule-plan"],
      "/society schedule"
    ]);
  });

  it("completes first-run chat commands into safe local release actions", () => {
    const firstRunCommands = ["/actions", "/activity", "/commands", "/components", "/connect", "/copy-context", "/handoff", "/help", "/now", "/onboard", "/onboarding", "/queue", "/status"];

    expect(completeSlashCommand("/now ", firstRunCommands)).toEqual([
      ["/now --json"],
      "/now "
    ]);
    expect(completeSlashCommand("/activity ", firstRunCommands)).toEqual([
      ["/activity --json", "/activity recent", "/activity live"],
      "/activity "
    ]);
    expect(completeSlashCommand("/queue ", firstRunCommands)).toEqual([
      ["/queue --json", "/queue remove", "/queue edit", "/queue clear"],
      "/queue "
    ]);
    expect(completeSlashCommand("/commands --", firstRunCommands)).toEqual([
      ["/commands --json", "/commands --all", "/commands --category", "/commands --effect"],
      "/commands --"
    ]);
    expect(completeSlashCommand("/commands --all ", firstRunCommands)).toEqual([
      ["/commands --all --json"],
      "/commands --all "
    ]);
    expect(completeSlashCommand("/commands --category ", firstRunCommands)).toEqual([
      CHAT_COMMAND_CATEGORY_ORDER.map((category) => `/commands --category ${category}`),
      "/commands --category "
    ]);
    expect(completeSlashCommand("/commands --category wor", firstRunCommands)).toEqual([
      ["/commands --category workflow"],
      "/commands --category wor"
    ]);
    expect(completeSlashCommand("/commands --category workflow ", firstRunCommands)).toEqual([
      ["/commands --category workflow --json"],
      "/commands --category workflow "
    ]);
    expect(completeSlashCommand("/commands --effect ", firstRunCommands)).toEqual([
      CHAT_COMMAND_TURN_EFFECT_ORDER.map((effect) => `/commands --effect ${effect}`),
      "/commands --effect "
    ]);
    expect(completeSlashCommand("/commands --effect model-", firstRunCommands)).toEqual([
      ["/commands --effect model-turn", "/commands --effect model-workflow"],
      "/commands --effect model-"
    ]);
    expect(completeSlashCommand("/commands --effect command-only ", firstRunCommands)).toEqual([
      ["/commands --effect command-only --json"],
      "/commands --effect command-only "
    ]);
    expect(completeSlashCommand("/connect ", firstRunCommands)).toEqual([[], "/connect "]);
    expect(completeSlashCommand("/connect messaging ", firstRunCommands)).toEqual([[], "/connect messaging "]);
    expect(completeSlashCommand("/copy-context ", firstRunCommands)).toEqual([
      ["/copy-context --json"],
      "/copy-context "
    ]);
    expect(completeSlashCommand("/handoff ", firstRunCommands)).toEqual([
      ["/handoff --json"],
      "/handoff "
    ]);
    expect(completeSlashCommand("/onboard ", firstRunCommands)).toEqual([
      ["/onboard --json"],
      "/onboard "
    ]);
    expect(completeSlashCommand("/onboarding ", firstRunCommands)).toEqual([
      ["/onboarding --json"],
      "/onboarding "
    ]);
    expect(completeSlashCommand("/components ", firstRunCommands)).toEqual([
      ["/components --json"],
      "/components "
    ]);
  });

  // Finding 28 — Wave-1 shipped /queue remove|edit (W1-03), /permissions rules|revoke (W1-05), and
  // /mcp enable|disable (W1-08), but Tab kept steering users to the pre-Wave-1 verb set. A user
  // completing "/queue ", "/permissions " or "/mcp " must be offered the verbs that now exist.
  it("finding 28 — Tab offers the Wave-1 verbs on /queue, /permissions, and /mcp", () => {
    const commands = ["/mcp", "/permissions", "/queue"];
    expect(completeSlashCommand("/queue ", commands)[0]).toContain("/queue remove");
    expect(completeSlashCommand("/queue e", commands)[0]).toEqual(["/queue edit"]);
    expect(completeSlashCommand("/permissions r", commands)[0]).toEqual(["/permissions rules", "/permissions revoke"]);
    expect(completeSlashCommand("/mcp e", commands)[0]).toEqual(["/mcp enable"]);
    expect(completeSlashCommand("/mcp d", commands)[0]).toEqual(["/mcp disable"]);
    expect(completeSlashCommand("/mcp r", commands)[0]).toEqual(["/mcp reconnect"]);
    // `/mcp key` is interactive-UI-only (masked overlay): line-mode Tab must never advertise it.
    expect(completeSlashCommand("/mcp ", commands)[0]).not.toContain("/mcp key");
  });

  it("completes nested prompt registry bridge commands one level at a time", () => {
    expect(completeSlashCommand("/prompts ", ["/prompts"])).toEqual([
      ["/prompts registry", "/prompts get"],
      "/prompts "
    ]);
    expect(completeSlashCommand("/prompts registry ", ["/prompts"])).toEqual([
      ["/prompts registry list", "/prompts registry get"],
      "/prompts registry "
    ]);
    expect(completeSlashCommand("/prompts registry g", ["/prompts"])).toEqual([
      ["/prompts registry get"],
      "/prompts registry g"
    ]);
  });

  it("does not expose bridge subcommands when the parent slash command is absent", () => {
    expect(completeSlashCommand("/mcp ", ["/help"])).toEqual([[], "/mcp "]);
    expect(completeSlashCommand("/memory s", ["/memo"])).toEqual([[], "/memory s"]);
  });

  it("offers learned skills in the shared @ completion source", async () => {
    const complete = createChatCompletionSource({
      commandNames: [],
      skillMentionNames: ["repo-scanner", "formatter"]
    });

    await expect(complete("inspect @rep")).resolves.toEqual([
      ["@repo-scanner"],
      "@rep"
    ]);
    await expect(complete("inspect @")).resolves.toEqual([
      ["@formatter", "@repo-scanner"],
      "@"
    ]);
  });

  it("completes path arguments for context slash commands through typed entries", async () => {
    const listedDirs: string[] = [];
    const complete = createChatCompletionSource({
      commandNames: ["/add", "/mention", "/read-only", "/load", "/import", "/sandbox-add-read-dir", "/add-dir", "/save", "/export"],
      listPathEntries: async (relPath) => {
        listedDirs.push(relPath);
        if (relPath === ".") {
          return [
            { name: "README.md", kind: "file" },
            { name: "docs", kind: "directory" },
            { name: "src", kind: "directory" }
          ];
        }
        if (relPath === "src") {
          return [
            { name: "app.ts", kind: "file" },
            { name: "agent.ts", kind: "file" },
            { name: "generated", kind: "directory" }
          ];
        }
        return [];
      }
    });

    await expect(complete("/add ")).resolves.toEqual([
      ["/add docs/", "/add README.md", "/add src/"],
      "/add "
    ]);
    await expect(complete("/read-only src/a")).resolves.toEqual([
      ["/read-only src/agent.ts", "/read-only src/app.ts"],
      "/read-only src/a"
    ]);
    await expect(complete("/load --json src/a")).resolves.toEqual([
      ["/load --json src/agent.ts", "/load --json src/app.ts"],
      "/load --json src/a"
    ]);
    await expect(complete("/mention @src/a")).resolves.toEqual([
      ["/mention @src/agent.ts", "/mention @src/app.ts"],
      "/mention @src/a"
    ]);
    await expect(complete("/import src/a")).resolves.toEqual([
      ["/import src/agent.ts", "/import src/app.ts"],
      "/import src/a"
    ]);
    await expect(complete("/sandbox-add-read-dir src/a")).resolves.toEqual([
      ["/sandbox-add-read-dir src/agent.ts", "/sandbox-add-read-dir src/app.ts"],
      "/sandbox-add-read-dir src/a"
    ]);
    await expect(complete("/add-dir src/a")).resolves.toEqual([
      ["/add-dir src/agent.ts", "/add-dir src/app.ts"],
      "/add-dir src/a"
    ]);
    await expect(complete("/save docs/")).resolves.toEqual([
      [],
      "/save docs/"
    ]);
    expect(listedDirs).toEqual([".", "src", "src", "src", "src", "src", "src", "docs"]);
  });

  it("filters denied path-argument completions without reading file contents", async () => {
    const complete = createChatCompletionSource({
      commandNames: ["/add", "/load"],
      listFiles: listFilesFromTree(
        {
          ".": [".env", "README.md", "src"],
          src: ["ok.ts", "secret.ts"]
        },
        [".env", "src/secret.ts"]
      )
    });

    await expect(complete("/add ")).resolves.toEqual([
      ["/add README.md", "/add src/"],
      "/add "
    ]);
    await expect(complete("/load src/")).resolves.toEqual([
      ["/load src/ok.ts"],
      "/load src/"
    ]);
  });

  it("completes root @file and @dir mentions through the sandbox listing", async () => {
    const listFiles = listFilesFromTree({
      ".": ["src", "README.md", "package.json"],
      src: ["index.ts"]
    });

    await expect(completeMentionPath("inspect @", listFiles)).resolves.toEqual([
      ["@package.json", "@README.md", "@src/"],
      "@"
    ]);
    await expect(completeMentionPath("inspect @p", listFiles)).resolves.toEqual([
      ["@package.json"],
      "@p"
    ]);
  });

  it("completes nested mention paths and preserves the replacement token", async () => {
    const listFiles = listFilesFromTree({
      ".": ["src"],
      src: ["api", "app.ts", "README.md"],
      "src/api": ["client.ts"]
    });

    await expect(completeMentionPath("open @src/a", listFiles)).resolves.toEqual([
      ["@src/api/", "@src/app.ts"],
      "@src/a"
    ]);
    await expect(completeMentionPath("open @src/api/", listFiles)).resolves.toEqual([
      ["@src/api/client.ts"],
      "@src/api/"
    ]);
  });

  it("suffixes directories through typed entries without per-candidate listings", async () => {
    const listedDirs: string[] = [];
    const complete = createChatCompletionSource({
      commandNames: [],
      listPathEntries: async (relPath) => {
        listedDirs.push(relPath);
        return [
          { name: "src", kind: "directory" },
          { name: "README.md", kind: "file" },
          { name: "package.json", kind: "file" }
        ];
      }
    });

    await expect(complete("inspect @")).resolves.toEqual([
      ["@package.json", "@README.md", "@src/"],
      "@"
    ]);
    expect(listedDirs).toEqual(["."]);
  });

  it("filters sandbox-denied path candidates without reading file contents", async () => {
    const listFiles = listFilesFromTree(
      {
        ".": [".env", ".git", "README.md"],
        ".git": ["config"]
      },
      [".env", ".git"]
    );

    await expect(completeMentionPath("include @.", listFiles)).resolves.toEqual([
      [],
      "@."
    ]);
    await expect(completeMentionPath("include @", listFiles)).resolves.toEqual([
      ["@README.md"],
      "@"
    ]);
  });

  it("respects hidden and denied omissions from a typed sandbox listing API", async () => {
    const listPathEntries = async (): Promise<readonly { readonly name: string; readonly kind: "file" | "directory" }[]> => [
      { name: "README.md", kind: "file" },
      { name: "src", kind: "directory" }
    ];

    await expect(completeMentionPathFromEntries("include @", listPathEntries)).resolves.toEqual([
      ["@README.md", "@src/"],
      "@"
    ]);
    await expect(completeMentionPathFromEntries("include @.", listPathEntries)).resolves.toEqual([
      [],
      "@."
    ]);
  });

  it("filters forbidden paths returned by a real chat sandbox root listing", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-chat-completion-"));
    try {
      writeFileSync(path.join(root, ".env"), "SECRET=value");
      mkdirSync(path.join(root, ".git"));
      mkdirSync(path.join(root, ".omega"));
      mkdirSync(path.join(root, "src"));
      writeFileSync(path.join(root, "README.md"), "# project");
      writeFileSync(path.join(root, "src", "index.ts"), "export {};");
      const sandbox = new LocalSandbox(chatSandboxPolicy(root));

      await expect(completeMentionPath("inspect @", (relPath) => sandbox.listFiles(relPath))).resolves.toEqual([
        ["@README.md", "@src/"],
        "@"
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("filters denied nested entries before offering mention candidates", async () => {
    const listFiles = listFilesFromTree(
      {
        ".": ["src"],
        src: [".env", "ok.ts"]
      },
      ["src/.env"]
    );

    await expect(completeMentionPath("include @src/", listFiles)).resolves.toEqual([
      ["@src/ok.ts"],
      "@src/"
    ]);
  });

  it("caps mention path candidates after sandbox filtering", async () => {
    const listFiles = listFilesFromTree({
      ".": ["a.ts", "b.ts", "c.ts", "d.ts"]
    });

    await expect(completeMentionPath("open @", listFiles, 2)).resolves.toEqual([
      ["@a.ts", "@b.ts"],
      "@"
    ]);
  });

  it("adapts async completion sources for readline and fails closed", async () => {
    const complete = createReadlineCompleter(async (input) => [["/help"], input]);
    await expect(readlineComplete(complete, "/he")).resolves.toEqual([["/help"], "/he"]);

    const throwing = createReadlineCompleter(async () => {
      throw new Error("completion failed");
    });
    await expect(readlineComplete(throwing, "@")).resolves.toEqual([[], "@"]);
  });

  it("does not complete non-mention text and preserves valid line-range suffixes", async () => {
    const listFiles = listFilesFromTree({ ".": ["src"], src: ["index.ts", "inner"], "src/inner": ["leaf.ts"] });

    await expect(completeMentionPath("plain text", listFiles)).resolves.toEqual([[], "plain text"]);
    await expect(completeMentionPath("inspect @src/in:2-3", listFiles)).resolves.toEqual([
      ["@src/index.ts:2-3"],
      "@src/in:2-3"
    ]);
    await expect(completeMentionPath("inspect @src/index.ts:0", listFiles)).resolves.toEqual([
      [],
      "@src/index.ts:0"
    ]);
  });

  it("completes GitHub-style #L ranges and preserves them for submission", async () => {
    const listFiles = listFilesFromTree({ ".": ["src"], src: ["index.ts"] });
    await expect(completeMentionPath("inspect @src/in#L42-L58", listFiles)).resolves.toEqual([
      ["@src/index.ts#L42-L58"],
      "@src/in#L42-L58"
    ]);
    await expect(completeMentionPath("inspect @src/in#L42", listFiles)).resolves.toEqual([
      ["@src/index.ts#L42"],
      "@src/in#L42"
    ]);

    const root = mkdtempSync(path.join(tmpdir(), "omega-mention-range-"));
    try {
      writeFileSync(path.join(root, "notes.md"), Array.from({ length: 60 }, (_, i) => `line-${i + 1}`).join("\n"));
      const sandbox = new LocalSandbox(chatSandboxPolicy(root));
      const resolved = await resolveFileMentions("inspect @notes.md#L42-L58", sandbox);
      expect(resolved.input).toContain('<file path="notes.md" lines="42-58">');
      expect(resolved.input).toContain("line-42");
      expect(resolved.input).toContain("line-58");
      expect(resolved.input).not.toContain("line-41");
      expect(resolved.input).not.toContain("line-59");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("listMentionPathEntries (I4 @-mention dropdown)", () => {
  it("classifies files vs directories from a sandbox listing", async () => {
    const listFiles = listFilesFromTree({
      ".": ["src", "readme.md"],
      src: ["app.ts"]
    });
    await expect(listMentionPathEntries(".", listFiles)).resolves.toEqual([
      { name: "readme.md", kind: "file" },
      { name: "src", kind: "directory" }
    ]);
  });

  it("drops sandbox-denied entries so the picker never surfaces a forbidden path", async () => {
    const listFiles = listFilesFromTree(
      { ".": [".env", "ok.ts"] },
      [".env"] // anti-leak denied
    );
    await expect(listMentionPathEntries(".", listFiles)).resolves.toEqual([
      { name: "ok.ts", kind: "file" }
    ]);
  });

  it("propagates a throw when the directory itself is denied/missing (caller shows no menu)", async () => {
    const listFiles = listFilesFromTree({ ".": ["a.ts"] }, ["secret"]);
    await expect(listMentionPathEntries("secret", listFiles)).rejects.toThrow(/denied/);
  });

  it("classifies entries CONCURRENTLY (bounded), keeping sorted order, the limit and the denied filter", async () => {
    // The per-entry probe used to run strictly one after another: up to a thousand sequential
    // directory reads before the dropdown could appear at a repo root or inside node_modules/.
    const names = Array.from({ length: 100 }, (_, i) => `f${String(i).padStart(3, "0")}.ts`);
    let inFlight = 0;
    let peak = 0;
    const listFiles = async (dir: string): Promise<readonly string[]> => {
      if (dir === ".") { return [...names].reverse(); }
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      if (dir === "f001.ts") { throw new Error("anti-leak: denied"); }
      throw new Error("ENOTDIR: not a directory");
    };
    const entries = await listMentionPathEntries(".", listFiles, 50);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(32);
    expect(entries).toHaveLength(50);
    expect(entries[0]).toEqual({ name: "f000.ts", kind: "file" });
    expect(entries[1]).toEqual({ name: "f002.ts", kind: "file" }); // f001 was denied and dropped
    expect(entries.map((e) => e.name)).toEqual([...entries.map((e) => e.name)].sort());
  });
});

describe("@-mention completion → submit round-trip (anti-theater, I4)", () => {
  it("leaves social handles literal while explicit missing paths still report an inclusion failure", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-mention-handle-"));
    try {
      const sandbox = new LocalSandbox(chatSandboxPolicy(root));
      const prompt = "Originally posted by @Hardy7cc in https://github.com/pytest-dev/pytest.";
      await expect(resolveFileMentions(prompt, sandbox)).resolves.toEqual({ input: prompt, notices: [] });

      const missingPath = await resolveFileMentions("inspect @src/missing.ts", sandbox);
      expect(missingPath.input).toBe("inspect @src/missing.ts");
      expect(missingPath.notices).toHaveLength(1);
      expect(missingPath.notices[0]).toContain("src/missing.ts");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // The completion path (activeMentionToken + completeMentionPathEntries) and the SUBMIT path
  // (resolveFileMentions, a different module + regex) must agree: a candidate the dropdown inserts has to
  // resolve to REAL attached file context. Without this, I4 would be "inserts text that looks like a path".
  it("a completed candidate attaches the real file content on submit", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-mention-roundtrip-"));
    try {
      writeFileSync(path.join(root, "notes.md"), "# Project notes\nthe-secret-marker-42\n");
      mkdirSync(path.join(root, "src"));
      const sandbox = new LocalSandbox(chatSandboxPolicy(root));
      const listFiles = (relPath: string): Promise<readonly string[]> => sandbox.listFiles(relPath);

      // 1) The dropdown lists the dir and offers a candidate for the typed prefix `@not`.
      const entries = await listMentionPathEntries(".", listFiles);
      const mention = activeMentionToken("explain @not");
      expect(mention).toBeDefined();
      const [candidates] = completeMentionPathEntries(mention!, entries);
      expect(candidates).toContain("@notes.md");

      // 2) Insert the candidate exactly as the composer would, then submit it through resolveFileMentions.
      const prompt = `explain ${candidates[0]}`;
      const resolved = await resolveFileMentions(prompt, sandbox);

      // 3) The submit side attached the real file content + an honest notice — the round-trip holds.
      expect(resolved.input).toContain('<file path="notes.md">');
      expect(resolved.input).toContain("the-secret-marker-42");
      expect(resolved.notices.some((n) => n.includes("notes.md"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function readlineComplete(
  complete: ReturnType<typeof createReadlineCompleter>,
  input: string
): Promise<[readonly string[], string]> {
  return new Promise((resolve, reject) => {
    complete(input, (error, result) => {
      if (error !== null && error !== undefined) {
        reject(error);
        return;
      }
      if (result === undefined) {
        reject(new Error("readline completion did not return a result"));
        return;
      }
      resolve(result);
    });
  });
}
