// census re-cut on train13-next 17d49795, site class (d): withConfirmCommand (packages/cli/src/deploy-pasteable.ts:49)
// cuts the CLI's CONFIRM sentence off a failure message that ends with it, for `omega deploy scale|rollback --local-docker`, and
// the top level masks the result only after the cut (output.text at packages/cli/src/deploy-command.ts:679). With --yes, a
// rollback whose image inspection fails carries Docker's stderr as free text (packages/agent-server/src/deploy/local-docker.ts:538,
// rethrown at packages/cli/src/deploy-local-management.ts:493). A registered value straddling that sentence left its start in
// the printed refusal, ahead of the appended "To confirm:" line.
// The value is a credential-named environment variable of 20 characters with no key shape: k drawn characters (offsets 1-19),
// then the first 20 - k characters of the sentence. The drawn alphabet holds no character of the case's static output (the same
// case with nothing drawn and nothing registered), of the sentence or of the placeholders, so the assertion is: no start of the
// value and no 3-character piece of it that touches a drawn character in what is printed. Assertion messages hold offsets and counts only.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const local = vi.hoisted(() => ({ rollback: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return { ...actual, rollbackLocalDocker: local.rollback };
});

const { LocalDeployError } = await import("@omega/agent-server");
const { deployCommand } = await import("./deploy-command.js");

const CONFIRM = " Repeat with --yes to confirm.";
const VALUE_LENGTH = 20;
const CANDIDATES = "QZXJVWqzxjvw";
const NAME = "OME50_RECUT_API_TOKEN";
/** Placeholder words the maskers write in place of a value (their characters do not count as drawn characters). */
const PLACEHOLDERS = "[redacted] [REDACTED]";

let home: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "ome50-confirm-cut-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("OMEGA_HOME", path.join(home, ".omega"));
  local.rollback.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

/** What `omega deploy rollback 2 --local-docker --yes` prints when Docker's stderr for the image inspection is `stderr`. */
async function printed(stderr: string, env: NodeJS.ProcessEnv): Promise<string> {
  local.rollback.mockRejectedValueOnce(new LocalDeployError(`Docker could not inspect revision 2's image omega-deploy-sample:r2: ${stderr}`));
  const out: string[] = [], err: string[] = [];
  const io = { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env };
  await deployCommand(["rollback", "2", "--local-docker", "--project", home, "--name", "sample", "--yes"], io);
  return [...out, ...err].join("\n");
}

describe("withConfirmCommand masks a failure message whole before it cuts the confirm sentence (re-cut, d)", () => {
  it("a registered value straddling the confirm sentence at offsets 1-19 leaves no start and no piece in the printed refusal", async () => {
    const leaks: string[] = [];
    for (let k = 1; k < VALUE_LENGTH; k += 1) {
      const statik = await printed(`Error response from daemon:${CONFIRM}`, {});
      // Neither the static output nor the sentence (printed uncut once the value is masked) nor the placeholders hold a drawn character.
      const alphabet = [...CANDIDATES].filter((character) => !`${statik}${CONFIRM}${PLACEHOLDERS}`.includes(character));
      expect(alphabet.length, `k=${k} alphabet`).toBeGreaterThan(1);
      const drawn = Array.from({ length: k }, (_, index) => alphabet[(index * 5 + k) % alphabet.length]).join("");
      const value = `${drawn}${CONFIRM.slice(0, VALUE_LENGTH - k)}`;
      expect(value.length).toBe(VALUE_LENGTH);
      vi.stubEnv(NAME, value);
      const shown = await printed(`Error response from daemon: ${drawn}${CONFIRM}`, { [NAME]: value });
      const starts = Array.from({ length: VALUE_LENGTH }, (_, n) => value.slice(0, n + 1)).filter((start) => shown.includes(start)).length;
      const pieces = Array.from({ length: Math.min(k, VALUE_LENGTH - 2) }, (_, at) => value.slice(at, at + 3)).filter((piece) => shown.includes(piece)).length;
      if (starts + pieces > 0) leaks.push(`k=${k} starts=${starts} pieces=${pieces}`);
    }
    expect(leaks).toEqual([]);
  });
});
