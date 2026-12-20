import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { tmpdir } from "node:os";
import { createPersonalAgentKit } from "@omega/core";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { writeApprovalPreview } from "./approval-edit-preview.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import { splitEditorCommand } from "./input-source.js";

export const PERSONAL_IDENTITY_FILES = [
  "SOUL.md",
  "IDENTITY.md",
  "USER.md",
  "BOOTSTRAP.md",
] as const;
type PersonalIdentityFile = (typeof PERSONAL_IDENTITY_FILES)[number];

const IDENTITY_PROTOCOL = "omega-chat-identity/v0";

export interface IdentitySandbox {
  readFile(path: string): Promise<string>;
  writeFile?(path: string, content: string): Promise<void>;
}

export interface IdentityWriteConfirmRequest {
  readonly paths: readonly PersonalIdentityFile[];
  readonly overwrite: boolean;
  readonly detail: string;
}

export interface IdentitySlashCommandInput {
  readonly sandbox: IdentitySandbox;
  readonly workspaceRoot: string;
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly name?: string;
  readonly confirmWrite?: (request: IdentityWriteConfirmRequest) => Promise<boolean>;
  readonly openEditor?: (
    path: PersonalIdentityFile,
    content: string,
  ) => Promise<string | undefined>;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export interface IdentityArgs {
  readonly ok: boolean;
  readonly json: boolean;
  readonly yes: boolean;
  readonly overwrite: boolean;
  readonly preview: boolean;
  readonly name?: string;
  readonly edit?: PersonalIdentityFile;
  readonly error?: string;
}

interface IdentityFileReceipt {
  readonly path: PersonalIdentityFile;
  readonly status:
    | "created"
    | "overwritten"
    | "skipped-existing"
    | "offered"
    | "declined"
    | "failed";
  readonly written: boolean;
  readonly preview: string;
  readonly reason?: string;
}

export function createIdentitySlashCommand<Ctx>(
  input: IdentitySlashCommandInput,
): ChatSlashCommand<Ctx> {
  return {
    name: "/identity",
    summary: "create or edit the personal agent identity files — /identity [name|edit <file>]",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => slashToken(line) === "/identity",
    run: async (line) => {
      const parsed = parseIdentityArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatIdentityError(parsed.error ?? "invalid arguments", parsed.json));
        return;
      }
      await handleIdentityCommand(input, parsed);
    },
  };
}

