/** A credential file that does not parse is reported by its path and a fixed text, never with any of what it holds. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authCommand } from "./auth-command.js";
import { chatCommand } from "./chat-command.js";
import { inspectSetupStoredCredentials } from "./chat/setup-credentials.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { OmegaConnectStore } from "./connect/store.js";
import { runDoctorCommand } from "./doctor/doctor-command.js";
import { runFastAuthStatus } from "./startup-fast-path.js";

const CONTENT = "Zq7Xw9Vk2Pm4Rt6Ys8";
let home: string;
let env: NodeJS.ProcessEnv;
let text: string;
const sink = {
  isTTY: false,
  write: (chunk: string) => {
    text += chunk;
    return true;
  },
};

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-credential-text-"));
  env = { PATH: process.env.PATH, HOME: home, OMEGA_HOME: home, OMEGA_TELEMETRY: "0" };
  text = "";
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 503 }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true });
});

const io = (): never =>
  ({
    stdout: sink,
    stderr: sink,
    env,
    workspaceRoot: home,
    stdin: (async function* () {})(),
  }) as never;
const COMMANDS: Readonly<Record<string, () => Promise<unknown>>> = {
  doctor: () => runDoctorCommand([], io()),
  "doctor --json": () => runDoctorCommand(["--json"], io()),
  "auth status": () => authCommand(["status"], io()),
  "auth status --json": () => authCommand(["status", "--json"], io()),
  "auth status before the command loads": async () => runFastAuthStatus(["auth", "status"], io()),
  "auth status --json before the command loads": async () =>
    runFastAuthStatus(["auth", "status", "--json"], io()),
};

/** No four characters of the file's content in a row: that is what the parser's own message would show. */
function expectNoContent(shown: string): void {
  for (let at = 0; at + 4 <= CONTENT.length; at += 1)
    expect(shown).not.toContain(CONTENT.slice(at, at + 4));
}

describe.each(["providers.json", "auth.json", "connect.json"])(
  "a %s that does not parse",
  (file) => {
    beforeEach(() => writeFileSync(path.join(home, file), CONTENT, { mode: 0o600 }));

    it.each(Object.keys(COMMANDS))("is reported without its content by %s", async (name) => {
      await COMMANDS[name]!();
      expect(text).toContain(file);
      expect(text).toMatch(/invalid JSON|not valid JSON/u);
      expectNoContent(text);
    });

    it("is reported without its content by a one-shot chat", async () => {
      await chatCommand(
        ["-p", "hi", "--backend", "openai", "--model", "gpt-4o", "--lean", "--no-learning"],
        io(),
      ).catch((error: unknown) => {
        text += String(error);
      });
      expect(text.length).toBeGreaterThan(0);
      expectNoContent(text);
    }, 30_000);
  },
);

describe("a connect.json or config.json that does not parse", () => {
  it("is named in the store's own errors without its content", async () => {
    writeFileSync(path.join(home, "connect.json"), CONTENT, { mode: 0o600 });
    const store = new OmegaConnectStore({ dir: home });
    const failures = await Promise.all([
      store.load().then(String, String),
      store.removeUnusedClaudeToken(new RedactedSecret("x", "test")).then(String, String),
      inspectSetupStoredCredentials(env).then((snapshot) => snapshot.detail ?? ""),
    ]);
    for (const failure of failures) {
      expect(failure).toMatch(/invalid JSON|not valid JSON/u);
      expectNoContent(failure);
    }
  });

  it("is reported without its content when it is the user settings file", async () => {
    writeFileSync(path.join(home, "config.json"), CONTENT, { mode: 0o600 });
    await runDoctorCommand([], io());
    expect(text).toContain("invalid JSON");
    expectNoContent(text);
  });
});
