import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ChatSlashRegistry,
  commandMatches,
  discoverExtensionCommands,
  EXTENSION_NAMESPACE,
  loadExtensionManifest,
  slashToken,
  type ChatSlashCommand
} from "./chat-slash-registry.js";

interface TestCtx {
  readonly log: string[];
}

const BRIDGE_COMMANDS_WITH_SUBCOMMANDS = [
  "/permissions",
  "/memory",
  "/mcp",
  "/prompts",
  "/realtime",
  "/society"
] as const;

function cmd(name: string, extra: Partial<ChatSlashCommand<TestCtx>> = {}): ChatSlashCommand<TestCtx> {
  return {
    name,
    summary: `summary for ${name}`,
    run: (line, ctx) => {
      ctx.log.push(`${name}:${line}`);
    },
    ...extra
  };
}

describe("slashToken", () => {
  it("extracts the leading token, lower-cased", () => {
    expect(slashToken("/Model claude-opus")).toBe("/model");
    expect(slashToken("  /status  ")).toBe("/status");
    expect(slashToken("")).toBe("");
  });
});

describe("commandMatches", () => {
  it("matches the bare token exactly (case-insensitive), rejecting trailing args by default", () => {
    const c = cmd("/status");
    expect(commandMatches(c, "/status")).toBe(true);
    expect(commandMatches(c, "/STATUS")).toBe(true);
    expect(commandMatches(c, "/status now")).toBe(false);
    expect(commandMatches(c, "/statusbar")).toBe(false);
  });

  it("matches aliases", () => {
    const c = cmd("/help", { aliases: ["/commands", "/?"] });
    expect(commandMatches(c, "/help")).toBe(true);
    expect(commandMatches(c, "/commands")).toBe(true);
    expect(commandMatches(c, "/?")).toBe(true);
    expect(commandMatches(c, "/halp")).toBe(false);
  });

  it("matches the prefix form when acceptsArgs is set", () => {
    const c = cmd("/model", { acceptsArgs: true });
    expect(commandMatches(c, "/model")).toBe(true);
    expect(commandMatches(c, "/model claude-opus-4-8")).toBe(true);
    expect(commandMatches(c, "/models")).toBe(false);
  });

  it("honors a custom matcher over the default logic", () => {
    const c = cmd("/memory", {
      match: (line) => ["/memory", "/learned", "/audit", "/rollback"].includes(slashToken(line))
    });
    expect(commandMatches(c, "/learned")).toBe(true);
    expect(commandMatches(c, "/audit abc123")).toBe(true);
    expect(commandMatches(c, "/cost")).toBe(false);
  });
});

