import type { ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import {
  colorizeUnifiedDiff,
  computeReviewDiff,
  parseReviewScope,
  type ReviewDiffResult,
  type ReviewScope
} from "./git-diff.js";
import { CHAT_DIFF_LEFT_OUT, chatDiffExclusions } from "./diff-exclusions.js";
import type { IndependentReviewRunner } from "./independent-review.js";

/** Cap the diff embedded in the review prompt so a huge diff cannot blow the model context. */
const REVIEW_DIFF_PROMPT_CHAR_CAP = 24_000;
/** Cap the on-screen colored diff so a large working tree doesn't flood the terminal. */
const REVIEW_DIFF_RENDER_LINE_CAP = 200;

/**
 * Resolve a `/review`-family argument body into a concrete review prompt. With a preset scope flag
 * (--uncommitted/--staged/--base/--commit) it computes the real git diff, renders it colorized to the
 * terminal (non-JSON, TTY), and embeds a capped copy in the prompt so the review is grounded in the
 * actual diff. Without a preset, or when git fails, it falls back fail-soft to the freeform prompt.
 */
interface ScopedReview {
  readonly prompt: string;
  readonly args: string;
}

/**
 * A freeform review resolves synchronously, exactly as before. A preset scope runs git OFF the event
 * loop (P2 — `execFileSync` froze the TUI for every diff and `--base` probe), so it resolves later.
 */
function buildScopedReview(
  io: ChatCommandIo,
  json: boolean,
  body: string,
  builder: (scope: string) => string
): ScopedReview | Promise<ScopedReview> {
  const scope: ReviewScope = parseReviewScope(body);
  if (scope.mode === "freeform") {
    return { prompt: builder(body), args: body };
  }
  return buildDiffScopedReview(io, json, scope, builder);
}

/** Continue with a scoped review now when it is already resolved, else once its diff arrives. */
function withScopedReview(
  scoped: ScopedReview | Promise<ScopedReview>,
  then: (scoped: ScopedReview) => void
): void | Promise<void> {
  return scoped instanceof Promise ? scoped.then(then) : then(scoped);
}

async function buildDiffScopedReview(
  io: ChatCommandIo,
  json: boolean,
  scope: ReviewScope,
  builder: (scope: string) => string
): Promise<ScopedReview> {
  const workspaceRoot = io.workspace ?? process.cwd();
  const result: ReviewDiffResult = await computeReviewDiff(workspaceRoot, scope, undefined, chatDiffExclusions(workspaceRoot));
  const scopeLabel = scope.ref !== undefined ? `${scope.mode} ${scope.ref}` : scope.mode;
  if (!result.ok || result.diff === undefined || result.diff.trim().length === 0) {
    if (!json) {
      const why = result.ok ? "the diff is empty" : (result.reason ?? "git diff unavailable");
      writeOut(io, `\n  /review ${scopeLabel}: ${why}; reviewing the freeform scope instead.\n`);
    }
    const fallbackScope = scope.rest.length > 0 ? scope.rest : `the ${scopeLabel} changes`;
    return { prompt: builder(fallbackScope), args: scopeLabel };
  }
  const stat = result.stat ?? { files: 0, insertions: 0, deletions: 0 };
  const statLabel = `${stat.files} file${stat.files === 1 ? "" : "s"}, +${stat.insertions}/-${stat.deletions}`;
  if (!json) {
    const color = io.isTty === true && io.color !== false;
    writeOut(io, `\n  review scope: ${scopeLabel} (${statLabel})\n`);
    // Cap the on-screen diff so a large working tree doesn't flood the terminal; the full diff still
    // rides into the model prompt (capped separately) and `/diff` / git tools can show the rest.
    const renderLines = result.diff.split("\n");
    const shown = renderLines.slice(0, REVIEW_DIFF_RENDER_LINE_CAP);
    writeOut(io, `${colorizeUnifiedDiff(shown.join("\n"), color)}\n`);
    if (renderLines.length > REVIEW_DIFF_RENDER_LINE_CAP) {
      writeOut(io, `  …  (${renderLines.length - REVIEW_DIFF_RENDER_LINE_CAP} more diff lines hidden — the review still sees the full diff)\n`);
    }
  }
  const focus = scope.rest.length > 0 ? `${scope.rest} (scope: ${scopeLabel})` : `the ${scopeLabel} diff below`;
  const cappedDiff = result.diff.length > REVIEW_DIFF_PROMPT_CHAR_CAP
    ? `${result.diff.slice(0, REVIEW_DIFF_PROMPT_CHAR_CAP)}\n… (diff truncated; use governed git tools to read the rest)`
    : result.diff;
  const prompt = `${builder(focus)}\n\nThe diff under review (${statLabel}; changes under protected paths are left out: ${CHAT_DIFF_LEFT_OUT}):\n\`\`\`diff\n${cappedDiff}\n\`\`\``;
  return { prompt, args: `${scopeLabel} (${statLabel})` };
}

const COMMAND_ERROR_PROTOCOL = "omega-chat-command-error/v0";
const PROMPT_WORKFLOW_PREVIEW_PROTOCOL = "omega-chat-prompt-workflow-preview/v0";
const PROMPT_WORKFLOW_QUEUED_PROTOCOL = "omega-chat-prompt-workflow-queued/v0";

type PromptWorkflowKind = "commit" | "branch" | "review" | "code-review" | "security-review" | "simplify";

interface PromptWorkflowPreviewReceipt {
  readonly protocol: typeof PROMPT_WORKFLOW_PREVIEW_PROTOCOL;
  readonly command: string;
  readonly invokedAs: string;
  readonly workflow: PromptWorkflowKind;
  readonly args: string;
  readonly prompt: {
    readonly included: false;
    readonly chars: number;
    readonly sourceBuilder: string;
  };
  readonly execution: {
    readonly status: "preview" | "queued";
    readonly modelTurn: boolean;
    readonly pendingTurnQueued: boolean;
  };
  readonly safety: {
    readonly noShell: boolean;
    readonly noWrites: boolean;
    readonly noLiveNetwork: boolean;
    readonly noSecretReads: boolean;
  };
  readonly workflowCockpit?: ChatWorkflowCockpitSummary;
  readonly next: readonly string[];
}

interface PromptWorkflowQueuedReceipt {
  readonly protocol: typeof PROMPT_WORKFLOW_QUEUED_PROTOCOL;
  readonly command: string;
  readonly invokedAs: string;
  readonly workflow: PromptWorkflowKind;
  readonly args: string;
  readonly prompt: {
    readonly included: false;
    readonly chars: number;
    readonly sourceBuilder: string;
  };
  readonly execution: {
    readonly status: "queued";
    readonly modelTurn: true;
    readonly pendingTurnQueued: true;
    readonly startsWhen: "next-chat-turn";
  };
  readonly effects: {
    readonly governedTools: true;
    readonly mayReadFiles: boolean;
    readonly mayRunShell: boolean;
    readonly mayWriteFiles: boolean;
    readonly mayModifyGit: boolean;
    readonly liveNetwork: false;
  };
  readonly safety: {
    readonly noShellYet: true;
    readonly noWritesYet: true;
    readonly noLiveNetworkYet: true;
    readonly noSecretReadsYet: true;
    readonly sandboxAndApprovalsApply: true;
  };
  readonly workflowCockpit?: ChatWorkflowCockpitSummary;
  readonly during: readonly ["/activity --json", "/status --json", "/stop", "/cancel"];
  readonly after: readonly string[];
  readonly next: readonly string[];
}

export interface PromptWorkflowSlashContext {
  pendingTurnInput: string | undefined;
}

export interface PromptWorkflowSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  /**
   * `/review --independent` routing. When present, the flag runs a fresh-context society delegate
   * review (verdict receipt bound to the diff hash, stored as an artifact) instead of queuing a
   * same-context model turn. Absent on surfaces that cannot spawn a delegate — there the flag
   * degrades honestly to a normal queued review with a note (never claiming independence).
   */
  readonly independentReviewer?: IndependentReviewRunner;
}

