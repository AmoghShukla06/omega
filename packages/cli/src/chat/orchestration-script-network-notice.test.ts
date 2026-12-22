import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelResponse,
  type ModelStreamEvent,
  type SandboxDockerProbe,
  type SandboxNetworkNoneHostInput,
} from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage } from "./tui/types.js";
import { chatNetworkNoneNotice, chatSandboxReceipt } from "./sandbox-policy.js";

const RESTRICTED_PROBE = () => ({
  ok: false as const,
  reason:
    "an unprivileged network namespace could not be created; this host restricts unprivileged user namespaces",
  restriction: { sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" },
});
const DOCKER_PRESENT: SandboxDockerProbe = { usable: true, serverVersion: "29.2.1" };
const DOCKER_ABSENT: SandboxDockerProbe = { usable: false, reason: "no docker executable on PATH" };
const ubuntu = (docker: SandboxDockerProbe): SandboxNetworkNoneHostInput => ({
  platform: "linux",
  probeNamespace: RESTRICTED_PROBE,
  probeDocker: () => docker,
});

class SilentProvider implements ModelProvider {
  readonly id = "ref1156-silent";
  readonly supports = ["text"] as const;
  async generate(): Promise<ModelResponse> {
    throw new Error("no model turn was expected");
  }
  async *stream(): AsyncIterable<ModelStreamEvent> {
    throw new Error("no model turn was expected");
  }
}

async function* lines(values: readonly string[]): AsyncIterable<string> {
  for (const value of values) yield value;
}
const created: string[] = [];
afterEach(async () => {
  await Promise.all(created.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const PROJECT_SPEC = JSON.stringify({ sandbox: { mode: "local", network: "none" } });
async function projectRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  created.push(root);
  await writeFile(path.join(root, "omega.agent.json"), PROJECT_SPEC);
  return root;
}
const formatterNotice = (host: SandboxNetworkNoneHostInput): string =>
  chatNetworkNoneNotice(chatSandboxReceipt("/", [], { networkHost: host }).networkNone)!;

async function lineNotice(host: SandboxNetworkNoneHostInput): Promise<string> {
  const root = await projectRoot("omega-ref1156-notice-");
  const output: string[] = [];
  await chatCommand(["--model", "fixture", "--session", "ref1156-notice"], {
    stdout: {
      write: (chunk: string) => {
        output.push(chunk);
        return true;
      },
    },
    isTty: true,
    provider: new SilentProvider(),
    workspace: root,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    stdin: lines(["/exit"]),
    sandboxNetworkHost: host,
  });
  return output.join("");
}

function handlers(messages: TuiMessage[]): TuiEventHandlers {
  return {
    onMessage: (message) => messages.push(message),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: () => {},
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
}

async function tuiNotice(host: SandboxNetworkNoneHostInput): Promise<string> {
  const root = await projectRoot("omega-ref1156-tui-notice-");
  const messages: TuiMessage[] = [];
  const controller: ChatTuiController = createLiveTuiController({
    io: {
      provider: new SilentProvider(),
      memory: new InMemoryMemoryStore(),
      workspace: root,
      sandboxNetworkHost: host,
    },
    args: ["--model", "fixture", "--no-society-auto"],
    workspaceRoot: root,
  });
  try {
    await controller.start(handlers(messages));
  } finally {
    if (controller.shutdown !== undefined) await controller.shutdown();
    else controller.stop();
  }
  return messages.find((message) => message.id === "sys-network-none")?.text ?? "";
}

const SCRIPT_OFF = "code scripts (orchestration scripts) run with the network off";
const CHAT_NET =
  "Chat's shell tool and ! commands, its web tools, MCP connectors and the model connection use this host's network.";

describe("startup network boundary wording", () => {
  it("line mode states that code scripts have network off and names chat network surfaces", async () => {
    const text = formatterNotice(ubuntu(DOCKER_ABSENT));
    expect(text).toContain(SCRIPT_OFF);
    expect(text).toContain(CHAT_NET);
    expect(text).toMatch(/Fix for that project: .*opt in to full network/u);
    expect(text).not.toContain("chat's own commands run with full network");
    expect(text).not.toMatch(/sysctl|sudo|host-wide/iu);
    const transcript = await lineNotice(ubuntu(DOCKER_ABSENT));
    const sandboxLines = transcript.split("\n").filter((line) => line.startsWith("  Sandbox:"));
    expect(sandboxLines).toHaveLength(1);
    expect(sandboxLines[0]).toContain("this project's shell commands are refused");
    expect(sandboxLines[0]).toContain("Details: omega doctor sandbox");
    expect(transcript).not.toContain("note: code scripts");
    expect(transcript).toContain("Setup is incomplete.");
    expect(transcript.indexOf(sandboxLines[0]!)).toBeLessThan(
      transcript.indexOf("Setup is incomplete."),
    );
  });

  it("line mode keeps the Docker branch while stating the same boundary", async () => {
    const text = formatterNotice(ubuntu(DOCKER_PRESENT));
    expect(text).toContain(SCRIPT_OFF);
    expect(text).toContain("omega init writes a docker sandbox here (Docker 29.2.1)");
    expect(text).toContain(CHAT_NET);
    const transcript = await lineNotice(ubuntu(DOCKER_PRESENT));
    expect(transcript.split("\n").filter((line) => line.startsWith("  Sandbox:"))).toHaveLength(1);
    expect(transcript).not.toContain("note: code scripts");
  });

  it("TUI displays the code-script boundary and chat network surfaces", async () => {
    const text = formatterNotice(ubuntu(DOCKER_ABSENT));
    expect(text).toContain(SCRIPT_OFF);
    expect(text).toContain(CHAT_NET);
    expect(text).toMatch(/Fix for that project: .*opt in to full network/u);
    expect(text).not.toContain("chat's own commands run with full network");
    expect(text).not.toMatch(/sysctl|sudo|host-wide/iu);
    const shown = await tuiNotice(ubuntu(DOCKER_ABSENT));
    expect(shown).toMatch(/^Sandbox: /u);
    expect(shown).not.toContain("\n");
    expect(shown).toContain("this project's shell commands are refused");
  });

  it("TUI keeps the Docker branch wording", async () => {
    const text = formatterNotice(ubuntu(DOCKER_PRESENT));
    expect(text).toContain("omega init writes a docker sandbox here (Docker 29.2.1)");
    expect(text).toContain(SCRIPT_OFF);
    const shown = await tuiNotice(ubuntu(DOCKER_PRESENT));
    expect(shown).toMatch(/^Sandbox: /u);
    expect(shown).not.toContain("note: code scripts");
  });

  it("the formatter has the same distinct script and chat network claims", () => {
    const report = chatSandboxReceipt("/", [], { networkHost: ubuntu(DOCKER_ABSENT) }).networkNone;
    const text = chatNetworkNoneNotice(report)!;
    expect(text).toContain("code scripts (orchestration scripts) run with the network off");
    expect(text).toContain(
      "Chat's shell tool and ! commands, its web tools, MCP connectors and the model connection use this host's network.",
    );
  });
});
