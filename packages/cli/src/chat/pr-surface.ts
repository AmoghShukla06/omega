import { execFile } from "node:child_process";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { execGit } from "./git-exec.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";
import { writeOut } from "./utils.js";

const PR_PROTOCOL = "omega-chat-pr/v0";
const PR_COMMAND = "git push --set-upstream origin HEAD && gh pr create --draft --fill";

type PrStatus = "opened" | "existing" | "denied" | "failed";

export interface ChatPrReceipt {
  readonly protocol: typeof PR_PROTOCOL;
  readonly command: "/pr --json";
  readonly status: PrStatus;
  readonly branch?: string;
  readonly pullRequest?: {
    readonly number?: number;
    readonly url: string;
    readonly title?: string;
    readonly base?: string;
  };
  readonly error?: string;
  readonly approval: "approved" | "denied" | "not-requested";
  readonly safety: {
    readonly runsShell: true;
    readonly mutatesRemote: true;
    readonly opensDraftPullRequest: true;
    readonly modelTurn: false;
  };
}

export interface PrSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly workspaceRoot: string;
  readonly getSignal?: () => AbortSignal | undefined;
  readonly confirm: (request: ChatConfirmRequest) => Promise<boolean>;
  readonly runGit?: (args: readonly string[]) => Promise<string>;
  readonly runGh?: (args: readonly string[]) => Promise<ProcessResult>;
}

interface ProcessResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

export function createPrSlashCommand<Ctx>(input: PrSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/pr",
    summary: "push the current branch and open a draft pull request - /pr",
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      const json = input.json || line.split(/\s+/u).includes("--json");
      const args = line
        .trim()
        .split(/\s+/u)
        .slice(1)
        .filter((arg) => arg !== "--json");
      if (args.length > 0) {
        writePrReceipt(input.io, json, {
          protocol: PR_PROTOCOL,
          command: "/pr --json",
          status: "failed",
          error: "Usage: /pr [--json]",
          approval: "not-requested",
          safety: PR_SAFETY,
        });
        return;
      }

      const receipt = await openPullRequest(input);
      writePrReceipt(input.io, json, receipt);
    },
  };
}

async function openPullRequest(input: PrSlashCommandInput): Promise<ChatPrReceipt> {
  let branch: string;
  try {
    branch = (
      await (input.runGit === undefined
        ? execGit(["branch", "--show-current"], { cwd: input.workspaceRoot, timeoutMs: 10_000 })
        : input.runGit(["branch", "--show-current"]))
    ).trim();
  } catch (error) {
    return failedReceipt(errorMessage(error), "not-requested");
  }
  if (branch.length === 0 || branch === "main" || branch === "master") {
    return failedReceipt(
      "/pr needs a named feature branch; refusing to push the default branch",
      "not-requested",
      branch || undefined,
    );
  }

  const signal = input.getSignal?.();
  const approved = await input.confirm({
    command: PR_COMMAND,
    risk: "high",
    factor: "open_pull_request",
    ...(signal !== undefined ? { signal } : {}),
  });
  if (!approved) {
    return {
      protocol: PR_PROTOCOL,
      command: "/pr --json",
      status: "denied",
      branch,
      approval: "denied",
      safety: PR_SAFETY,
    };
  }

  try {
    if (input.runGit === undefined) {
      await execGit(["push", "--set-upstream", "origin", "HEAD"], {
        cwd: input.workspaceRoot,
        timeoutMs: 120_000,
      });
    } else {
      await input.runGit(["push", "--set-upstream", "origin", "HEAD"]);
    }
  } catch (error) {
    return failedReceipt(errorMessage(error), "approved", branch);
  }

  const created = await runGhCommand(["pr", "create", "--draft", "--fill"], input);
  if (!created.ok) {
    const existing = await readExistingPullRequest(input);
    if (existing !== undefined) {
      return {
        protocol: PR_PROTOCOL,
        command: "/pr --json",
        status: "existing",
        branch,
        pullRequest: existing,
        approval: "approved",
        safety: PR_SAFETY,
      };
    }
    return failedReceipt(
      errorMessage(created.stderr || created.stdout || "gh pr create failed"),
      "approved",
      branch,
    );
  }

  const pullRequest = await readExistingPullRequest(input, created.stdout);
  if (pullRequest === undefined) {
    return failedReceipt(
      "GitHub created the pull request, but its URL could not be read",
      "approved",
      branch,
      created.stdout,
    );
  }
  return {
    protocol: PR_PROTOCOL,
    command: "/pr --json",
    status: "opened",
    branch,
    pullRequest,
    approval: "approved",
    safety: PR_SAFETY,
  };
}

