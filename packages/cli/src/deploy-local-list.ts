import path from "node:path";
import { DEFAULT_RESOURCE_PREFIX, localDockerList } from "@omega/agent-server";
import { location } from "./deploy-local-management.js";
import type { DeployArgs, DeployCommandIo } from "./deploy-command.js";
import type { DeployOutputRedactor } from "./deploy-connection-output.js";

const own = <T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined => Object.hasOwn(value, key) ? value[key] : undefined;
const clean = (value: string, output: DeployOutputRedactor) => output.text(value).replace(/[\u0000-\u001f\u007f-\u009f]/gu, "");

/** `omega deploy list --local-docker`: read-only; this project's deployments, or every labelled one on the host with --host. */
export async function localListCommand(parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor): Promise<number> {
  const environment = own(parsed, "envName"), projectPath = own(parsed, "projectPath") ?? process.cwd();
  const name = environment === undefined ? own(parsed, "name") : location(parsed).name, prefix = own(parsed, "prefix");
  const projectRoot = path.basename(projectPath) === "omega.studio.json" ? path.dirname(projectPath) : projectPath;
  const rows = await localDockerList({ projectRoot, all: own(parsed, "listAll") === true, ...(name === undefined ? {} : { name }),
    ...(environment === undefined ? {} : { environment }),
    ...(prefix === undefined || prefix === DEFAULT_RESOURCE_PREFIX ? {} : { prefix }) });
  if (name !== undefined && rows.length === 0) { io.printError(clean(`No local Docker deployment named ${name}. Deploy it with omega deploy --local-docker, or check --project, --name and --host${environment === undefined ? "" : ", or select another --env-name"}.`, output)); return 1; }
  if (own(parsed, "json") === true) {
    io.print(JSON.stringify(output.value({ deployments: rows }), null, 2).replace(/[\u007f-\u009f]/gu, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`));
    return 0;
  }
  if (rows.length === 0) { io.print("No local Docker deployments."); return 0; }
  for (const line of formatLocalDockerListLines(rows)) {
    io.print(clean(line, output));
  }
  return 0;
}

export function formatLocalDockerListLines(rows: Awaited<ReturnType<typeof localDockerList>>): string[] {
  if (rows.length === 0) return ["No local Docker deployments."];
  const width = Math.max(...rows.map((row) => row.name.length));
  const lines: string[] = [`${rows.length} deployment${rows.length === 1 ? "" : "s"}:`];
  for (const row of rows) {
    const liveLabel = row.liveRevision ?? (row.pendingCutover !== undefined ? "unknown (pending cutover)" : "none");
    lines.push(`  ${row.name.padEnd(width)}  revision ${row.revision ?? "none"} ${row.status}, live revision ${liveLabel}  ${row.url ?? "no port"}  environment ${row.environment ?? "-"}`);
    if (row.pendingCutover !== undefined) {
      lines.push(`    pending cutover: r${row.pendingCutover.fromRevision} -> r${row.pendingCutover.toRevision} (candidate ${row.pendingCutover.candidateHealth}); reconcile via: ${row.pendingCutover.recoveryCommand}`);
    }
  }
  return lines;
}
