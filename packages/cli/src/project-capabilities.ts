import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  PROJECT_CAPABILITIES_FILENAME,
  parseProjectCapabilities,
  type ProjectCapabilitySource
} from "@omega/core";
import { sanitizeJsonParseError } from "./run-spec-file.js";

/**
 * PROJECT-LOCAL CAPABILITIES for the CLI: where `omega run` (and every surface that evaluates a contract
 * the way it does) finds a project's `omega.capabilities.json`. The protocol itself (parsing, the explicit
 * stubs a declared tool becomes, the merge into the run's registries) lives in @omega/core's
 * project-capabilities.ts, so `omega run` and Studio (`omega dev`, `omega serve`, a deployment) read one
 * declaration one way. Its names are re-exported here for the CLI's existing callers.
 */
export {
  PROJECT_CAPABILITIES_FILENAME,
  PROJECT_CAPABILITIES_PROTOCOL,
  parseProjectCapabilities,
  projectCapabilityToolDefinition,
  registerProjectCapabilities,
  type ProjectCapabilities,
  type ProjectCapabilityRegistration,
  type ProjectCapabilitySource,
  type ProjectCapabilityTool
} from "@omega/core";

/**
 * Where a project's capability manifest lives: beside the spec the command was pointed at, then the
 * working directory. Both are "the project", and a spec passed by absolute path from elsewhere must
 * still find its own manifest.
 */
export function findProjectCapabilitiesFile(input: {
  readonly specPath?: string | undefined;
  readonly cwd?: string;
  readonly explicit?: string | undefined;
}): string | undefined {
  if (input.explicit !== undefined) {
    return path.resolve(input.explicit);
  }
  const candidates: string[] = [];
  if (input.specPath !== undefined) {
    candidates.push(path.resolve(path.dirname(path.resolve(input.specPath)), PROJECT_CAPABILITIES_FILENAME));
  }
  candidates.push(path.resolve(input.cwd ?? process.cwd(), PROJECT_CAPABILITIES_FILENAME));
  return candidates.find((candidate) => existsSync(candidate));
}

/** Read the project's manifest, or undefined when the project declares none. */
export async function loadProjectCapabilities(input: {
  readonly specPath?: string | undefined;
  readonly cwd?: string;
  readonly explicit?: string | undefined;
}): Promise<ProjectCapabilitySource | undefined> {
  const file = findProjectCapabilitiesFile(input);
  if (file === undefined) {
    return undefined;
  }
  // A UTF-8 byte order mark (Windows Notepad, PowerShell `-Encoding UTF8`) is not JSON syntax; RFC 8259 lets a
  // parser ignore it, and JSON.parse does not.
  const text = (await readFile(file, "utf8")).replace(/^\uFEFF/u, "");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    // Name the file and say what is wrong without echoing its bytes (V8's message quotes the file's start).
    throw new Error(`the project capability manifest ${file} is not valid JSON: ${sanitizeJsonParseError(error)}`);
  }
  const capabilities = parseProjectCapabilities(value, file);
  return { file, capabilities };
}
