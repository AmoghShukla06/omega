import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import { loadTaskTreeClaims } from "./task-tree-claims.js";
import type { ChatSlashCommand } from "../chat-slash-registry.js";

export interface ClaimsSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly workspaceRoot: string;
}

export function createClaimsSlashCommand<Ctx>(
  input: ClaimsSlashCommandInput,
): ChatSlashCommand<Ctx> {
  return {
    name: "/claims",
    summary: "show active task-tree path and resource claims",
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      const json = input.json || line.includes("--json");
      const snapshot = await loadTaskTreeClaims(input.workspaceRoot);
      const claims = snapshot.latest.map((lease) => ({
        leaseId: lease.leaseId,
        owner: lease.owner.id,
        status: lease.status,
        paths: lease.paths.filter((path) => !path.startsWith("resource:")),
        resources: lease.paths
          .filter((path) => path.startsWith("resource:"))
          .map((path) => path.slice("resource:".length)),
        expiresAt: lease.expiresAt,
      }));
      if (json) {
        writeOut(
          input.io,
          `${JSON.stringify({ claims, activeCount: snapshot.active.length, expiredCount: snapshot.expired.length })}\n`,
        );
        return;
      }
      writeOut(
        input.io,
        claims.length === 0
          ? "\n  No task-tree claims are active.\n\n"
          : `\n  Task-tree claims (${snapshot.active.length} active):\n${claims.map((claim) => `    ${claim.leaseId} · ${claim.status} · ${[...claim.paths, ...claim.resources.map((resource) => `resource:${resource}`)].join(", ")}${claim.expiresAt !== undefined ? ` · expires ${claim.expiresAt}` : ""}`).join("\n")}\n\n`,
      );
    },
  };
}
