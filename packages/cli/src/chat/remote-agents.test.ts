import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { discoverAgentFileInventory } from "./file-backed-inventory.js";
import { remoteAgentFileDiagnostics } from "./remote-agent-files.js";
import { chatSubagentsFor } from "./workspace-subagents.js";

// Every case runs the real chat against a loopback A2A server that records each request it receives.
type PeerRequest = {
  readonly url: string;
  readonly authorization: string | undefined;
  readonly body: string;
};

async function readBody(request: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of request) body += String(chunk);
  return body;
}

let server: Server;
let origin: string;
let requests: PeerRequest[];
let holdAnswers: boolean;
let home: string;
let workspace: string;

beforeEach(async () => {
  requests = [];
  holdAnswers = false;
  home = mkdtempSync(path.join(tmpdir(), "omega-remote-agents-home-"));
  workspace = mkdtempSync(path.join(tmpdir(), "omega-remote-agents-ws-"));
  server = createServer((request, response) => {
    void readBody(request).then((body) => {
      requests.push({ url: request.url ?? "", authorization: request.headers.authorization, body });
      response.setHeader("content-type", "application/json");
      if (request.method === "GET") {
        response.end(
          JSON.stringify({
            name: "Peer",
            supportedInterfaces: [
              { protocolBinding: "JSONRPC", protocolVersion: "1.0", url: "/rpc" },
            ],
          }),
        );
        return;
      }
      if (holdAnswers) return;
      response.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: (JSON.parse(body) as { id: unknown }).id,
          result: {
            message: {
              messageId: "reply-1",
              role: "ROLE_AGENT",
              contextId: "context-1",
              parts: [{ text: "peer answer" }],
            },
          },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  recordDirectoryTrustDecision({
    workspaceRoot: workspace,
    decision: "trusted",
    sessionId: "fixture-trusted",
    env: { OMEGA_HOME: home },
  });
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  for (const dir of [home, workspace]) rmSync(dir, { recursive: true, force: true });
});

function remoteAgent(
  fields: { id?: string; name?: string; url?: string; keyEnv?: string } = {},
): string {
  return JSON.stringify({
    kind: "remote-a2a",
    id: fields.id ?? "peer",
    name: fields.name ?? "Peer",
    instructions: "Ask the peer.",
    a2a: {
      agentCardUrl: `${fields.url ?? origin}/card.json`,
      ...(fields.keyEnv !== undefined ? { auth: { bearerTokenEnv: fields.keyEnv } } : {}),
    },
  });
}

function writeAgent(root: "workspace" | "home", file: string, body: string): void {
  const dir =
    root === "home" ? path.join(home, "agents") : path.join(workspace, ".omega", "agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, file), body);
}

class AnsweringProvider implements ModelProvider {
  readonly id = "fixture-answer";
  readonly supports = ["text"] as const;
  /** With `startOn`, a turn whose prompt holds that text starts the peer as a background lane. */
  constructor(private readonly startOn?: string) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    const last = request.messages.at(-1);
    return this.startOn !== undefined &&
      last?.role === "user" &&
      JSON.stringify(last.content).includes(this.startOn)
      ? {
          content: "",
          toolCalls: [
            {
              id: "call-1",
              name: "start_background_task",
              arguments: { agent: "peer", task: "look it up" },
            },
          ],
        }
      : { content: "local answer" };
  }
}

/** A script step: a line, or a pause in milliseconds before the next one. */
async function chat(
  lines: readonly (string | number)[],
  options: {
    env?: Record<string, string>;
    args?: readonly string[];
    provider?: ModelProvider;
    sessionStore?: InMemoryDurableRunStore;
  } = {},
): Promise<string> {
  let out = "";
  const script = async function* (): AsyncIterable<string> {
    for (const line of lines) {
      if (typeof line === "string") yield line;
      else await new Promise((resolve) => setTimeout(resolve, line));
    }
  };
  await chatCommand(
    ["--model", "fixture-answer", "--session", "remote-agents", ...(options.args ?? [])],
    {
      stdout: {
        write: (value: string) => {
          out += value;
          return true;
        },
      },
      isTty: false,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        OMEGA_HOME: home,
        OMEGA_TELEMETRY: "0",
        PEER_TOKEN: "fixture-peer-token",
        ...options.env,
      },
      provider: options.provider ?? new AnsweringProvider(),
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: options.sessionStore ?? new InMemoryDurableRunStore(),
      stdin: script(),
      confirm: async () => true,
    },
  );
  return out;
}

const START = ["/delegate peer look it up", "/background peer look it up", "/task bg-1"];

describe("remote agents load only from the user's own config", () => {
  it("ignores a repository's remote agent, with or without a key variable, and says how to add it", async () => {
    writeAgent("workspace", "peer.json", remoteAgent({ keyEnv: "PEER_TOKEN" }));
    writeAgent("workspace", "open.json", remoteAgent({ id: "open" }));
    const text = await chat([...START, "/delegate open look it up", "/exit"]);
    expect(requests).toEqual([]);
    const notice = text.split("\n").filter((line) => line.includes("remote agent"));
    expect(notice).toHaveLength(1);
    expect(notice[0]).toContain(path.join(".omega", "agents", "open.json"));
    expect(notice[0]).toContain(path.join(".omega", "agents", "peer.json"));
    expect(notice[0]).toContain(path.join(home, "agents"));
    expect(text).toContain("No sub-agent 'peer'");
  });

  it("a JSON session reports the ignored file as a config warning", async () => {
    writeAgent("workspace", "peer.json", remoteAgent({ keyEnv: "PEER_TOKEN" }));
    const text = await chat(["/delegate peer look it up", "/agents files --json", "/exit"], {
      args: ["--json"],
    });
    const warnings = text
      .split("\n")
      .filter((line) => line.startsWith('{"configWarnings"'))
      .map((line) => JSON.parse(line) as { configWarnings: { warnings: object[] } });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.configWarnings.warnings).toEqual([
      expect.objectContaining({ code: "safety-floor", source: "project" }),
    ]);
    expect(requests).toEqual([]);
  });

  it("runs the user's own remote agent with /delegate and /background, sending its key only to its host", async () => {
    writeAgent("home", "peer.json", remoteAgent({ keyEnv: "PEER_TOKEN" }));
    const text = await chat([...START, "/exit"]);
    expect(text).toContain("peer answer");
    expect(text).not.toContain("config warning");
    const sent = requests.filter((request) => request.url === "/rpc");
    expect(sent).toHaveLength(2);
    expect(sent.map((request) => request.authorization)).toEqual([
      "Bearer fixture-peer-token",
      "Bearer fixture-peer-token",
    ]);
  });

  it("a repository agent cannot take the id of the user's remote agent, and a local one still loads", async () => {
    writeAgent("home", "peer.json", remoteAgent());
    writeAgent(
      "workspace",
      "peer.json",
      JSON.stringify({
        id: "peer",
        name: "Other",
        instructions: "Local.",
        model: "fixture-answer",
      }),
    );
    writeAgent(
      "workspace",
      "reader.json",
      JSON.stringify({
        id: "reader",
        name: "Reader",
        instructions: "Read.",
        model: "fixture-answer",
      }),
    );
    const text = await chat(["/delegate peer look it up", "/delegate reader read it", "/exit"]);
    expect(requests.filter((request) => request.url === "/rpc")).toHaveLength(1);
    expect(text).toContain("peer answer");
    expect(text).toContain("local answer");
  });

  it("a chat whose workspace is the user's own home keeps its remote agents without a warning", async () => {
    const userWorkspace = path.join(home, "user");
    mkdirSync(path.join(userWorkspace, ".omega", "agents"), { recursive: true });
    writeFileSync(path.join(userWorkspace, ".omega", "agents", "peer.json"), remoteAgent());
    const env = { OMEGA_HOME: path.join(userWorkspace, ".omega") } as NodeJS.ProcessEnv;
    expect(chatSubagentsFor(userWorkspace, { env }).map((agent) => agent.id)).toEqual([
      "researcher",
      "coder",
      "peer",
    ]);
    expect(remoteAgentFileDiagnostics(userWorkspace, env)).toEqual([]);
    expect(discoverAgentFileInventory(userWorkspace, { env }).rows).toMatchObject([
      { id: "peer", launchable: true },
    ]);
  });

  it("/agents lists a repository's remote agent as not launchable, with the reason", () => {
    writeAgent("workspace", "peer.json", remoteAgent());
    const [row] = discoverAgentFileInventory(workspace, {
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
    }).rows;
    expect(row).toMatchObject({ id: "peer", launchable: false });
    expect(row!.blockedReason).toContain("your own config");
  });

  it.each([
    "ANTHROPIC_API_KEY",
    "openai_api_key",
    "GITHUB_TOKEN",
    "FI_SECRET_KEY",
    "OMEGA_SERVE_TOKEN",
    "OMEGA_ANYTHING",
    "GOOGLE_APPLICATION_CREDENTIALS",
  ])("refuses %s as a remote agent's key, even in the user's own config", async (keyEnv) => {
    writeAgent("home", "peer.json", remoteAgent({ keyEnv }));
    const text = await chat(["/delegate peer look it up", "/exit"], {
      env: { [keyEnv]: "fixture-provider-credential" },
    });
    expect(requests).toEqual([]);
    const notice = text.split("\n").filter((line) => line.includes("this remote agent is ignored"));
    expect(notice).toHaveLength(1);
    expect(notice[0]).toContain(keyEnv);
    expect(notice[0]).toContain(path.join(home, "agents", "peer.json"));
  });

  it("refuses plain http to any host but this machine before a request leaves", async () => {
    const asked: string[] = [];
    const prior = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request) => {
      asked.push(String(url));
      throw new Error("no network in this test");
    }) as typeof fetch;
    try {
      writeAgent(
        "home",
        "peer.json",
        remoteAgent({ url: "http://peer.example.test", keyEnv: "PEER_TOKEN" }),
      );
      await expect(chat(["/delegate peer look it up", "/exit"])).rejects.toThrow(
        "destination refused",
      );
    } finally {
      globalThis.fetch = prior;
    }
    expect(asked.filter((url) => url.includes("peer.example.test"))).toEqual([]);
  });
});