describe("ChatSlashRegistry", () => {
  it("resolves the first matching command (registration order)", async () => {
    const reg = new ChatSlashRegistry<TestCtx>();
    reg.register(cmd("/status")).register(cmd("/cost"));
    const log: string[] = [];
    expect(await reg.dispatch("/cost", { log })).toBe(true);
    expect(log).toEqual(["/cost:/cost"]);
  });

  it("returns false (no dispatch) for an unmatched line", async () => {
    const reg = new ChatSlashRegistry<TestCtx>();
    reg.register(cmd("/status"));
    const log: string[] = [];
    expect(await reg.dispatch("hello there", { log })).toBe(false);
    expect(await reg.dispatch("/unknown", { log })).toBe(false);
    expect(log).toEqual([]);
  });

  it("throws on a duplicate name or alias", () => {
    const reg = new ChatSlashRegistry<TestCtx>();
    reg.register(cmd("/help", { aliases: ["/?"] }));
    expect(() => reg.register(cmd("/help"))).toThrow(/already registered/);
    expect(() => reg.register(cmd("/other", { aliases: ["/?"] }))).toThrow(/already registered/);
  });

  it("a built-in shadows a later (extension) command with an overlapping match", async () => {
    const reg = new ChatSlashRegistry<TestCtx>();
    // Built-in registered first; an extension that (pathologically) also tries to claim /help comes later.
    reg.register(cmd("/help", { source: "builtin" }));
    reg.register(cmd("/user:help", { source: "extension", match: (line) => slashToken(line) === "/help" }));
    const log: string[] = [];
    await reg.dispatch("/help", { log });
    expect(log).toEqual(["/help:/help"]); // built-in won
  });

  it("exposes palette + completion names for non-hidden commands", () => {
    const reg = new ChatSlashRegistry<TestCtx>();
    reg.register(cmd("/help", { aliases: ["/commands"], acceptsArgs: true }));
    reg.register(cmd("/secret", { hidden: true }));
    expect(reg.completionNames()).toEqual(["/help", "/commands"]);
    expect(reg.palette()).toEqual([
      expect.objectContaining({
        name: "/help",
        aliases: ["/commands"],
        acceptsArgs: true,
        source: "builtin"
      })
    ]);
  });

  it("can suppress compatibility aliases from completion without hiding or unrouting them", async () => {
    const reg = new ChatSlashRegistry<TestCtx>();
    reg.register(cmd("/connect", {
      aliases: ["/connections", "/messaging"],
      acceptsArgs: true,
      hiddenCompletionAliases: ["/messaging"]
    }));

    expect(reg.completionNames()).toEqual(["/connect", "/connections"]);
    expect(reg.palette()).toEqual([
      expect.objectContaining({
        name: "/connect",
        aliases: ["/connections", "/messaging"],
        acceptsArgs: true,
        source: "builtin"
      })
    ]);

    const log: string[] = [];
    await expect(reg.dispatch("/messaging --json", { log })).resolves.toBe(true);
    expect(log).toEqual(["/connect:/messaging --json"]);
  });

  it("registers bridge parent commands as accepting parser subcommands", () => {
    const reg = new ChatSlashRegistry<TestCtx>();
    for (const name of BRIDGE_COMMANDS_WITH_SUBCOMMANDS) {
      reg.register(cmd(name));
    }

    expect(reg.palette().map((entry) => ({ name: entry.name, acceptsArgs: entry.acceptsArgs }))).toEqual(
      BRIDGE_COMMANDS_WITH_SUBCOMMANDS.map((name) => ({ name, acceptsArgs: true }))
    );
    for (const name of BRIDGE_COMMANDS_WITH_SUBCOMMANDS) {
      expect(reg.resolve(`${name} subcommand --json`)?.command.name).toBe(name);
    }
  });

  it("keeps aliases deterministic in registry JSON without sharing palette arrays", () => {
    const reg = new ChatSlashRegistry<TestCtx>();
    reg.register(cmd("/help", { aliases: ["/commands", "/?"] }));
    const expectedJson = JSON.stringify([
      {
        name: "/help",
        aliases: ["/commands", "/?"],
        summary: "summary for /help",
        acceptsArgs: false,
        source: "builtin"
      }
    ]);

    expect(JSON.stringify(reg.palette())).toBe(expectedJson);
    const aliases = reg.palette()[0]?.aliases;
    (aliases as string[] | undefined)?.push("/mutated");
    expect(JSON.stringify(reg.palette())).toBe(expectedJson);
    expect(reg.completionNames()).toEqual(["/help", "/commands", "/?"]);
  });

  it("reports reserved names including aliases", () => {
    const reg = new ChatSlashRegistry<TestCtx>();
    reg.register(cmd("/help", { aliases: ["/?"] }));
    expect(reg.has("/help")).toBe(true);
    expect(reg.has("/?")).toBe(true);
    expect(reg.reservedNames().has("/help")).toBe(true);
  });
});

describe("loadExtensionManifest (governance)", () => {
  const reserved = new Set<string>(["/help", "/model"]);

  it("namespaces a valid manifest under the reserved prefix", () => {
    const result = loadExtensionManifest({
      name: "deploy",
      summary: "ship it",
      usage: "/user:deploy <target>",
      argumentHint: "target environment",
      prompt: "Deploy the app"
    }, "deploy.json", reserved);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.name).toBe(`/${EXTENSION_NAMESPACE}:deploy`);
      expect(result.summary).toBe("ship it");
      expect(result.effect).toEqual({
        kind: "prompt",
        prompt: "Deploy the app",
        usage: "/user:deploy <target>",
        argumentHint: "target environment"
      });
    }
  });

  it("rejects a non-object manifest", () => {
    expect(loadExtensionManifest("nope", "x.json", reserved).ok).toBe(false);
    expect(loadExtensionManifest(null, "x.json", reserved).ok).toBe(false);
    expect(loadExtensionManifest([1, 2], "x.json", reserved).ok).toBe(false);
  });

  it("rejects a missing or unsafe name (no shadowing built-ins via slashes/colons)", () => {
    expect(loadExtensionManifest({ prompt: "x" }, "x.json", reserved).ok).toBe(false);
    const slashed = loadExtensionManifest({ name: "../help", prompt: "x" }, "x.json", reserved);
    expect(slashed.ok).toBe(false);
    const colon = loadExtensionManifest({ name: "user:help", prompt: "x" }, "x.json", reserved);
    expect(colon.ok).toBe(false);
  });

  it("rejects a manifest with no prompt effect", () => {
    const result = loadExtensionManifest({ name: "deploy" }, "x.json", reserved);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(/prompt/);
    }
  });

  it("a namespaced extension can never equal a bare built-in token", () => {
    // Even a manifest literally named "help" becomes /user:help, never /help — built-ins are unshadowable.
    const result = loadExtensionManifest({ name: "help", prompt: "x" }, "help.json", reserved);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.name).toBe(`/${EXTENSION_NAMESPACE}:help`);
      expect(reserved.has(result.name)).toBe(false);
    }
  });
});