export function createPromptWorkflowSlashCommands<Ctx extends PromptWorkflowSlashContext>(
  input: PromptWorkflowSlashCommandInput
): readonly ChatSlashCommand<Ctx>[] {
  return [
    {
      name: "/commit",
      summary: "ask agent to prepare a governed git commit \u2014 /commit [message]",
      acceptsArgs: true,
      source: "builtin",
      run: (line, ctx) => {
        const parsed = parsePromptWorkflowArgs(line, "/commit", input.json);
        const prompt = buildCommitPrompt(parsed.body);
        emitPromptWorkflow(input, ctx, {
          json: parsed.json,
          preview: parsed.preview,
          command: "/commit",
          invokedAs: parsed.input,
          workflow: "commit",
          args: parsed.body,
          prompt,
          sourceBuilder: "buildCommitPrompt",
          next: ["/commit <message>", "/git status", "/diff --json"]
        });
      }
    },
    {
      name: "/branch",
      summary: "ask the agent to create/switch a governed git branch \u2014 /branch <name> (to branch this conversation, use /fork)",
      acceptsArgs: true,
      source: "builtin",
      run: (line, ctx) => {
        const parsed = parseBranchArgs(line, input.json);
        if (parsed.branchName.length === 0) {
          writeOut(input.io, formatMissingBranch(parsed));
          return;
        }
        const prompt = buildBranchPrompt(parsed.branchName);
        emitPromptWorkflow(input, ctx, {
          json: parsed.json,
          preview: parsed.preview,
          command: "/branch",
          invokedAs: parsed.input,
          workflow: "branch",
          args: parsed.branchName,
          prompt,
          sourceBuilder: "buildBranchPrompt",
          next: ["/branch <name>", "/git branch", "/status --json"]
        });
        // People who know `/branch` from other tools expect it to branch the conversation.
        if (!parsed.json) writeOut(input.io, `  ${BRANCH_FORK_POINTER}.\n`);
      }
    },
    {
      name: "/review",
      // `--independent` is named only where a fresh-context reviewer is wired; elsewhere the flag
      // degrades to a normal review, so offering it would advertise something this surface cannot do.
      summary: input.independentReviewer !== undefined
        ? "code-review a diff \u2014 /review [--independent] [--rubric <file>] [--uncommitted|--staged|--base [ref]|--commit <ref>|scope]"
        : "code-review a diff \u2014 /review [--uncommitted|--staged|--base [ref]|--commit <ref>|scope]",
      acceptsArgs: true,
      source: "builtin",
      run: (line, ctx) => {
        const independent = extractIndependentFlag(line, "/review");
        if (independent.present) {
          return runIndependentReviewCommand(input, ctx, {
            command: "/review",
            invokedAs: line.trim(),
            strippedLine: independent.line,
            next: input.independentReviewer !== undefined
              ? ["/review --independent --uncommitted", "/review --uncommitted", "/pr-comments --json", "/diff --json"]
              : ["/review --uncommitted", "/pr-comments --json", "/diff --json"]
          });
        }
        const parsed = parsePromptWorkflowArgs(line, "/review", input.json);
        return withScopedReview(buildScopedReview(input.io, parsed.json, parsed.body, buildReviewPrompt), (scoped) => {
          emitPromptWorkflow(input, ctx, {
            json: parsed.json,
            preview: parsed.preview,
            command: "/review",
            invokedAs: parsed.input,
            workflow: "review",
            args: scoped.args,
            prompt: scoped.prompt,
            sourceBuilder: "buildReviewPrompt",
            next: input.independentReviewer !== undefined
              ? ["/review --independent", "/review --uncommitted", "/pr-comments --json", "/diff --json"]
              : ["/review --uncommitted", "/pr-comments --json", "/diff --json"]
          });
        });
      }
    },
    {
      name: "/code-review",
      summary: "code-review a diff \u2014 /code-review [--uncommitted|--staged|--base [ref]|--commit <ref>|scope]",
      acceptsArgs: true,
      source: "builtin",
      run: (line, ctx) => {
        const parsed = parsePromptWorkflowArgs(line, "/code-review", input.json);
        return withScopedReview(buildScopedReview(input.io, parsed.json, parsed.body, buildReviewPrompt), (scoped) => {
          emitPromptWorkflow(input, ctx, {
            json: parsed.json,
            preview: parsed.preview,
            command: "/code-review",
            invokedAs: parsed.input,
            workflow: "code-review",
            args: scoped.args,
            prompt: scoped.prompt,
            sourceBuilder: "buildReviewPrompt",
            next: ["/code-review --uncommitted", "/code-review --base", "/pr-comments --json", "/diff --json"]
          });
        });
      }
    },
    {
      name: "/security-review",
      summary: "security-review a diff \u2014 /security-review [--uncommitted|--staged|--base [ref]|--commit <ref>|scope]",
      acceptsArgs: true,
      source: "builtin",
      run: (line, ctx) => {
        const parsed = parsePromptWorkflowArgs(line, "/security-review", input.json);
        return withScopedReview(buildScopedReview(input.io, parsed.json, parsed.body, buildSecurityReviewPrompt), (scoped) => {
          emitPromptWorkflow(input, ctx, {
            json: parsed.json,
            preview: parsed.preview,
            command: "/security-review",
            invokedAs: parsed.input,
            workflow: "security-review",
            args: scoped.args,
            prompt: scoped.prompt,
            sourceBuilder: "buildSecurityReviewPrompt",
            next: ["/security-review --uncommitted", "/pr-comments --json", "/diff --json"]
          });
        });
      }
    },
    {
      name: "/simplify",
      summary: "simplify code with a governed cleanup workflow \u2014 /simplify [target]",
      acceptsArgs: true,
      source: "builtin",
      run: (line, ctx) => {
        const parsed = parsePromptWorkflowArgs(line, "/simplify", input.json);
        const prompt = buildSimplifyPrompt(parsed.body);
        emitPromptWorkflow(input, ctx, {
          json: parsed.json,
          preview: parsed.preview,
          command: "/simplify",
          invokedAs: parsed.input,
          workflow: "simplify",
          args: parsed.body,
          prompt,
          sourceBuilder: "buildSimplifyPrompt",
          next: ["/simplify [target]", "/diff --json", "/test [command]"]
        });
      }
    }
  ];
}