const PR_SAFETY = {
  runsShell: true,
  mutatesRemote: true,
  opensDraftPullRequest: true,
  modelTurn: false,
} as const;

function failedReceipt(
  error: string,
  approval: ChatPrReceipt["approval"],
  branch?: string,
  stdout?: string,
): ChatPrReceipt {
  const url = stdout
    ?.trim()
    .split(/\s+/u)
    .find((part) => /^https:\/\/github\.com\/.+\/pull\/\d+\/?$/u.test(part));
  return {
    protocol: PR_PROTOCOL,
    command: "/pr --json",
    status: "failed",
    ...(branch !== undefined ? { branch } : {}),
    ...(url !== undefined ? { pullRequest: { url } } : {}),
    error,
    approval,
    safety: PR_SAFETY,
  };
}

async function readExistingPullRequest(
  input: PrSlashCommandInput,
  createOutput = "",
): Promise<ChatPrReceipt["pullRequest"] | undefined> {
  const result = await runGhCommand(
    ["pr", "view", "--json", "number,url,title,baseRefName"],
    input,
  );
  if (result.ok) {
    try {
      const value = JSON.parse(result.stdout) as Record<string, unknown>;
      if (typeof value.url === "string") {
        return {
          url: value.url,
          ...(typeof value.number === "number" ? { number: value.number } : {}),
          ...(typeof value.title === "string" ? { title: value.title } : {}),
          ...(typeof value.baseRefName === "string" ? { base: value.baseRefName } : {}),
        };
      }
    } catch {
      // Fall through to the URL printed by `gh pr create`.
    }
  }
  const url = createOutput
    .trim()
    .split(/\s+/u)
    .find((part) => /^https:\/\/github\.com\/.+\/pull\/\d+\/?$/u.test(part));
  return url === undefined ? undefined : { url };
}

function runGhCommand(args: readonly string[], input: PrSlashCommandInput): Promise<ProcessResult> {
  if (input.runGh !== undefined) return input.runGh(args);
  return new Promise((resolve) => {
    const signal = input.getSignal?.();
    execFile(
      "gh",
      [...args],
      {
        cwd: input.workspaceRoot,
        encoding: "utf8",
        timeout: 120_000,
        maxBuffer: 2 * 1024 * 1024,
        ...(signal !== undefined ? { signal } : {}),
      },
      (error, stdout, stderr) => {
        resolve({
          ok: error === null,
          stdout: typeof stdout === "string" ? stdout : "",
          stderr: typeof stderr === "string" ? stderr : errorMessage(error),
        });
      },
    );
  });
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.split("\n", 1)[0]!.slice(0, 240);
  return String(error).split("\n", 1)[0]!.slice(0, 240);
}

function writePrReceipt(io: ChatCommandIo, json: boolean, receipt: ChatPrReceipt): void {
  if (json) {
    writeOut(io, `${JSON.stringify({ pr: receipt })}\n`);
    return;
  }
  const lines = [
    "",
    `  pull request: ${receipt.status}`,
    ...(receipt.branch !== undefined ? [`    branch      : ${receipt.branch}`] : []),
    ...(receipt.pullRequest !== undefined
      ? [
          `    url         : ${receipt.pullRequest.url}`,
          ...(receipt.pullRequest.number !== undefined
            ? [`    number      : #${receipt.pullRequest.number}`]
            : []),
        ]
      : []),
    ...(receipt.error !== undefined ? [`    error       : ${receipt.error}`] : []),
    receipt.status === "denied"
      ? "    no changes were pushed"
      : "    draft review required before merge",
    "",
  ];
  writeOut(io, `${lines.join("\n")}\n`);
}
