// `omega serve` says once, when it starts, that other users can open the token file it was given, and still serves.
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mintServeToken, resolveServeToken, serveTokenDigest } from "@omega/agent-server";
import { afterEach, describe, expect, it } from "vitest";
import { serveCommand } from "./serve-command.js";
import { sharedTokenFileWarning } from "./serve-token-file-mode.js";

const FIXTURE = fileURLToPath(
  new URL("../../agent-server/fixtures/serve-fixture", import.meta.url),
);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = (parent: string): string => {
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(path.join(parent, "omega-serve-token-mode-"));
  dirs.push(dir);
  return dir;
};

function tokenFile(dir: string, mode: number, text = mintServeToken()): string {
  const file = path.join(dir, `token-${mode.toString(8)}`);
  writeFileSync(file, `${text}\n`);
  chmodSync(file, mode);
  return file;
}

/** Start `omega serve` with this token file, wait for its Token line, stop it; what it wrote to standard error. */
async function served(
  project: string,
  file: string,
  ...more: readonly string[]
): Promise<string[]> {
  const errors: string[] = [];
  const stop = new AbortController();
  let started = false;
  const code = await serveCommand(
    [
      ...["--project", project, "--port", "0", "--store", path.join(project, "runs.sqlite")],
      ...["--token-file", file, "--grace-ms", "0", ...more],
    ],
    {
      print: (line) => {
        if (!line.startsWith("  Token ")) return;
        started = true;
        stop.abort();
      },
      printError: (line) => errors.push(line),
      stop: stop.signal,
    },
  );
  expect({ code, started }, errors.join("\n")).toEqual({ code: 0, started: true });
  return errors.filter((line) => line.includes("token file"));
}

describe.skipIf(process.platform === "win32")("omega serve and the mode of its token file", () => {
  it("warns once with the file, its mode and the fix, serves, and leaves the mode as it is", async () => {
    // Under the package, so that the project's own imports resolve.
    const project = tempDir(fileURLToPath(new URL("../.omega", import.meta.url)));
    cpSync(FIXTURE, project, { recursive: true });
    const others = tokenFile(project, 0o644);
    expect(await served(project, others)).toEqual([
      `omega serve: warning: token file ${others} is mode 0644; run chmod 600 ${others}`,
    ]);
    expect(statSync(others).mode & 0o777).toBe(0o644);
    const group = tokenFile(project, 0o640);
    expect(await served(project, group, "--create-token-file")).toEqual([
      `omega serve: warning: token file ${group} is mode 0640; run chmod 600 ${group}`,
    ]);
    expect(await served(project, tokenFile(project, 0o600))).toEqual([]);
  }, 120_000);

  it("says nothing about a file it created, one that holds only a digest, or a token from the environment", () => {
    const dir = tempDir(tmpdir());
    const digest = tokenFile(dir, 0o644, serveTokenDigest(mintServeToken()));
    const created = path.join(dir, "new", "token");
    for (const options of [
      { tokenFile: digest, env: {} },
      { tokenFile: created, createTokenFile: true, env: {} },
      { env: { OMEGA_SERVE_TOKEN: mintServeToken() } },
    ])
      expect(sharedTokenFileWarning(resolveServeToken(options))).toBeUndefined();
  });

  it("quotes a path the shell would split", () => {
    const dir = path.join(tempDir(tmpdir()), "my project");
    mkdirSync(dir);
    const file = tokenFile(dir, 0o644);
    expect(sharedTokenFileWarning(resolveServeToken({ tokenFile: file, env: {} }))).toBe(
      `warning: token file ${file} is mode 0644; run chmod 600 '${file}'`,
    );
  });
});
