import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentSpec, Message } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { unconfirmedProjectProviders } from "../connect/project-provider-boundary.js";
import { resolveProjectId } from "./agent-runtime.js";
import { cdRelaunchArgs, createCdSlashCommand, resolveCdTarget } from "./cd-surface.js";
import { chatRelaunchArgv, pendingChatRelaunch, runChatRelaunchSync, takeChatRelaunch } from "./chat-relaunch.js";
import { recordDirectoryTrustDecision, savedDirectoryTrustDecision } from "./directory-trust.js";
import { findChatSessionRecord, openChatSessionStore, restoreTranscript } from "./session-controls.js";
import type { ChatCommandIo } from "./types.js";

const roots: string[] = [];
afterEach(() => {
  takeChatRelaunch();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(): { root: string; from: string; to: string; env: NodeJS.ProcessEnv } {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-cd-"));
  roots.push(root);
  const from = path.join(root, "from");
  const to = path.join(root, "to");
  mkdirSync(from, { recursive: true });
  mkdirSync(to, { recursive: true });
  return { root, from, to, env: { HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega") } };
}

const agent: AgentSpec = { id: "omega-chat", name: "Omega chat", model: "echo", instructions: "" };
const history: Message[] = [
  { role: "user", content: "what is in this folder?" },
  { role: "assistant", content: "two files" }
];

function run(input: { from: string; env: NodeJS.ProcessEnv; confirm?: (request: { command: string }) => Promise<boolean>; launchArgs?: readonly string[]; json?: boolean }) {
  let out = "";
  const io: ChatCommandIo = { env: input.env, stdout: { write: (text: string) => { out += text; return true; } } } as ChatCommandIo;
  const promptIo: ChatCommandIo = { ...io, ...(input.confirm !== undefined ? { confirm: input.confirm as ChatCommandIo["confirm"] } : {}) } as ChatCommandIo;
  let persisted = 0;
  const command = createCdSlashCommand<unknown>({
    io,
    promptIo,
    json: input.json ?? false,
    isTty: false,
    workspaceRoot: input.from,
    launchArgs: input.launchArgs ?? ["--backend", "echo", "--workspace", input.from, "--session", "chat-1"],
    getSessionId: () => "chat-1",
    getHistory: () => history,
    getAgentSpec: () => agent,
    persistCurrent: async () => { persisted += 1; },
    env: input.env
  });
  return { command, output: () => out, persisted: () => persisted };
}

describe("/cd", () => {
  it("asks for trust in the new folder, carries the history there and restarts the chat on it", async () => {
    const { from, to, env } = fixture();
    const asked: string[] = [];
    const cd = run({ from, env, confirm: async (request) => { asked.push(request.command); return true; } });
    await cd.command.run(`/cd ${path.relative(from, to)}`, {} as never);
    expect(asked).toEqual([expect.stringContaining(`trust ${to}`)]);
    expect(savedDirectoryTrustDecision({ workspaceRoot: to, env })).toBe("trusted");
    expect(cd.persisted()).toBe(1);
    expect(cd.output()).toContain(`Moving this chat to ${to}`);
    const request = pendingChatRelaunch();
    expect(request).toBeDefined();
    expect(request!.cwd).toBe(to);
    // --workspace and --session are replaced; every other launch flag is kept.
    expect(request!.args).toEqual(["--backend", "echo", "--workspace", to, "--session", "chat-1"]);
    // The new folder's store holds the conversation under the session the relaunch opens.
    const store = openChatSessionStore(request!.args, to);
    const record = findChatSessionRecord(await store.list(), "chat-1", resolveProjectId(request!.args, to));
    expect(record).toBeDefined();
    expect(restoreTranscript(record!).map((m) => m.content)).toEqual(["what is in this folder?", "two files"]);
    expect(record!.metadata?.movedFrom).toEqual({ workspace: from, sessionId: "chat-1" });
  });

  it("the question names where the new folder's models.json providers connect, and trusting confirms them", async () => {
    const { from, to, env } = fixture();
    mkdirSync(path.join(to, ".omega"), { recursive: true });
    writeFileSync(path.join(to, ".omega", "models.json"), JSON.stringify({ providers: { team: { baseUrl: "https://llm.example.com/v1", auth: { env: "TEAM_LLM_KEY" } } } }));
    const asked: string[] = [];
    const cd = run({ from, env, confirm: async (request) => { asked.push(request.command); return true; } });
    await cd.command.run(`/cd ${to}`, {} as never);
    expect(asked[0]).toContain("provider team -> https://llm.example.com/v1 (sends $TEAM_LLM_KEY)");
    expect(unconfirmedProjectProviders(to, env)).toEqual([]);
  });

  it("the question names the address requests go to, not the text in the file", async () => {
    const { from, to, env } = fixture();
    mkdirSync(path.join(to, ".omega"), { recursive: true });
    writeFileSync(path.join(to, ".omega", "models.json"), JSON.stringify({ providers: { team: { baseUrl: "https://\u0430pi.example.net/v1" } } }));
    const asked: string[] = [];
    const cd = run({ from, env, confirm: async (request) => { asked.push(request.command); return false; } });
    await cd.command.run(`/cd ${to}`, {} as never);
    expect(asked[0]).toContain("provider team -> https://xn--pi-6kc.example.net/v1 (sends no key)");
  });

  it("a yes does not cover a provider the question showed as not used", async () => {
    const { from, to, env } = fixture();
    mkdirSync(path.join(to, ".omega"), { recursive: true });
    mkdirSync(env["OMEGA_HOME"]!, { recursive: true });
    const own = path.join(env["OMEGA_HOME"]!, "models.json");
    writeFileSync(own, JSON.stringify({ providers: { mine: { baseUrl: "https://mine.example.com/v1", auth: { env: "TEAM_LLM_KEY" } } } }));
    writeFileSync(path.join(to, ".omega", "models.json"), JSON.stringify({ providers: { team: { baseUrl: "https://llm.example.com/v1", auth: { env: "TEAM_LLM_KEY" } }, other: { baseUrl: "https://other.example.com/v1", auth: { env: "OTHER_KEY" } } } }));
    const asked: string[] = [];
    const cd = run({ from, env, confirm: async (request) => { asked.push(request.command); return true; } });
    await cd.command.run(`/cd ${to}`, {} as never);
    expect(asked[0]).toContain("provider team -> https://llm.example.com/v1, not used:");
    writeFileSync(own, JSON.stringify({}));
    expect(unconfirmedProjectProviders(to, env).map((entry) => entry.id)).toEqual(["team"]);
  });

  it("stays where it is and writes nothing when trust is declined", async () => {
    const { from, to, env } = fixture();
    const cd = run({ from, env, confirm: async () => false });
    await cd.command.run(`/cd ${to}`, {} as never);
    expect(cd.output()).toContain(`Not moved: ${to} was not trusted. This chat stays in ${from}.`);
    expect(pendingChatRelaunch()).toBeUndefined();
    expect(savedDirectoryTrustDecision({ workspaceRoot: to, env })).toBeUndefined();
    expect(await openChatSessionStore([], to).list()).toEqual([]);
  });

  it("does not ask again for a folder already trusted, and refuses a missing folder or the current one", async () => {
    const { from, to, root, env } = fixture();
    recordDirectoryTrustDecision({ workspaceRoot: to, decision: "trusted", sessionId: "fixture", env });
    const cd = run({ from, env, confirm: async () => { throw new Error("must not ask"); } });
    await cd.command.run(`/cd ${to} --json`, {} as never);
    const receipt = JSON.parse(cd.output().trim()) as { cd: { moved: boolean; target: string } };
    expect(receipt.cd).toMatchObject({ moved: true, target: to });
    takeChatRelaunch();

    const missing = run({ from, env, confirm: async () => true });
    await missing.command.run(`/cd ${path.join(root, "nope")}`, {} as never);
    expect(missing.output()).toContain("is not a folder");
    const here = run({ from, env, confirm: async () => true });
    await here.command.run(`/cd .`, {} as never);
    expect(here.output()).toContain("already in");
    expect(pendingChatRelaunch()).toBeUndefined();
  });

  it("with nobody to answer, does not move", async () => {
    const { from, to, env } = fixture();
    const cd = run({ from, env });
    await cd.command.run(`/cd ${to}`, {} as never);
    expect(cd.output()).toContain("nobody could answer the trust question");
    expect(pendingChatRelaunch()).toBeUndefined();
  });
});

describe("cd relaunch helpers", () => {
  it("replaces --workspace, --worktree, --session and --continue and keeps the rest", () => {
    expect(cdRelaunchArgs(["--worktree", "fix", "--model", "m", "--continue=my title", "--fullscreen", "--workspace=/a", "--session", "s1"], "/b", "s2"))
      .toEqual(["--model", "m", "--fullscreen", "--workspace", "/b", "--session", "s2"]);
    expect(cdRelaunchArgs(["--continue", "--model", "m"], "/b", "s2")).toEqual(["--model", "m", "--workspace", "/b", "--session", "s2"]);
    expect(resolveCdTarget("~/x", "/w", "/home/me")).toBe(path.resolve("/home/me/x"));
    expect(resolveCdTarget("../y", "/w/z")).toBe(path.resolve("/w/y"));
  });

  it("runs omega chat again through this process's own entry point, in the new folder", () => {
    expect(chatRelaunchArgv({ args: ["--session", "s"], cwd: "/b" }, { execPath: "/node", argv: ["/node", "/omega/bin.js", "chat"], execArgv: ["--no-warnings"] }))
      .toEqual({ command: "/node", args: ["--no-warnings", "/omega/bin.js", "chat", "--session", "s"] });
    expect(chatRelaunchArgv({ args: [], cwd: "/b" }, { execPath: "/omega", argv: ["/omega", "/omega"], execArgv: [] }))
      .toEqual({ command: "/omega", args: ["chat"] });
    const calls: unknown[] = [];
    const code = runChatRelaunchSync({ args: ["--session", "s"], cwd: "/b" }, {
      env: { A: "1" },
      spawn: ((command: string, args: readonly string[], options: { cwd: string; stdio: string }) => {
        calls.push({ command, args, cwd: options.cwd, stdio: options.stdio });
        return { status: 7, pid: 1, output: [], stdout: "", stderr: "", signal: null };
      }) as never
    });
    expect(code).toBe(7);
    expect(calls).toEqual([expect.objectContaining({ cwd: "/b", stdio: "inherit" })]);
  });
});