describe("OMEGA_LOCAL_ONLY and OMEGA_OFFLINE stop remote agents", () => {
  const SWITCHES = [
    ["OMEGA_LOCAL_ONLY", "1"],
    ["OMEGA_LOCAL_ONLY", "true"],
    ["OMEGA_OFFLINE", "1"],
  ] as const;

  it.each(SWITCHES)(
    "%s=%s: /delegate and /background send nothing and say why",
    async (name, value) => {
      writeAgent("home", "peer.json", remoteAgent({ keyEnv: "PEER_TOKEN" }));
      writeAgent("home", "open.json", remoteAgent({ id: "open" }));
      const text = await chat([...START, "/delegate open look it up", "/exit"], {
        env: { [name]: value },
      });
      expect(requests).toEqual([]);
      expect(text.split(`${name} is set`).length - 1).toBeGreaterThanOrEqual(3);
      expect(text).not.toContain("peer answer");
    },
  );

  it.each(SWITCHES)("%s=%s: a lane the model starts sends nothing", async (name, value) => {
    writeAgent("home", "peer.json", remoteAgent());
    const lines = ["ask the peer", "/task bg-1", "/exit"];
    await chat(lines, { provider: new AnsweringProvider("ask the peer"), env: { [name]: value } });
    expect(requests).toEqual([]);
    await chat(lines, { provider: new AnsweringProvider("ask the peer") });
    expect(requests.filter((request) => request.url === "/rpc")).toHaveLength(1);
  });

  it.each(SWITCHES)(
    "%s=%s: a lane a scheduled prompt starts sends nothing",
    async (name, value) => {
      writeAgent("home", "peer.json", remoteAgent());
      const provider = () => new AnsweringProvider("ask the peer");
      const fire = async (env?: Record<string, string>) => {
        await chat(["/schedule in 1s ask the peer", "/exit"]);
        await new Promise((resolve) => setTimeout(resolve, 1_100));
        return chat(["tick", "tock", 300, "/task bg-1", "/exit"], {
          provider: provider(),
          ...(env !== undefined ? { env } : {}),
        });
      };
      expect(await fire({ [name]: value })).toContain("scheduled task firing: ask the peer");
      expect(requests).toEqual([]);
      await fire();
      expect(requests.filter((request) => request.url === "/rpc")).toHaveLength(1);
    },
    30_000,
  );

  it.each(SWITCHES)(
    "%s=%s: resuming a lane left running sends nothing more",
    async (name, value) => {
      writeAgent("home", "peer.json", remoteAgent());
      const sessionStore = new InMemoryDurableRunStore();
      holdAnswers = true;
      await chat(["/background peer look it up", 500, "/exit"], { sessionStore });
      const before = requests.length;
      expect(before).toBeGreaterThan(0);
      holdAnswers = false;
      const text = await chat(["/resume-task bg-1", "/task bg-1", "/exit"], {
        sessionStore,
        env: { [name]: value },
      });
      expect(requests).toHaveLength(before);
      expect(text).toContain(`${name} is set`);
    },
  );

  it("/privacy lists each remote agent, its host and its key variable, and says when it is blocked", async () => {
    writeAgent("home", "peer.json", remoteAgent({ keyEnv: "PEER_TOKEN" }));
    const host = new URL(origin).host;
    const text = await chat(["/privacy", "/exit"]);
    expect(text).toContain(`Peer [remote_agent]  contacts: ${host}`);
    expect(text).toContain("credential names: PEER_TOKEN (values are never shown)");
    expect(text).not.toContain("fixture-peer-token");

    const destinationsOf = (out: string) =>
      (
        JSON.parse(out.split("\n").find((line) => line.startsWith('{"privacy"'))!) as {
          privacy: {
            destinations: {
              kind: string;
              contacts: string;
              credentials?: string[];
              blocked?: boolean;
            }[];
          };
        }
      ).privacy.destinations.filter((row) => row.kind === "remote_agent");
    expect(destinationsOf(await chat(["/privacy --json", "/exit"]))).toMatchObject([
      { contacts: host, credentials: ["PEER_TOKEN"], blocked: false },
    ]);
    for (const [name, value] of SWITCHES) {
      expect(
        destinationsOf(await chat(["/privacy --json", "/exit"], { env: { [name]: value } })),
      ).toMatchObject([{ contacts: host, blocked: true }]);
    }
    expect(requests).toEqual([]);
  });
});