function emitPromptWorkflow<Ctx extends PromptWorkflowSlashContext>(
  surfaceInput: PromptWorkflowSlashCommandInput,
  ctx: Ctx,
  input: {
    readonly json: boolean;
    readonly preview: boolean;
    readonly command: string;
    readonly invokedAs: string;
    readonly workflow: PromptWorkflowKind;
    readonly args: string;
    readonly prompt: string;
    readonly sourceBuilder: string;
    readonly next: readonly string[];
  }
): void {
  const workflowCockpit = promptWorkflowCockpit(surfaceInput);
  emitPromptWorkflowOrQueue(surfaceInput.io, ctx, {
    ...input,
    ...(workflowCockpit !== undefined ? { workflowCockpit } : {})
  });
}

function emitPromptWorkflowOrQueue<Ctx extends PromptWorkflowSlashContext>(
  io: ChatCommandIo,
  ctx: Ctx,
  input: {
    readonly json: boolean;
    readonly preview: boolean;
    readonly command: string;
    readonly invokedAs: string;
    readonly workflow: PromptWorkflowKind;
    readonly args: string;
    readonly prompt: string;
    readonly sourceBuilder: string;
    readonly next: readonly string[];
    readonly workflowCockpit?: ChatWorkflowCockpitSummary;
  }
): void {
  if (input.json) {
    const receipt = buildPromptWorkflowPreviewReceipt(input);
    writeOut(io, formatPromptWorkflowPreviewReceipt(input.preview ? receipt : {
      ...receipt,
      execution: { status: "queued", modelTurn: true, pendingTurnQueued: true },
      safety: { noShell: false, noWrites: false, noLiveNetwork: false, noSecretReads: false }
    }));
    if (!input.preview) ctx.pendingTurnInput = input.prompt;
    return;
  }
  writeOut(io, formatPromptWorkflowQueuedReceipt(buildPromptWorkflowQueuedReceipt(input)));
  ctx.pendingTurnInput = input.prompt;
}

