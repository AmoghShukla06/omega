// every studio file the deploy path parses as JSON reports why it is not valid JSON from the parser's kind of
// error and its line and column only: never a marker the file holds, never the one character V8's "Unexpected token 'x'"
// names, and never the text of a message without V8's ", <excerpt>" clause (`"undefined" is not valid JSON`).
// Production loaders on temp-dir files; only the protected loader's bootstrap plumbing is a stand-in.
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadStudioProject } from "../project/entry-loader.js";
import { importedLangGraphAuth } from "../project/foreign-sources.js";
import { discoverStudioProject } from "../project/manifest.js";
import { studioProjectContextRepairPolicyEnv } from "../worker/context-repair-policies.js";
import { createProtectedProjectLoader } from "./protected-project-loader.js";

vi.mock("./private-runtime-bridge.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./private-runtime-bridge.js")>(),
  lifecycleFor: () => ({
    assertLive: () => undefined,
    afterAwait: (_ticket: unknown, _states: unknown, pending: Promise<unknown>) => pending,
    view: () => ({ generationId: 1 }),
    ticketRequest: () => "parse-error-test"
  }),
  protectedImportsFor: () => ({
    callProject: (_ticket: unknown, action: () => unknown) => action(),
    importFile: async () => { throw new Error("no project code"); }
  })
}));

/** [label, file content, strings the message must never hold, what the reason must say]. */
const BAD_JSON: ReadonlyArray<readonly [string, string, readonly string[], string]> = [
  // Under 21 bytes V8 quotes the whole source, and names the bad token's first character.
  ["short whole-source file", '{"a":Z1286M}', ["Z1286M", "'Z'"], "JSON Unexpected character"],
  // Longer: V8 quotes about ten characters either side of a bad value token.
  ["marker as the bad value", '{"pad":"aaaaaaaaaaaaaaaaaaaaaaaaaaaa","k":OMEGA_1286_JSON_MARK}', ["OMEGA_1286_JSON_MARK", "'O'"], "JSON Unexpected character"],
  // A one-byte token: the old reason kept "Unexpected token 'q'" after the excerpt was stripped.
  ["one-byte token", '{"a":q}', ["'q'", '"{"a":q}"'], "JSON Unexpected character"],
  // A V8 message without the ", " the old excerpt rule needed: it passed through whole.
  ["message without the excerpt clause", "undefined", ["undefined"], "JSON syntax error"],
  // A reason on the fixed list keeps its words, with V8's line and column.
  ["missing comma on line 3", '{\n  "a": 1\n  "b": 2\n}', [], "JSON Expected ',' or '}' after property value at line 3 column 3"]
];

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function project(files: Readonly<Record<string, string>>): Promise<string> {
  const root = realpathSync(await mkdtemp(path.join(tmpdir(), "omega-parse-no-excerpt-")));
  roots.push(root);
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  return root;
}

function expectReason(message: string, prefix: string, forbidden: readonly string[], reason: string): void {
  expect(message).toContain(`${prefix}${reason}`);
  for (const marker of forbidden) expect(message).not.toContain(marker);
}

function thrown(run: () => unknown): string {
  try { run(); } catch (error) { return error instanceof Error ? error.message : String(error); }
  throw new Error("expected a parse error");
}

async function entryError(load: "protected" | "public", root: string) {
  const source = discoverStudioProject(root);
  const { project: loaded } = load === "public"
    ? await loadStudioProject(source, { env: {}, importModule: (url: string) => import(url) })
    : await createProtectedProjectLoader({} as never).load({} as never, source as never, { beforeImport: async () => undefined } as never);
  const failed = loaded.entries.find((entry) => entry.loadError != null);
  expect(failed).toBeDefined();
  return failed!.loadError!;
}

describe.each(BAD_JSON)("deploy-path JSON parse errors quote nothing from the file: %s", (_label, content, forbidden, reason) => {
  it.each(["protected", "public"] as const)("the %s entry loader on omega.agent.json", async (load) => {
    const root = await project({ "omega.agent.json": content });
    const error = await entryError(load, root);
    expect(error.code).toBe("module_failed");
    expectReason(error.message, "omega.agent.json is not valid JSON: ", forbidden, reason);
    expect(JSON.stringify(error)).not.toContain(forbidden[0] ?? "\u0000");
    expect(error.hint).toMatch(/^Fix the JSON syntax in .*omega\.agent\.json$/);
  });

  it("omega.capabilities.json beside a JSON entry", async () => {
    const root = await project({ "omega.agent.json": '{"name":"agent"}', "omega.capabilities.json": content });
    for (const load of ["protected", "public"] as const) {
      expectReason((await entryError(load, root)).message, "omega.capabilities.json is not valid JSON: ", forbidden, reason);
    }
  });

  it("omega.studio.json", async () => {
    const root = await project({ "omega.studio.json": content });
    expectReason(thrown(() => discoverStudioProject(root)), "omega.studio.json is not valid JSON: ", forbidden, reason);
  });

  it("langgraph.json read for its auth", async () => {
    const root = await project({ "langgraph.json": content });
    expectReason(thrown(() => importedLangGraphAuth(root)), "./langgraph.json is not valid JSON: ", forbidden, reason);
  });

  it(".omega/context-repair-policy-records.json warns without its text", async () => {
    const root = await project({ ".omega/context-repair-policy-records.json": content });
    const lines: string[] = [];
    expect(studioProjectContextRepairPolicyEnv({}, root, (line) => lines.push(line))).toEqual({});
    expect(lines).toHaveLength(1);
    expectReason(lines[0]!, "Context repair policy records at .omega/context-repair-policy-records.json could not be read (", forbidden, reason);
  });
});

describe("omega.capabilities.json values are never echoed", () => {
  it.each([
    ["a marker", "OMEGA_1286_PROTO_MARK", ["OMEGA_1286_PROTO_MARK"]],
    ["a one-byte value", "Q", ["'Q'"]]
  ])("an unsupported protocol holding %s", async (_label, protocol, forbidden) => {
    const root = await project({ "omega.agent.json": '{"name":"agent"}', "omega.capabilities.json": JSON.stringify({ protocol, tools: [] }) });
    for (const load of ["protected", "public"] as const) {
      const message = (await entryError(load, root)).message;
      expect(message).toContain("omega.capabilities.json cannot be used: ./omega.capabilities.json declares a protocol that is not a protocol id");
      for (const marker of forbidden) expect(message).not.toContain(marker);
    }
  });
});
