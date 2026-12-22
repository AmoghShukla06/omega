import type { ToolCall, ToolResult } from "./types.js";

export interface ExecutedCompletionClaimIssue {
  readonly command?: string;
  readonly reason: string;
}

/** A call/result pair captured by the runtime at the actual tool-dispatch boundary. */
export interface ExecutedCompletionToolEvidence {
  readonly call: ToolCall;
  readonly result: ToolResult;
  /** True unless the runtime registry explicitly declares this tool read-only. */
  readonly mutating: boolean;
}

interface ParsedCompletionClaim {
  readonly command?: string;
  readonly duplicateFields: boolean;
}

/**
 * Reject a structured final-answer claim when it says a command ran but runtime-owned execution
 * evidence cannot match that exact command to an exit-zero, non-timeout terminal result.
 */
export function executedCompletionClaimIssue(
  content: unknown,
  evidence: readonly ExecutedCompletionToolEvidence[]
): ExecutedCompletionClaimIssue | undefined {
  const text = completionText(content);
  if (text === undefined) return undefined;

  const claims = completionClaims(text);
  if (claims.length === 0) {
    if (!/"verificationCommandExecuted"\s*:\s*true\b/.test(text)) return undefined;
    return {
      reason: "The final answer claims verificationCommandExecuted=true outside a single valid JSON proof object."
    };
  }

  for (const claim of claims) {
    if (claim.duplicateFields) {
      return {
        ...(claim.command !== undefined ? { command: claim.command } : {}),
        reason: "The executed-command proof contains duplicate verification fields and is ambiguous."
      };
    }
    const command = claim.command?.trim();
    if (!command) {
      return { reason: "The final answer claims verificationCommandExecuted=true but has no non-empty verificationCommand." };
    }

    let exactCallSeen = false;
    let latestSuccessfulIndex = -1;
    for (const [index, item] of evidence.entries()) {
      if (item.call.name !== "terminal.exec") continue;
      const invoked = stringArgument(item.call.arguments, "cmd") ?? stringArgument(item.call.arguments, "command");
      if (invoked !== command) continue;
      exactCallSeen = true;
      if (successfulTerminalResult(item)) {
        latestSuccessfulIndex = index;
      }
    }
    if (!exactCallSeen) {
      return {
        command,
        reason: `verificationCommandExecuted=true is unsupported because this exact terminal command was not run: ${command}`
      };
    }
    if (latestSuccessfulIndex < 0) {
      return {
        command,
        reason: `The claimed verificationCommand ran, but no matching exit-zero, non-timeout terminal result exists: ${command}`
      };
    }
    const laterMutation = evidence.slice(latestSuccessfulIndex + 1).find((item) => item.mutating);
    if (laterMutation !== undefined) {
      return {
        command,
        reason: `verificationCommandExecuted=true is stale because ${laterMutation.call.name} mutated state after the matching verification command: ${command}`
      };
    }
  }
  return undefined;
}

function completionText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const text = content
    .filter((part): part is { readonly type: "text"; readonly text: string } =>
      isRecord(part) && part.type === "text" && typeof part.text === "string"
    )
    .map((part) => part.text)
    .join("\n");
  return text.length > 0 ? text : undefined;
}

function completionClaims(text: string): ParsedCompletionClaim[] {
  const claims: ParsedCompletionClaim[] = [];
  for (const candidate of jsonObjectCandidates(text)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || parsed.verificationCommandExecuted !== true) continue;
    claims.push({
      ...(typeof parsed.verificationCommand === "string" ? { command: parsed.verificationCommand } : {}),
      duplicateFields: hasAmbiguousVerificationFields(candidate)
    });
  }
  return claims;
}

function jsonObjectCandidates(text: string): string[] {
  const output: string[] = [];
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let cursor = start; cursor < text.length; cursor += 1) {
      const character = text[cursor];
      if (inString) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === "\"") inString = false;
        continue;
      }
      if (character === "\"") {
        inString = true;
      } else if (character === "{") {
        depth += 1;
      } else if (character === "}") {
        depth -= 1;
        if (depth === 0) {
          output.push(text.slice(start, cursor + 1));
          start = cursor;
          break;
        }
      }
    }
  }
  return output;
}

function hasAmbiguousVerificationFields(value: string): boolean {
  const fields = topLevelFieldNames(value);
  if (fields === undefined) return true;
  return fields.filter((field) => field === "verificationCommand").length !== 1 ||
    fields.filter((field) => field === "verificationCommandExecuted").length !== 1;
}

function topLevelFieldNames(value: string): string[] | undefined {
  const fields: string[] = [];
  let depth = 0;
  let stringStart = -1;
  let stringDepth = -1;
  let escaped = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (stringStart >= 0) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === "\"") {
        if (stringDepth === 1) {
          let cursor = index + 1;
          while (/\s/.test(value[cursor] ?? "")) cursor += 1;
          if (value[cursor] === ":") {
            try {
              const field: unknown = JSON.parse(value.slice(stringStart, index + 1));
              if (typeof field !== "string") return undefined;
              fields.push(field);
            } catch {
              return undefined;
            }
          }
        }
        stringStart = -1;
        stringDepth = -1;
      }
      continue;
    }
    if (character === "\"") {
      stringStart = index;
      stringDepth = depth;
    } else if (character === "{") {
      depth += 1;
    } else if (character === "}") {
      depth -= 1;
    }
  }
  return stringStart < 0 && depth === 0 ? fields : undefined;
}

function stringArgument(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const candidate = value[key];
  return typeof candidate === "string" ? candidate : undefined;
}

function successfulTerminalResult(item: ExecutedCompletionToolEvidence): boolean {
  if (
    item.result.id !== item.call.id ||
    item.result.name !== "terminal.exec" ||
    item.result.ok !== true ||
    !isRecord(item.result.content)
  ) {
    return false;
  }
  const meta = item.result.metadata;
  if (
    isRecord(meta) &&
    (meta.toolExecuted === false ||
      meta.suppliedByMiddleware === true ||
      meta.wrapAnswered === true ||
      meta.reviewerResponded === true ||
      meta.repeatSuppressed === true)
  ) {
    return false;
  }
  return item.result.content.exitCode === 0 && item.result.content.timedOut === false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