/**
 * Detect and strip the `--independent` / `--fresh` flag from a `/review` line so the remaining body
 * parses as a normal scope. `line` is the command line with the flag removed (control flags like
 * `--json` are preserved for downstream parsing).
 */
function extractIndependentFlag(line: string, command: string): { readonly present: boolean; readonly line: string } {
  const rest = line.trim().slice(command.length).trim();
  const tokens = rest.split(/\s+/).filter((token) => token.length > 0);
  const kept: string[] = [];
  let present = false;
  for (const token of tokens) {
    if (token === "--independent" || token === "--fresh") {
      present = true;
      continue;
    }
    kept.push(token);
  }
  return { present, line: kept.length > 0 ? `${command} ${kept.join(" ")}` : command };
}

/**
 * Run `/review --independent`. With an injected `independentReviewer` (the fresh-context society
 * delegate wired at the live seam) it runs the review and prints the verdict receipt — no model turn
 * is queued. Without one, it degrades honestly: a note that the independent reviewer is unavailable
 * here, then a normal queued `/review` (never claiming independence).
 */
async function runIndependentReviewCommand<Ctx extends PromptWorkflowSlashContext>(
  surfaceInput: PromptWorkflowSlashCommandInput,
  ctx: Ctx,
  opts: {
    readonly command: string;
    readonly invokedAs: string;
    readonly strippedLine: string;
    readonly next: readonly string[];
  }
): Promise<void> {
  const parsed = parsePromptWorkflowArgs(opts.strippedLine, opts.command, surfaceInput.json);
  if (surfaceInput.independentReviewer === undefined) {
    if (!parsed.json) {
      writeOut(surfaceInput.io, formatIndependentUnavailable(opts.command));
    }
    const scoped = await buildScopedReview(surfaceInput.io, parsed.json, parsed.body, buildReviewPrompt);
    emitPromptWorkflow(surfaceInput, ctx, {
      json: parsed.json,
      preview: parsed.preview,
      command: opts.command,
      invokedAs: opts.invokedAs,
      workflow: "review",
      args: scoped.args,
      prompt: scoped.prompt,
      sourceBuilder: "buildReviewPrompt",
      next: [...opts.next]
    });
    return;
  }
  const independentArgs = extractIndependentRubric(parsed.body);
  const result = await surfaceInput.independentReviewer({
    scope: independentArgs.scope,
    json: parsed.json,
    ...(independentArgs.rubric !== undefined ? { rubric: independentArgs.rubric } : {})
  });
  if (!result.ok) {
    writeOut(surfaceInput.io, formatIndependentNoDiff(opts.command, result.reason));
    return;
  }
  writeOut(
    surfaceInput.io,
    parsed.json
      ? result.json ?? `${JSON.stringify({ independentReview: result.receipt })}\n`
      : result.human ?? ""
  );
}

