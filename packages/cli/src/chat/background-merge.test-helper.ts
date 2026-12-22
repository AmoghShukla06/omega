import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent, ToolCall } from "@omega/core";

const SKEPTIC = 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}';

export function git(cwd: string, ...args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function writeFiles(root: string, files: Readonly<Record<string, string | Uint8Array>>): void {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
}

export function gitWorkspace(files: Readonly<Record<string, string | Uint8Array>>): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-merge-ws-")));
  git(root, "init", "-q");
  git(root, "config", "user.email", "omega-test@example.invalid");
  git(root, "config", "user.name", "Omega Test");
  writeFiles(root, files);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "fixture");
  return root;
}

/**
 * Plays the whole `/merge-task` story: a coder lane writes `lane` files into its checkout, then the turn that got the
 * merge prompt makes the `merge` tool calls, and any other turn the `other` ones.
 */
export class LaneMergeProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  checkout = "";
  mergePrompt = "";
  /** What each foreground turn's tools answered, by turn kind. */
  readonly results: { readonly turn: "merge" | "other"; readonly text: string }[] = [];

  constructor(private readonly script: {
    readonly lane: (checkout: string) => void;
    readonly merge?: (checkout: string) => readonly Omit<ToolCall, "id">[];
    readonly other?: (checkout: string) => readonly Omit<ToolCall, "id">[];
  }) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.agent.id.includes("skeptic") || request.agent.id.includes("verifier")) return { content: SKEPTIC };
    const texts = request.messages.map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content));
    const lastUser = request.messages.map((message) => message.role).lastIndexOf("user");
    if (request.agent.id.startsWith("chat-sub-")) {
      const checkout = /^Worktree path: (.+)$/mu.exec(texts.join("\n"))?.[1];
      if (checkout !== undefined && checkout !== this.checkout) {
        this.checkout = checkout;
        this.script.lane(checkout);
      }
      return { content: "lane finished" };
    }
    const turn = (texts[lastUser] ?? "").includes("Review this background-lane artifact") ? "merge" : "other";
    if (turn === "merge") this.mergePrompt = texts[lastUser]!;
    if (lastUser < request.messages.length - 1) {
      this.results.push({ turn, text: texts.slice(lastUser + 1).join("\n") });
      return { content: "turn finished" };
    }
    const calls = this.script[turn]?.(this.checkout) ?? [];
    return calls.length === 0
      ? { content: "nothing to do" }
      : { content: "", toolCalls: calls.map((call, index) => ({ ...call, id: `${turn}-${index}` })) };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall } as ModelStreamEvent;
    if (response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}