export async function handleIdentityCommand(
  input: IdentitySlashCommandInput,
  args: IdentityArgs,
): Promise<void> {
  if (args.edit !== undefined) {
    await handleIdentityEdit(input, args);
    return;
  }

  const kit = createPersonalAgentKit({
    name: input.name ?? args.name ?? "Personal Operator",
    workspaceRoot: input.workspaceRoot,
    connectors: [],
  });
  const proposed = new Map<PersonalIdentityFile, string>();
  for (const file of kit.bootstrapFiles) {
    if (isPersonalIdentityFile(file.path)) proposed.set(file.path, file.content);
  }

  const existing = new Map<PersonalIdentityFile, string | undefined>();
  for (const file of PERSONAL_IDENTITY_FILES) {
    try {
      existing.set(file, await input.sandbox.readFile(file));
    } catch {
      existing.set(file, undefined);
    }
  }

  const receipts: IdentityFileReceipt[] = [];
  const toWrite: Array<{
    readonly path: PersonalIdentityFile;
    readonly content: string;
    readonly current: string | undefined;
  }> = [];
  for (const file of PERSONAL_IDENTITY_FILES) {
    const content = proposed.get(file);
    if (content === undefined) continue;
    const current = existing.get(file);
    if (current !== undefined && !args.overwrite) {
      receipts.push({
        path: file,
        status: "skipped-existing",
        written: false,
        preview: writeApprovalPreview(file, current, content),
        reason: "existing identity file preserved; pass --overwrite to replace it",
      });
      continue;
    }
    toWrite.push({ path: file, content, current });
  }

  const detail = toWrite
    .map(
      (file) => `## ${file.path}\n${writeApprovalPreview(file.path, file.current, file.content)}`,
    )
    .join("\n\n");
  if (toWrite.length > 0 && input.sandbox.writeFile === undefined) {
    for (const file of toWrite) {
      receipts.push({
        path: file.path,
        status: "offered",
        written: false,
        preview: writeApprovalPreview(file.path, file.current, file.content),
        reason: "file-write capability is unavailable",
      });
    }
  } else if (toWrite.length > 0 && !args.preview) {
    const approved = await identityWriteApproved(
      input,
      args,
      toWrite.map((file) => file.path),
      detail,
    );
    if (approved === true) {
      for (const file of toWrite) {
        try {
          await input.sandbox.writeFile!(file.path, file.content);
          receipts.push({
            path: file.path,
            status: file.current === undefined ? "created" : "overwritten",
            written: true,
            preview: writeApprovalPreview(file.path, file.current, file.content),
          });
        } catch (error) {
          receipts.push({
            path: file.path,
            status: "failed",
            written: false,
            preview: writeApprovalPreview(file.path, file.current, file.content),
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } else {
      for (const file of toWrite) {
        receipts.push({
          path: file.path,
          status: approved === false ? "declined" : "offered",
          written: false,
          preview: writeApprovalPreview(file.path, file.current, file.content),
          reason:
            approved === false
              ? "identity files were kept unchanged after review"
              : "review the diff and rerun /identity --yes to write",
        });
      }
    }
  } else if (toWrite.length > 0) {
    for (const file of toWrite) {
      receipts.push({
        path: file.path,
        status: "offered",
        written: false,
        preview: writeApprovalPreview(file.path, file.current, file.content),
        reason: "preview only",
      });
    }
  }

  const receipt = {
    protocol: IDENTITY_PROTOCOL,
    ok: true,
    command: "/identity",
    workspaceRoot: input.workspaceRoot,
    files: receipts,
    safety: {
      writes: receipts.some((file) => file.written),
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
    },
    next: [
      "/identity --overwrite",
      "/identity edit <SOUL.md|IDENTITY.md|USER.md|BOOTSTRAP.md>",
      "/instructions --json",
    ],
  };
  if (args.json) {
    writeOut(input.io, `${JSON.stringify({ identity: receipt })}\n`);
    return;
  }
  const written = receipts.filter((file) => file.written).map((file) => file.path);
  const skipped = receipts
    .filter((file) => file.status === "skipped-existing")
    .map((file) => file.path);
  const offered = receipts
    .filter((file) => !file.written && file.status === "offered")
    .map((file) => file.path);
  const summary =
    written.length > 0
      ? `Identity files written: ${written.join(", ")}.`
      : "No identity files written.";
  const detailLine = skipped.length > 0 ? ` Preserved existing files: ${skipped.join(", ")}.` : "";
  const offerLine =
    offered.length > 0
      ? ` Previewed files: ${offered.join(", ")}; rerun with --yes after review.`
      : "";
  writeOut(input.io, `\n  ${summary}${detailLine}${offerLine}\n`);
}

async function handleIdentityEdit(
  input: IdentitySlashCommandInput,
  args: IdentityArgs,
): Promise<void> {
  const file = args.edit!;
  let current: string;
  try {
    current = await input.sandbox.readFile(file);
  } catch {
    writeOut(
      input.io,
      formatIdentityError(`${file} does not exist; run /identity first`, args.json),
    );
    return;
  }
  const edited = await (
    input.openEditor ??
    ((target, content) => openIdentityFileInEditor(input.io.env ?? process.env, target, content))
  )(file, current);
  if (edited === undefined || edited === current) {
    writeOut(
      input.io,
      args.json
        ? `${JSON.stringify({ identity: { command: "/identity edit", path: file, status: edited === undefined ? "editor-unavailable" : "unchanged" } })}\n`
        : `  ${file}: no changes written.\n`,
    );
    return;
  }
  const preview = writeApprovalPreview(file, current, edited);
  const approved = await identityWriteApproved(input, args, [file], `## ${file}\n${preview}`);
  if (approved === true && input.sandbox.writeFile !== undefined) {
    try {
      await input.sandbox.writeFile(file, edited);
      writeOut(
        input.io,
        args.json
          ? `${JSON.stringify({ identity: { command: "/identity edit", path: file, status: "overwritten", written: true, preview } })}\n`
          : `  ${file}: updated after review.\n`,
      );
      return;
    } catch (error) {
      writeOut(
        input.io,
        formatIdentityError(
          `${file} could not be written: ${error instanceof Error ? error.message : String(error)}`,
          args.json,
        ),
      );
      return;
    }
  }
  writeOut(
    input.io,
    args.json
      ? `${JSON.stringify({ identity: { command: "/identity edit", path: file, status: approved === false ? "declined" : "offered", written: false, preview } })}\n`
      : `  ${file}: edit previewed; no changes written.\n${preview}\n`,
  );
}

async function identityWriteApproved(
  input: IdentitySlashCommandInput,
  args: IdentityArgs,
  paths: readonly PersonalIdentityFile[],
  detail: string,
): Promise<boolean | undefined> {
  if (args.yes) return true;
  if (args.json || args.preview) return undefined;
  const confirm =
    input.confirmWrite ??
    (input.io.confirm === undefined
      ? undefined
      : async (request: IdentityWriteConfirmRequest) =>
          input.io.confirm!({
            command: request.overwrite
              ? "Overwrite personal agent identity files?"
              : "Write personal agent identity files?",
            risk: "moderate",
            factor: "identity-files",
            kind: "file_edit",
            tool: "identity_write",
            grants: [],
            workspaceContained: true,
            detail: request.detail,
          }));
  if (confirm === undefined) return undefined;
  return confirm({ paths, overwrite: args.overwrite, detail });
}

async function openIdentityFileInEditor(
  env: NodeJS.ProcessEnv,
  file: PersonalIdentityFile,
  content: string,
): Promise<string | undefined> {
  const command = firstNonBlank(env.VISUAL, env.EDITOR);
  if (command === undefined) return undefined;
  const directory = await mkdtemp(path.join(tmpdir(), "omega-identity-edit-"));
  const temporary = path.join(directory, file);
  try {
    await writeFile(temporary, content, "utf8");
    const [executable, ...args] = splitEditorCommand(command);
    if (executable === undefined) return undefined;
    const result = spawnSync(executable, [...args, temporary], { stdio: "inherit", shell: false });
    if (result.error !== undefined || result.status !== 0) return undefined;
    return await readFile(temporary, "utf8");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function firstNonBlank(...values: readonly (string | undefined)[]): string | undefined {
  return values.find((value) => value !== undefined && value.trim().length > 0)?.trim();
}

function isPersonalIdentityFile(value: string): value is PersonalIdentityFile {
  return (PERSONAL_IDENTITY_FILES as readonly string[]).includes(value);
}

function parseIdentityArgs(line: string, defaultJson: boolean): IdentityArgs {
  const tokens = line.trim().split(/\s+/u).slice(1).filter(Boolean);
  let json = defaultJson;
  let yes = false;
  let overwrite = false;
  let preview = false;
  const positional: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "--json") json = true;
    else if (token === "--yes") yes = true;
    else if (token === "--overwrite") overwrite = true;
    else if (token === "--preview") preview = true;
    else positional.push(token);
  }
  if (positional[0]?.toLowerCase() === "edit") {
    if (positional.length !== 2 || !isPersonalIdentityFile(positional[1]!)) {
      return {
        ok: false,
        json,
        yes,
        overwrite,
        preview,
        error: "usage: /identity edit <SOUL.md|IDENTITY.md|USER.md|BOOTSTRAP.md>",
      };
    }
    return { ok: true, json, yes, overwrite, preview, edit: positional[1] as PersonalIdentityFile };
  }
  return {
    ok: true,
    json,
    yes,
    overwrite,
    preview,
    ...(positional.length > 0 ? { name: positional.join(" ") } : {}),
  };
}

function formatIdentityError(error: string, json: boolean): string {
  return json
    ? `${JSON.stringify({ commandError: { command: "/identity", error } })}\n`
    : `  /identity: ${error}\n`;
}
