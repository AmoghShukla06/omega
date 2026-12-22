// omega.studio.json `build`, entry, env and langgraph.json validation messages on the deploy path name the
// field and the shape it expects. A key, name or value that failed its check, or that looks like a credential, is shown
// only by its length or kind: never its text. Every bad key and value below holds the marker.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseBuildConfig } from "./build-config.js";
import { shownPackageName, shownSpec, specProblem } from "./deps/package-manifest.js";
import { checkDeployProject } from "./project-check.js";

const MARK = "REF1286";
const DOTENV_KEY = `OPENAI_API_KEY=sk-live-${MARK}abcdefghijklmnop`;
const TOKEN_NAME = `ghp_${MARK}abcdefghijklmnopqrstuvwx`;

function problemsOf(build: unknown): string {
  return parseBuildConfig(build).problems.join("\n");
}

describe("omega.studio.json build problems show no key or value from the file", () => {
  it.each([
    ["a dotenv line used as a build key", { [DOTENV_KEY]: 1 }, "unknown field an unknown key"],
    ["a token-shaped build key", { [TOKEN_NAME]: 1 }, "unknown field an unknown key"],
    ["build.node as an object", { node: { token: `sk-${MARK}abcdefghijklmnopqrstu` } }, "got an object"],
    ["build.node as a string", { node: `${MARK}-22` }, "got a string of 10 chars"],
    ["build.node as a list", { node: [MARK] }, "got a list"],
    ["a bad Debian package", { systemPackages: [`${MARK} ffmpeg`] }, "systemPackages[0] is not a Debian package name (14 chars"],
    ["a bad apk package", { imageDistro: "wolfi", systemPackages: [`${MARK}!jq`] }, "systemPackages[0] is not an apk package name (10 chars"],
    ["a duplicate token-shaped package", { systemPackages: ["jq", `sk-${MARK.toLowerCase()}abcdefghijklmnopqrstuv`, `sk-${MARK.toLowerCase()}abcdefghijklmnopqrstuv`] }, "systemPackages[2] repeats an earlier package"],
    ["an instruction that is not a Dockerfile word", { dockerfileLines: [`${MARK}X echo hi`] }, "is not a Dockerfile instruction"],
    ["an ENV name that is not a variable name", { dockerfileLines: [`ENV ${MARK}-bad=1`] }, "is not an environment variable name"],
    ["a reserved ENV name that looks like a token", { dockerfileLines: [`ENV OMEGA_BRIDGE_${TOKEN_NAME}=1`] }, "is set by the deployment itself"],
    ["a secret-named ENV that looks like a token", { dockerfileLines: [`ENV MY_TOKEN_${MARK}abcdef0123456789ABCDEF0123=1`] }, "--secret NAME"],
    ["a secret-named ARG that looks like a token", { dockerfileLines: [`ARG MY_TOKEN_${MARK}abcdef0123456789ABCDEF0123=1`] }, "puts a value in the image"],
    ["a secret-named LABEL that is not a safe name", { dockerfileLines: [`LABEL "${MARK} password"=1`] }, "puts a value in the image"]
  ])("%s", (_label, build, says) => {
    const message = problemsOf(build);
    expect(message).toContain(says);
    expect(message).not.toContain(MARK);
    expect(message.toLowerCase()).not.toContain(MARK.toLowerCase());
  });

  it("guard: safe names, majors and packages are still named", () => {
    expect(problemsOf({ cache: true })).toContain("build has unknown field cache (it takes");
    expect(problemsOf({ node: 18 })).toContain("build.node is 18;");
    expect(problemsOf({ systemPackages: ["jq", "jq"] })).toContain("systemPackages lists jq twice.");
    expect(problemsOf({ dockerfileLines: ["USER root"] })).toContain("USER would change how the image starts");
    expect(problemsOf({ dockerfileLines: ["ENV API_KEY=x"] })).toContain("ENV API_KEY puts a value in the image");
    expect(problemsOf({ dockerfileLines: ["ENV OMEGA_SERVE_TOKEN=x"] })).toContain("OMEGA_SERVE_TOKEN is set by the deployment itself");
  });
});

describe("dependency names and specs that look like a credential are not shown", () => {
  it("a token-shaped dependency name", () => {
    expect(shownPackageName(TOKEN_NAME)).not.toContain(MARK);
    expect(specProblem(TOKEN_NAME, "file:../x")).not.toContain(MARK);
    expect(shownPackageName("left-pad")).toBe("left-pad");
  });

  it("a semver spec whose prerelease looks like a token", () => {
    expect(shownSpec(`1.0.0-${MARK.toLowerCase()}abcdef0123456789abcdef01234`)).toBeUndefined();
    expect(shownSpec("^3.23.8")).toBe("^3.23.8");
  });
});

describe("checkDeployProject shows no key, id or path from omega.studio.json or langgraph.json", () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
  function project(files: Record<string, string>): string {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-deploy-no-echo-")));
    roots.push(root);
    for (const [name, text] of Object.entries(files)) writeFileSync(path.join(root, name), text);
    return root;
  }
  function refusal(root: string): string {
    try { checkDeployProject(root); } catch (error) { return error instanceof Error ? error.message : String(error); }
    throw new Error("expected the project to be refused");
  }
  const entry = (extra: Record<string, unknown> = {}) => ({ id: "wf", kind: "workflow", module: "./wf.mjs", export: "workflow", ...extra });

  it.each([
    ["a dotenv line used as a manifest key", { entries: [entry()], [DOTENV_KEY]: 1 }],
    ["a dotenv line used as an env key", { entries: [entry()], env: { [DOTENV_KEY]: "x" } }],
    ["an unknown threads key", { entries: [entry()], threads: { [TOKEN_NAME]: 1 } }],
    ["an invalid entry with a token-shaped id", { entries: [entry({ id: TOKEN_NAME, [DOTENV_KEY]: 1 })] }],
    ["a missing module under a token-shaped id", { entries: [entry({ id: TOKEN_NAME, module: "./missing.mjs" })] }]
  ])("%s", (_label, manifest) => {
    const root = project({ "omega.studio.json": JSON.stringify(manifest), "wf.mjs": "export const workflow = {};\n" });
    expect(refusal(root)).not.toContain(MARK);
  });

  it("a langgraph.json env path that is not a safe name", () => {
    const root = project({ "agent.mjs": "export const graph = {};\n",
      "langgraph.json": JSON.stringify({ graphs: { agent: "./agent.mjs:graph" }, env: `config/${MARK}.vars` }) });
    const message = refusal(root);
    expect(message).toContain("langgraph.json env names the dotenv file");
    expect(message).toContain("inline map");
    expect(message).not.toContain(MARK);
  });
});
