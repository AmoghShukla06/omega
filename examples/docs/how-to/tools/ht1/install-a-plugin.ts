// The how-to "Install a plugin", as CI runs it: in a temporary directory with its own HOME and
// OMEGA_HOME, lay out the notes plugin (its manifest here, and cookbook 16's notes server as the
// program it runs), then install it disabled, verify it, enable it, and list it, with the built
// `omega` CLI. It prints each command and what the CLI printed; the temporary directory prints as
// <dir> and the fingerprint as <fingerprint>. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht1/install-a-plugin.ts
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { omega, type CliRun } from "./omega-cli.ts";

export const MANIFEST = fileURLToPath(new URL("./notes-plugin/omega.plugin.json", import.meta.url));
export const SERVER = fileURLToPath(
  new URL("../../../../cookbook/16-mcp-notes-agent/notes-server.mjs", import.meta.url)
);

/** Lay out the plugin directory: the manifest and the server it runs. */
export function layOutPlugin(dir: string) {
  mkdirSync(dir, { recursive: true });
  copyFileSync(MANIFEST, join(dir, "omega.plugin.json"));
  copyFileSync(SERVER, join(dir, "notes-server.mjs"));
}

export interface Step {
  readonly command: string;
  readonly run: CliRun;
  /** Print only the last lines of what the CLI printed. */
  readonly tail?: number;
}

export async function main(): Promise<Step[]> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omega-docs-ht1-plugins-")));
  const home = join(dir, "home");
  mkdirSync(home);
  layOutPlugin(join(dir, "notes-plugin"));
  const configured = { NOTES_FILE: join(dir, "notes.json") };
  const steps: Step[] = [];
  const step = (command: string, args: string[], env: Record<string, string> = {}, tail?: number) => {
    steps.push({ command, run: omega(args, dir, home, env), ...(tail !== undefined ? { tail } : {}) });
  };
  const mask = (text: string) =>
    text.replaceAll(dir, "<dir>").replace(/sha256:[0-9a-f]{16}/g, "sha256:<fingerprint>").trimEnd();
  try {
    step("omega plugins add ./notes-plugin --disabled   # off a terminal", ["plugins", "add", "./notes-plugin", "--disabled"], {}, 2);
    step("omega plugins add ./notes-plugin --disabled --yes", ["plugins", "add", "./notes-plugin", "--disabled", "--yes"]);
    step("omega plugins verify acme.notes", ["plugins", "verify", "acme.notes"]);
    step("NOTES_FILE=$PWD/notes.json omega plugins enable acme.notes --unconfined", ["plugins", "enable", "acme.notes", "--unconfined"], configured);
    step("omega plugins list", ["plugins", "list"]);
    step("NOTES_FILE=$PWD/notes.json omega plugins list", ["plugins", "list"], configured);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const { command, run, tail } of steps) {
    console.log(`$ ${command}`);
    const shown = mask(run.stdout);
    console.log(tail === undefined ? shown : `…\n${shown.split("\n").slice(-tail).join("\n")}`);
    console.log(`(exit ${run.status})`);
  }
  return steps;
}

if (process.argv[1] === import.meta.filename) await main();