/**
 * No live surface injects `independentReviewer` yet, so this note is what every user sees. It used to
 * send an interactive-chat user to "interactive chat" — the surface they were on. It now says what is
 * true: the fresh-context reviewer is not in this build, and what runs instead is not independent.
 */
function formatIndependentUnavailable(command: string): string {
  return [
    "",
    `  note: ${command} --independent asks a fresh-context reviewer for a second opinion, and the fresh-context reviewer isn't part of this build.`,
    "  queued a normal review in this conversation's context instead — useful, but not an independent verdict.",
    ""
  ].join("\n");
}

function formatIndependentNoDiff(command: string, reason: string | undefined): string {
  return [
    "",
    `  ${command} --independent: ${reason ?? "no diff to review"}; nothing sent to the reviewer.`,
    "  Try a scope: /review --independent --uncommitted (or --staged | --base [ref] | --commit <ref>).",
    ""
  ].join("\n");
}

function extractIndependentRubric(body: string): { readonly scope: string; readonly rubric?: string } {
  const tokens = body.trim().split(/\s+/u).filter(Boolean);
  const kept: string[] = [];
  let rubric: string | undefined;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === "--rubric") {
      const next = tokens[index + 1];
      if (next !== undefined && !next.startsWith("--")) {
        rubric = next;
        index += 1;
      }
      continue;
    }
    if (token !== undefined) kept.push(token);
  }
  return { scope: kept.join(" "), ...(rubric !== undefined ? { rubric } : {}) };
}

