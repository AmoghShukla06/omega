import { statSync } from "node:fs";
import path from "node:path";
import type { RunOutput } from "@omega/core";

export interface ChatCompletionFileCheck {
  readonly protocol: "omega-chat-completion-file-check/v1";
  readonly written: readonly string[];
  readonly missing: readonly string[];
  readonly unchecked: readonly string[];
  readonly notice?: string;
}

/** The runtime checks claimed file paths; this is the host-owned, user-facing receipt. */
export function chatCompletionFileCheck(
  output: Pick<RunOutput, "metadata" | "toolResults">,
  workspaceRoot: string,
  changedFiles: readonly string[] = [],
): ChatCompletionFileCheck | undefined {
  const raw = output.metadata?.completionContract;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const receipt = raw as Readonly<Record<string, unknown>>;
  const missing = relativePaths(receipt, "missingOutputs").concat(
    relativePaths(receipt, "missingClaimedFiles"),
  );
  const unchecked = relativePaths(receipt, "uncheckedPaths");
  const root = path.resolve(workspaceRoot);
  const written = changedFiles
    .map((file) => absoluteWorkspacePath(root, file))
    .filter((file): file is string => file !== undefined && nonEmptyRegularFile(file));
  const missingAbsolute = missing.map((file) => absoluteWorkspacePath(root, file)).filter(isString);
  const uncheckedAbsolute = unchecked
    .map((file) => absoluteWorkspacePath(root, file))
    .filter(isString);
  const lines = [
    written.length > 0 ? `Files written and checked: ${written.join(", ")}` : undefined,
    missingAbsolute.length > 0
      ? `File check failed (missing or empty): ${missingAbsolute.join(", ")}`
      : undefined,
    uncheckedAbsolute.length > 0
      ? `File check could not complete: ${uncheckedAbsolute.join(", ")}`
      : undefined,
  ].filter(isString);
  // A turn with nothing written, missing or unchecked keeps its JSON record unchanged.
  if (lines.length === 0) return undefined;
  return {
    protocol: "omega-chat-completion-file-check/v1",
    written,
    missing: missingAbsolute,
    unchecked: uncheckedAbsolute,
    ...(lines.length > 0 ? { notice: lines.join("\n") } : {}),
  };
}

function relativePaths(receipt: Readonly<Record<string, unknown>>, field: string): string[] {
  const value = receipt[field];
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function absoluteWorkspacePath(root: string, file: string): string | undefined {
  const absolute = path.resolve(root, file);
  const relative = path.relative(root, absolute);
  return relative === "" || relative.startsWith("..") || path.isAbsolute(relative)
    ? undefined
    : absolute;
}

function nonEmptyRegularFile(file: string): boolean {
  try {
    const stat = statSync(file);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

function isString(value: string | undefined): value is string {
  return value !== undefined;
}