describe("discoverExtensionCommands (extension point)", () => {
  const reserved = new Set<string>(["/help"]);

  it("loads valid manifests and namespaces them", () => {
    const files: Record<string, string> = {
      "deploy.json": JSON.stringify({ name: "deploy", summary: "ship", prompt: "Deploy now" }),
      "lint.json": JSON.stringify({ name: "lint", prompt: "Run the linter" })
    };
    const result = discoverExtensionCommands("/ws", reserved, {
      readDir: () => Object.keys(files),
      readFile: (full) => files[path.basename(full)] ?? ""
    });
    expect(result.accepted.map((c) => c.name).sort()).toEqual(["/user:deploy", "/user:lint"]);
    expect(result.notes.some((n) => n.level === "info" && /loaded 2 user commands/.test(n.message))).toBe(true);
  });

  it("returns nothing when the directory is absent (no throw)", () => {
    const result = discoverExtensionCommands("/ws", reserved, {
      readDir: () => {
        throw new Error("ENOENT");
      },
      readFile: () => ""
    });
    expect(result.accepted).toEqual([]);
    expect(result.notes).toEqual([]);
  });

  it("skips invalid JSON and bad manifests with warn notes, keeping the good ones", () => {
    const files: Record<string, string> = {
      "good.json": JSON.stringify({ name: "good", prompt: "do good" }),
      "broken.json": "{ not json",
      "noname.json": JSON.stringify({ prompt: "x" })
    };
    const result = discoverExtensionCommands("/ws", reserved, {
      readDir: () => Object.keys(files),
      readFile: (full) => files[path.basename(full)] ?? ""
    });
    expect(result.accepted.map((c) => c.name)).toEqual(["/user:good"]);
    expect(result.notes.filter((n) => n.level === "warn").length).toBe(2);
  });

  it("rejects a second manifest claiming the same namespaced name (first wins, deterministic)", () => {
    const files: Record<string, string> = {
      "a-deploy.json": JSON.stringify({ name: "deploy", prompt: "first" }),
      "b-deploy.json": JSON.stringify({ name: "deploy", prompt: "second" })
    };
    const result = discoverExtensionCommands("/ws", reserved, {
      readDir: () => Object.keys(files).sort(),
      readFile: (full) => files[path.basename(full)] ?? ""
    });
    expect(result.accepted.map((c) => c.name)).toEqual(["/user:deploy"]);
    expect(result.accepted[0]?.effect.prompt).toBe("first");
    expect(result.notes.some((n) => n.level === "warn" && /conflicts/.test(n.message))).toBe(true);
  });
});

describe("project slash commands documentation", () => {
  // The public docs' worked example must stay a manifest the loader accepts, with the documented name and
  // argument behaviour, so the page never teaches a file the chat would skip.
  it("loads the JSON example that docs/public-docs/chat/slash-commands.md includes", async () => {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const page = readFileSync(
      fileURLToPath(new URL("../../../docs/public-docs/chat/slash-commands.md", import.meta.url)),
      "utf8"
    );
    const section = page.slice(page.indexOf("## Add your own commands"));
    expect(section.startsWith("## Add your own commands")).toBe(true);
    expect(section).toContain(".omega/slash-commands/review-diff.json");
    // The page includes the example file verbatim (check-public-docs enforces the include).
    expect(section).toContain("<!-- include: examples/docs/chat/slash-commands/review-diff.json -->");
    const example = readFileSync(
      fileURLToPath(new URL("../../../examples/docs/chat/slash-commands/review-diff.json", import.meta.url)),
      "utf8"
    );
    const result = loadExtensionManifest(JSON.parse(example), "review-diff.json", new Set(["/help"]));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.name).toBe(`/${EXTENSION_NAMESPACE}:review-diff`);
    expect(section).toContain("`/user:review-diff error handling`");
    expect(result.summary).toBe("Review the uncommitted changes");
    expect(result.effect).toMatchObject({ kind: "prompt", usage: "/user:review-diff [focus]" });

    const discovered = discoverExtensionCommands("/ws", new Set(["/help"]), {
      readDir: () => ["review-diff.json"],
      readFile: () => example
    });
    expect(discovered.accepted.map((c) => c.name)).toEqual(["/user:review-diff"]);
  });
});