interface ParsedPromptWorkflowArgs {
  readonly json: boolean;
  readonly preview: boolean;
  readonly input: string;
  readonly args: string;
  readonly body: string;
}

function parsePromptWorkflowArgs(line: string, command: string, globalJson: boolean): ParsedPromptWorkflowArgs {
  const input = line.trim();
  const args = input.slice(command.length).trim().split(/\s+/).filter(Boolean);
  const control = parseJsonControlArgs(args);
  return {
    json: globalJson || control.json,
    preview: control.json,
    input,
    args: args.join(" "),
    body: control.bodyArgs.join(" ")
  };
}

interface ParsedBranchArgs {
  readonly json: boolean;
  readonly preview: boolean;
  readonly input: string;
  readonly args: string;
  readonly branchName: string;
}

function parseBranchArgs(line: string, globalJson: boolean): ParsedBranchArgs {
  const input = line.trim();
  const args = input.slice("/branch".length).trim().split(/\s+/).filter(Boolean);
  const control = parseJsonControlArgs(args);
  return {
    json: globalJson || control.json,
    preview: control.json,
    input,
    args: args.join(" "),
    branchName: control.bodyArgs.join(" ")
  };
}

function parseJsonControlArgs(args: readonly string[]): { readonly json: boolean; readonly bodyArgs: readonly string[] } {
  let start = 0;
  let end = args.length;
  let json = false;
  while (start < end && args[start] === "--json") {
    json = true;
    start += 1;
  }
  while (end > start && args[end - 1] === "--json") {
    json = true;
    end -= 1;
  }
  return { json, bodyArgs: args.slice(start, end) };
}

function buildPromptWorkflowPreviewReceipt(input: {
  readonly command: string;
  readonly invokedAs: string;
  readonly workflow: PromptWorkflowKind;
  readonly args: string;
    readonly prompt: string;
    readonly sourceBuilder: string;
    readonly next: readonly string[];
    readonly workflowCockpit?: ChatWorkflowCockpitSummary;
}): PromptWorkflowPreviewReceipt {
  return {
    protocol: PROMPT_WORKFLOW_PREVIEW_PROTOCOL,
    command: input.command,
    invokedAs: input.invokedAs,
    workflow: input.workflow,
    args: input.args,
    prompt: {
      included: false,
      chars: input.prompt.length,
      sourceBuilder: input.sourceBuilder
    },
    execution: {
      status: "preview",
      modelTurn: false,
      pendingTurnQueued: false
    },
    safety: {
      noShell: true,
      noWrites: true,
      noLiveNetwork: true,
      noSecretReads: true
    },
    ...(input.workflowCockpit !== undefined ? { workflowCockpit: input.workflowCockpit } : {}),
    next: input.next
  };
}

function formatPromptWorkflowPreviewReceipt(receipt: PromptWorkflowPreviewReceipt): string {
  return `${JSON.stringify({ promptWorkflowPreview: receipt })}\n`;
}

