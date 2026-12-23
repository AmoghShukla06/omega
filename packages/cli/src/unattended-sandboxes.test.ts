import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { chatForgeSandboxOptions } from "./chat/forge-sandbox.js";
import { codeWorkerChatSandboxPolicy } from "./code-worker-chat-runtime.js";

/**
 * Every place in the CLI that makes a sandbox for commands, and who answers for them. On Linux without the mount
 * namespace, `confineShell: "auto"` leaves a command the host's Unix sockets unless the sandbox says `unattended: true`.
 *
 * - `nobody`: commands run without a person's yes. The file says `unattended: true` once, where it makes the policy.
 * - `asks`: chat's gate asks before every command there (or refuses it where nobody can answer), or Omega runs its own command.
 * - `off`: the sandbox sets no `confineShell`, so nothing here applies.
 *
 * A place that is new here: decide which one it is, and add it. If nobody answers, set `unattended: true`.
 */
const PLACES: Record<
  string,
  { readonly made: number; readonly answers: "nobody" | "asks" | "off" }
> = {
  "chat/background-runtime.ts": { made: 2, answers: "asks" },
  "chat/forge-sandbox.ts": { made: 1, answers: "nobody" },
  "chat/read-root-sandbox.ts": { made: 5, answers: "asks" },
  "chat/sandbox-policy.ts": { made: 3, answers: "asks" },
  "chat/tool-runtime.ts": { made: 2, answers: "asks" },
  "chat/tui/live-controller.ts": { made: 1, answers: "off" },
  "chat/tui/mock-controller.ts": { made: 1, answers: "asks" },
  "chat/tui/workspace-diff.ts": { made: 1, answers: "asks" },
  "cli-main.ts": { made: 2, answers: "off" },
  "code-worker-chat-runtime.ts": { made: 2, answers: "nobody" },
  "delegated-work-command-runner.ts": { made: 2, answers: "off" },
  "delegated-work-mailbox-control.ts": { made: 1, answers: "off" },
  "setup-command.ts": { made: 1, answers: "asks" },
  "society-run-command.ts": { made: 1, answers: "nobody" },
  "society/execution-verifier.ts": { made: 2, answers: "nobody" },
  "society/member-copies-runtime.ts": { made: 3, answers: "asks" },
  "society/share-tools-sandbox.ts": { made: 1, answers: "off" },
  "subagent-env-policy.ts": { made: 2, answers: "off" },
  "web-command.ts": { made: 1, answers: "nobody" },
  "worker-runtime-command.ts": { made: 2, answers: "off" },
};

const SOURCE = path.dirname(fileURLToPath(import.meta.url));
const MAKES =
  /\bnew (?:LocalSandbox|ChatReceiptSandbox|ReadRootSandbox)\(|\bcreateSandbox\((?!\))|\bextends LocalSandbox\b/gu;

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sources(file);
    return /\.tsx?$/u.test(entry.name) &&
      !/\.(?:test|child|fixture|d)\.|test-helper|test-support/u.test(entry.name)
      ? [file]
      : [];
  });
}
/** The code without comments, so a class named in one is not counted. */
function code(file: string): string {
  return readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/(^|[^:])\/\/.*$/gmu, "$1");
}

describe("sandboxes for commands nobody answers", () => {
  const found = new Map(
    sources(SOURCE).flatMap((file) => {
      const made = [...code(file).matchAll(MAKES)].length;
      return made === 0
        ? []
        : [
            [
              path.relative(SOURCE, file).split(path.sep).join("/"),
              { made, text: code(file) },
            ] as const,
          ];
    }),
  );
  it("every place that makes a command sandbox is listed with who answers for its commands", () => {
    expect(Object.fromEntries([...found].map(([file, { made }]) => [file, made]).sort())).toEqual(
      Object.fromEntries(
        Object.entries(PLACES)
          .map(([file, { made }]) => [file, made] as const)
          .sort(),
      ),
    );
  });
  it("a place where nobody answers says so, and no other place does", () => {
    for (const [file, place] of Object.entries(PLACES)) {
      const says = [...(found.get(file)?.text ?? "").matchAll(/\bunattended: true\b/gu)].length;
      expect(says, file).toBe(place.answers === "nobody" ? 1 : 0);
    }
  });
  it("the policies carry it, whatever the flags", () => {
    for (const args of [[], ["--no-command-approval"], ["--confine-shell", "required"]]) {
      expect(codeWorkerChatSandboxPolicy({ args, sandboxRoot: SOURCE })).toMatchObject({
        unattended: true,
      });
    }
    const forge = chatForgeSandboxOptions([], () => SOURCE) as {
      readonly sandbox?: { readonly policy?: unknown };
    };
    expect(forge.sandbox?.policy).toMatchObject({ unattended: true });
  });
});
