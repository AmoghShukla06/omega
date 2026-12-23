import { readFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { DurableRunRecord, DurableRunStore } from "@omega/core";
import { completionsCommand, completionInstallInstructions } from "./completions-command.js";
import { COMPLETION_SPEC, completionCommandTokens } from "./completions-templates.js";

const here = path.dirname(fileURLToPath(import.meta.url));

interface Captured {
  out: string;
  err: string;
  code: number;
}

async function run(args: string[], store?: DurableRunStore): Promise<Captured> {
  let out = "";
  let err = "";
  const code = await completionsCommand(args, {
    stdout: { write: (c: string | Uint8Array) => { out += c.toString(); return true; } },
    stderr: { write: (c: string | Uint8Array) => { err += c.toString(); return true; } },
    ...(store !== undefined ? { sessionStore: store } : {})
  });
  return { out, err, code };
}

function fakeStore(records: DurableRunRecord[]): DurableRunStore {
  return {
    async list() { return records; },
    async get() { return undefined; },
    async create() { throw new Error("unused"); },
    async update() { throw new Error("unused"); },
    async checkpoint() { throw new Error("unused"); }
  } as DurableRunStore;
}

function sessionRecord(id: string, projectId: string, title: string | undefined, createdAt: string): DurableRunRecord {
  return {
    createdAt,
    metadata: {
      projectId,
      chatSessionId: id,
      ...(title !== undefined ? { sessionTitle: title } : {})
    }
  } as unknown as DurableRunRecord;
}

describe("completionsCommand — script printing", () => {
  it("prints the bash script and registers the completion function", async () => {
    const { out, code } = await run(["bash"]);
    expect(code).toBe(0);
    expect(out).toContain("complete -F _omega_complete omega");
  });

  it("prints the zsh script with the compdef header", async () => {
    const { out, code } = await run(["zsh"]);
    expect(code).toBe(0);
    expect(out.startsWith("#compdef omega")).toBe(true);
  });

  it("prints the fish script", async () => {
    const { out, code } = await run(["fish"]);
    expect(code).toBe(0);
    expect(out).toContain("__fish_use_subcommand");
  });

  it("rejects an unknown shell to stderr with exit 2", async () => {
    const { out, err, code } = await run(["powershell"]);
    expect(code).toBe(2);
    expect(out).toBe("");
    expect(err).toContain("Unknown shell: powershell");
  });
});

describe("completionsCommand — help and install", () => {
  it("bare invocation prints usage", async () => {
    const { out, code } = await run([]);
    expect(code).toBe(0);
    expect(out).toContain("omega completions <bash|zsh|fish>");
  });

  it("install prints instructions for all shells", async () => {
    const { out, code } = await run(["install"]);
    expect(code).toBe(0);
    expect(out).toContain("bash:");
    expect(out).toContain("zsh:");
    expect(out).toContain("fish:");
    expect(out).toContain("omega.fish");
  });

  it("install <shell> narrows to one shell", async () => {
    const { out } = await run(["install", "fish"]);
    expect(out).toContain("fish:");
    expect(out).not.toContain("~/.bashrc");
  });

  it("install rejects an unknown shell", async () => {
    const { err, code } = await run(["install", "csh"]);
    expect(code).toBe(2);
    expect(err).toContain("Unknown shell: csh");
  });

  it("install instructions name the --continue dynamic feature", () => {
    expect(completionInstallInstructions()).toContain("--continue");
  });
});

describe("completionsCommand — dynamic --continue session titles", () => {
  it("lists titled sessions for this project, newest first, deduped", async () => {
    const store = fakeStore([
      sessionRecord("chat-1", "proj", "parser fix", "2026-07-01T00:00:00.000Z"),
      sessionRecord("chat-2", "proj", "billing metering", "2026-07-03T00:00:00.000Z"),
      sessionRecord("chat-3", "proj", undefined, "2026-07-02T00:00:00.000Z"),
      sessionRecord("chat-4", "other-proj", "not mine", "2026-07-04T00:00:00.000Z")
    ]);
    const { out, code } = await run(["__continue", "--project", "proj"], store);
    expect(code).toBe(0);
    const lines = out.split("\n").filter(Boolean);
    // newest-first (chatSessionSummaries sorts by createdAt desc); untitled + other-project excluded.
    expect(lines).toEqual(["billing metering", "parser fix"]);
  });

  it("stays completely silent when the store throws (a hook must never emit noise)", async () => {
    const throwing = {
      async list() { throw new Error("store down"); }
    } as unknown as DurableRunStore;
    const { out, err, code } = await run(["__continue", "--project", "proj"], throwing);
    expect(code).toBe(0);
    expect(out).toBe("");
    expect(err).toBe("");
  });

  it("never creates a session store in the folder TAB is pressed in", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "omega-completions-continue-"));
    try {
      const { out, err, code } = await run(["__continue", "--workspace", workspace]);
      expect({ out, err, code }).toEqual({ out: "", err: "", code: 0 });
      expect(await readdir(workspace)).toEqual([]);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("prints nothing when no sessions are titled", async () => {
    const store = fakeStore([sessionRecord("chat-1", "proj", undefined, "2026-07-01T00:00:00.000Z")]);
    const { out, code } = await run(["__continue", "--project", "proj"], store);
    expect(code).toBe(0);
    expect(out).toBe("");
  });
});

/**
 * Anti-drift contract: the completion registry must cover EXACTLY the top-level commands the CLI
 * dispatches in `main()`. Extract every `command === "<x>"` token from the main() body and compare
 * to the registry's canonical+alias set. A new `omega <command>` (or a removed one) without a
 * matching registry change fails here — the completion surface can never silently rot.
 */
describe("completion registry vs CLI dispatch (drift guard)", () => {
  it("covers exactly the commands main() dispatches", () => {
    const src = readFileSync(path.join(here, "cli-main.ts"), "utf8");
    const start = src.indexOf("export async function main(");
    const end = src.indexOf("async function runSpec(", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const body = src.slice(start, end);

    const dispatch = new Set<string>();
    for (const match of body.matchAll(/command === "([^"]+)"/g)) {
      const token = match[1]!;
      if (!token.startsWith("-")) {
        dispatch.add(token);
      }
    }
    const registry = completionCommandTokens();

    const missingFromRegistry = [...dispatch].filter((t) => !registry.has(t)).sort();
    const extraInRegistry = [...registry].filter((t) => !dispatch.has(t)).sort();
    expect({ missingFromRegistry, extraInRegistry }).toEqual({ missingFromRegistry: [], extraInRegistry: [] });
  });

  it("the CLI actually dispatches the completions command", () => {
    const src = readFileSync(path.join(here, "cli-main.ts"), "utf8");
    expect(src).toContain('command === "completions"');
    expect(src).toContain("completionsCommand(args.slice(1))");
    expect(COMPLETION_SPEC.commands.some((c) => c.name === "completions")).toBe(true);
  });
});