function buildPromptWorkflowQueuedReceipt(input: {
  readonly command: string;
  readonly invokedAs: string;
  readonly workflow: PromptWorkflowKind;
  readonly args: string;
    readonly prompt: string;
    readonly sourceBuilder: string;
    readonly next: readonly string[];
    readonly workflowCockpit?: ChatWorkflowCockpitSummary;
}): PromptWorkflowQueuedReceipt {
  return {
    protocol: PROMPT_WORKFLOW_QUEUED_PROTOCOL,
    command: input.command,
    invokedAs: input.invokedAs,
    workflow: input.workflow,
    args: input.args,
    prompt: {
      included: false,
      chars: input.prompt.length,
      sourceBuilder: input.sourceBuilder
    },
    execution: {
      status: "queued",
      modelTurn: true,
      pendingTurnQueued: true,
      startsWhen: "next-chat-turn"
    },
    effects: workflowEffects(input.workflow),
    safety: {
      noShellYet: true,
      noWritesYet: true,
      noLiveNetworkYet: true,
      noSecretReadsYet: true,
      sandboxAndApprovalsApply: true
    },
    ...(input.workflowCockpit !== undefined ? { workflowCockpit: input.workflowCockpit } : {}),
    during: ["/activity --json", "/status --json", "/stop", "/cancel"],
    after: input.next,
    next: ["/activity --json", "/status --json", ...input.next]
  };
}

/**
 * The card a person reads. The protocol id and the prompt-builder function name are machine facts:
 * they stay in the `--json` receipt (`protocol`, `prompt.sourceBuilder`) and are not printed here —
 * `receipt: omega-chat-prompt-workflow-queued/v0` and `from buildCommitPrompt` told a user nothing.
 */
function formatPromptWorkflowQueuedReceipt(receipt: PromptWorkflowQueuedReceipt): string {
  const scope = receipt.args.length > 0 ? receipt.args : "default scope";
  return [
    "",
    `  workflow queued: ${receipt.command} -> model turn`,
    `  scope: ${scope}`,
    `  prompt: ${receipt.prompt.chars} chars (prompt text is not printed)`,
    `  effects: ${formatWorkflowEffects(receipt.effects)}`,
    ...(receipt.workflowCockpit !== undefined ? [`  workflow: ${formatWorkflowCockpitSummary(receipt.workflowCockpit)}`] : []),
    "  safety: nothing has executed; sandbox and approval gates apply. Tool results reach the model with secret-named fields and scanSecretsAndPii secret findings masked; session saves also mask selected credential values of at least eight characters.",
    `  during: ${receipt.during.join(" | ")}`,
    `  after: ${receipt.after.join(" | ")}`,
    ""
  ].join("\n");
}

function workflowEffects(workflow: PromptWorkflowKind): PromptWorkflowQueuedReceipt["effects"] {
  if (workflow === "review" || workflow === "code-review" || workflow === "security-review") {
    return {
      governedTools: true,
      mayReadFiles: true,
      mayRunShell: true,
      mayWriteFiles: false,
      mayModifyGit: false,
      liveNetwork: false
    };
  }
  if (workflow === "commit" || workflow === "branch") {
    return {
      governedTools: true,
      mayReadFiles: true,
      mayRunShell: true,
      mayWriteFiles: false,
      mayModifyGit: true,
      liveNetwork: false
    };
  }
  return {
    governedTools: true,
    mayReadFiles: true,
    mayRunShell: true,
    mayWriteFiles: true,
    mayModifyGit: false,
    liveNetwork: false
  };
}

function formatWorkflowEffects(effects: PromptWorkflowQueuedReceipt["effects"]): string {
  const values = [
    effects.mayReadFiles ? "read files" : undefined,
    effects.mayRunShell ? "run governed shell" : undefined,
    effects.mayWriteFiles ? "edit files" : undefined,
    effects.mayModifyGit ? "modify git state" : undefined,
    effects.liveNetwork ? "live network" : undefined
  ].filter((value): value is string => value !== undefined);
  return values.length > 0 ? values.join(", ") : "model-only";
}

