import { createHash } from "node:crypto";
import { createAgentBuilderPlanFromBrief } from "@omega/core";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";
import { writeOut } from "./utils.js";

const BUILD_PROTOCOL = "omega-chat-agent-build/v0";
const BUILD_TARGETS = ["omega.agent.json", "omega.workflow.json"] as const;

type BuildTarget = (typeof BUILD_TARGETS)[number];

export interface BuildAgentSandbox {
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
}

export interface BuildAgentSlashCommandInput {
  readonly sandbox: BuildAgentSandbox;
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getModel: () => string;
  readonly confirm?: (request: ChatConfirmRequest) => Promise<boolean>;
}

interface BuildDraftFile {
  readonly path: BuildTarget;
  readonly content: string;
  readonly existed: boolean;
  readonly contentHash: string;
}

interface BuildDraft {
  readonly brief: string;
  readonly agent: ReturnType<typeof createAgentBuilderPlanFromBrief>["agent"];
  readonly workflow: ReturnType<typeof createAgentBuilderPlanFromBrief>["workflow"];
  readonly files: readonly BuildDraftFile[];
  readonly draftHash: string;
  readonly tools: readonly string[];
  readonly risks: readonly string[];
}

export function createBuildAgentSlashCommand<Ctx>(
  input: BuildAgentSlashCommandInput,
): ChatSlashCommand<Ctx> {
  return {
    name: "/build",
    summary: "draft an agent from a brief, review the files and confirm before writing",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => slashToken(line) === "/build",
    run: async (line) => {
      const brief = line
        .trim()
        .split(/\s+/)
        .slice(1)
        .filter((arg) => arg !== "--json")
        .join(" ")
        .trim();
      if (brief.length === 0) {
        writeOut(
          input.io,
          input.json
            ? `${JSON.stringify({ build: "error", error: "usage: /build <what the agent should do>" })}\n`
            : "\n  Usage: /build <what the agent should do>\n",
        );
        return;
      }

      let draft: BuildDraft;
      try {
        draft = await createBuildDraft(input, brief);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        writeOut(
          input.io,
          input.json
            ? `${JSON.stringify({ build: "error", error: detail })}\n`
            : `\n  Could not draft the agent: ${sanitizeExternalTerminalText(detail)}\n`,
        );
        return;
      }

      writeBuildDraft(input, draft);
      if (input.json || input.confirm === undefined) {
        writeBuildOutcome(input, draft, {
          status: "drafted",
          reason: input.json
            ? "confirmation required; no files were written"
            : "no interactive confirmation is available; no files were written",
        });
        return;
      }

      const approved = await input
        .confirm({
          command: `write the generated agent files (${draft.files.map((file) => file.path).join(", ")})`,
          risk: draft.files.some((file) => file.existed) ? "high" : "moderate",
          kind: "file_edit",
          tool: "agent_build",
          grants: [],
          workspaceContained: true,
          detail: buildConfirmationDetail(draft),
        })
        .catch(() => false);
      if (!approved) {
        writeBuildOutcome(input, draft, {
          status: "declined",
          reason: "the draft was not written",
        });
        return;
      }

      const currentHash = await currentDraftHash(input.sandbox, draft.files);
      if (currentHash !== draft.draftHash) {
        writeBuildOutcome(input, draft, {
          status: "stale",
          reason: "target files changed after the draft was shown; nothing was written",
        });
        return;
      }

      try {
        for (const file of draft.files) {
          await input.sandbox.writeFile(file.path, file.content);
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        writeBuildOutcome(input, draft, {
          status: "failed",
          reason: `write failed: ${sanitizeExternalTerminalText(detail)}`,
        });
        return;
      }
      writeBuildOutcome(input, draft, { status: "written" });
    },
  };
}

async function createBuildDraft(
  input: BuildAgentSlashCommandInput,
  brief: string,
): Promise<BuildDraft> {
  const plan = createAgentBuilderPlanFromBrief(brief, {
    model: input.getModel(),
  });
  const files = await Promise.all([
    snapshotTarget(input.sandbox, "omega.agent.json", jsonContent(plan.agent)),
    snapshotTarget(input.sandbox, "omega.workflow.json", jsonContent(plan.workflow)),
  ]);
  const risks = [
    ...(files.some((file) => file.existed)
      ? ["Existing target files will be replaced only after explicit approval."]
      : []),
    `The generated agent uses a ${plan.agent.sandbox?.mode ?? "none"} sandbox; review its permissions before running it.`,
    ...(plan.tools.length > 0
      ? ["Generated tools are declarations; review each connector before production use."]
      : []),
  ];
  return {
    brief,
    agent: plan.agent,
    workflow: plan.workflow,
    files,
    draftHash: hashDraft(files),
    tools: plan.tools,
    risks,
  };
}

async function snapshotTarget(
  sandbox: BuildAgentSandbox,
  path: BuildTarget,
  content: string,
): Promise<BuildDraftFile> {
  try {
    const existing = await sandbox.readFile(path);
    return { path, content, existed: true, contentHash: hashText(existing) };
  } catch {
    return { path, content, existed: false, contentHash: hashText("") };
  }
}

async function currentDraftHash(
  sandbox: BuildAgentSandbox,
  files: readonly BuildDraftFile[],
): Promise<string> {
  const current = await Promise.all(
    files.map(async (file) => {
      try {
        return { ...file, existed: true, contentHash: hashText(await sandbox.readFile(file.path)) };
      } catch {
        return { ...file, existed: false, contentHash: hashText("") };
      }
    }),
  );
  return hashDraft(current);
}

function hashDraft(
  files: readonly Pick<BuildDraftFile, "path" | "existed" | "contentHash">[],
): string {
  // Primitives only: JSON.stringify of an object would consult a callable Object.prototype.toJSON.
  return hashText(
    files
      .map((file) =>
        [JSON.stringify(file.path), String(file.existed), JSON.stringify(file.contentHash)].join(
          ",",
        ),
      )
      .join("\n"),
  );
}

function hashText(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function jsonContent(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function buildConfirmationDetail(draft: BuildDraft): string {
  return [
    `Agent: ${draft.agent.name} (${draft.agent.id})`,
    `Model: ${draft.agent.model}`,
    `Files: ${draft.files.map((file) => `${file.existed ? "overwrite" : "create"} ${file.path}`).join(", ")}`,
    `Tools: ${draft.tools.length > 0 ? draft.tools.join(", ") : "none"}`,
    `Risks: ${draft.risks.join(" ")}`,
    `Draft hash: ${draft.draftHash}`,
  ].join("\n");
}

function writeBuildDraft(input: BuildAgentSlashCommandInput, draft: BuildDraft): void {
  const lines = [
    `\n  Agent draft: ${sanitizeExternalTerminalText(draft.agent.name)} (${sanitizeExternalTerminalText(draft.agent.id)})`,
    `  Brief: ${sanitizeExternalTerminalText(draft.brief)}`,
    `  Model: ${sanitizeExternalTerminalText(draft.agent.model)}`,
    `  Tools: ${draft.tools.length > 0 ? draft.tools.map(sanitizeExternalTerminalText).join(", ") : "none"}`,
    "  Files:",
  ];
  for (const file of draft.files) {
    lines.push(`    ${file.existed ? "~" : "+"} ${file.path}${file.existed ? " (overwrite)" : ""}`);
  }
  lines.push(
    "  Risks:",
    ...draft.risks.map((risk) => `    - ${sanitizeExternalTerminalText(risk)}`),
  );
  lines.push(
    `  Draft hash: ${draft.draftHash}`,
    "  Nothing is written until you confirm this draft.",
  );
  if (!input.json) writeOut(input.io, `${lines.join("\n")}\n`);
}

function writeBuildOutcome(
  input: BuildAgentSlashCommandInput,
  draft: BuildDraft,
  outcome: {
    readonly status: "drafted" | "declined" | "stale" | "written" | "failed";
    readonly reason?: string;
  },
): void {
  if (input.json) {
    writeOut(
      input.io,
      `${JSON.stringify({
        build: {
          protocol: BUILD_PROTOCOL,
          status: outcome.status,
          agent: { id: draft.agent.id, name: draft.agent.name, model: draft.agent.model },
          brief: draft.brief,
          tools: draft.tools,
          files: draft.files.map((file) => ({ path: file.path, overwrite: file.existed })),
          risks: draft.risks,
          draftHash: draft.draftHash,
          ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
        },
      })}\n`,
    );
    return;
  }
  if (outcome.status === "written") {
    writeOut(
      input.io,
      `\n  Agent draft written: ${draft.files.map((file) => file.path).join(", ")}\n  Next: inspect the generated files before running the workflow.\n`,
    );
    return;
  }
  writeOut(input.io, `\n  Agent draft not written: ${outcome.reason ?? "unknown reason"}\n`);
}