function promptWorkflowCockpit(input: PromptWorkflowSlashCommandInput): ChatWorkflowCockpitSummary | undefined {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? buildWorkflowCockpitSummary(receipt) : undefined;
}

export function buildReviewPrompt(scope: string): string {
  const target = scope.length > 0 ? scope : "the current working tree and recent session changes";
  return [
    `Review ${target}.`,
    "",
    "Use the available read/search/shell tools as needed, but do not modify files.",
    "Return findings first, ordered by severity, with file/line references where available.",
    "Focus on correctness bugs, behavioral regressions, safety issues, and missing tests.",
    "If there are no findings, say that clearly and call out any residual test gap."
  ].join("\n");
}

export function buildSecurityReviewPrompt(scope: string): string {
  const target = scope.length > 0 ? scope : "the current working tree and recent session changes";
  return [
    `Security-review ${target}.`,
    "",
    "Use read/search/shell inspection tools as needed, but do not modify files.",
    "Return exploitable issues first, ordered by severity, with file/line references where available.",
    "Focus on injection, authz/authn, secret leakage, unsafe shell/file handling, network exposure, supply-chain risk, and missing safety tests.",
    "If there are no security findings, say that clearly and list any residual review gaps."
  ].join("\n");
}

export function buildSimplifyPrompt(scope: string): string {
  const target = scope.length > 0 ? scope : "the current working tree and recent session changes";
  return [
    `Simplify ${target}.`,
    "",
    "Inspect the existing code first and preserve current behavior unless you find a clear bug.",
    "Prefer small, local cleanup that removes real duplication, unnecessary branching, or confusing naming while matching established project patterns.",
    "Apply only governed edits that you can justify, then run the narrowest relevant tests or explain why no test was run.",
    "Report changed files, behavioral risk, and any follow-up cleanup that should stay out of this pass."
  ].join("\n");
}

export function buildCommitPrompt(message: string): string {
  return [
    "Prepare a governed git commit for the current work.",
    "",
    "First inspect `git status --short` and the relevant diff. Do not commit unrelated user changes.",
    message.length > 0 ? `Requested commit message: ${message}` : "Propose a concise commit message from the actual diff.",
    "If the tree contains unrelated or risky changes, stop and report instead of committing.",
    "Use governed shell commands only and report the final commit hash if a commit is created."
  ].join("\n");
}

/** The one-line pointer `/branch` prints: in Omega, the conversation is branched with `/fork`. */
export const BRANCH_FORK_POINTER = "To branch this conversation, use /fork";

export function buildBranchPrompt(branchName: string): string {
  return [
    `Create or switch to git branch '${branchName}' for this work.`,
    "",
    "First inspect the current git status and branch. If the working tree has unrelated changes, report them before proceeding.",
    "Use governed shell commands only; do not overwrite or discard user work.",
    "After the branch operation, report the resulting branch and any remaining risk."
  ].join("\n");
}

function formatMissingBranch(parsed: ParsedBranchArgs): string {
  if (parsed.json) {
    return `${JSON.stringify({
      commandError: {
        protocol: COMMAND_ERROR_PROTOCOL,
        input: parsed.input,
        token: "/branch",
        reason: "missing-arguments",
        ...(parsed.args.length > 0 ? { args: parsed.args } : {}),
        detail: "missing branch name",
        valid: ["/branch <name>", "--json"],
        examples: ["/branch feature/chat-polish"],
        hint: BRANCH_FORK_POINTER,
        next: {
          help: "/help branch",
          commandsJson: "/commands branch --json",
          forkConversation: "/fork [session-id]"
        }
      }
    })}\n`;
  }
  return [
    "",
    "  Command not run: /branch missing branch name.",
    parsed.args.length > 0 ? `  Arguments: ${parsed.args}` : "  Arguments: none",
    "  Valid: /branch <name> | --json",
    "  Try: /branch feature/chat-polish",
    `  ${BRANCH_FORK_POINTER}: /fork [session-id]`,
    "  Search: /help branch",
    ""
  ].join("\n");
}
