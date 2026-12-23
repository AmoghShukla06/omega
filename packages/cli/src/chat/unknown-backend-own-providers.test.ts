/** An unknown `--backend` in a one-shot chat: the card and its --json record know the providers the user added. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatOneShotStartupFailure,
  oneShotSetupRequiredRecord,
} from "../chat-command/startup.js";
import { chatUnknownBackendText } from "../chat-command/unknown-backend-refusal.js";
import {
  resetModelRegistryCache,
  setModelRegistryProjectRoot,
} from "../connect/model-registry-overlay.js";
import { resolveChatStartupRuntime } from "./startup-runtime.js";

let home: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-own-providers-"));
  mkdirSync(path.join(home, "project"), { recursive: true });
  env = { OMEGA_HOME: home, HOME: home };
  vi.stubEnv("OMEGA_HOME", home);
  setModelRegistryProjectRoot(path.join(home, "project"));
  writeFileSync(
    path.join(home, "models.json"),
    JSON.stringify({
      version: 1,
      providers: { myproxy: { baseUrl: "https://proxy.test/v1", auth: { none: true } } },
      models: [{ id: "small", provider: "myproxy" }],
    }),
  );
  resetModelRegistryCache();
});
afterEach(() => {
  vi.unstubAllEnvs();
  setModelRegistryProjectRoot(undefined);
  resetModelRegistryCache();
  rmSync(home, { recursive: true, force: true });
});

async function refused(args: readonly string[]) {
  const io = { env, workspace: path.join(home, "project"), isTty: false };
  const started = await resolveChatStartupRuntime(args, { ...io, oneShot: true });
  if (started.ok) throw new Error("expected a refusal");
  return {
    card: formatOneShotStartupFailure(started.context, started.actionable),
    record: oneShotSetupRequiredRecord(started.context, env).setupRequired,
    session: chatUnknownBackendText(args, io),
  };
}

describe("a one-shot with an unknown --backend, when a provider was added", () => {
  it("a typo of the added provider is named, and the provider is the closest match", async () => {
    const { card, record } = await refused(["--backend", "myprxy"]);
    expect(card).toContain('no backend named "myprxy"');
    expect(card).toContain("start again with --backend myproxy   (closest match)");
    expect(record).toMatchObject({
      backend: "myprxy",
      model: null,
      detail: "unknown custom provider: myprxy",
    });
  });

  it("a name that is far from every known one is not repeated, and the added provider leads the list", async () => {
    const { card, record, session } = await refused([
      "--backend",
      "somewhere-else",
      "--model",
      "m1",
    ]);
    expect(card).toMatch(/backends  myproxy, echo, /);
    expect(record).toMatchObject({ backend: "the backend name given (not shown)", model: "m1" });
    expect(`${card}${session}${JSON.stringify(record)}`).not.toContain("somewhere-else");
  });

  it("the way to add another is the command that was used, on the card and in the session's refusal", async () => {
    const { card, session } = await refused(["--backend", "somewhere-else"]);
    expect(card).toContain("omega providers add --openai-compatible <url> --id <name>");
    expect(session).toContain("`omega providers add --openai-compatible <url> --id <name>`");
    expect(`${card}${session}`).not.toContain("OMEGA_PROVIDERS_FILE");
  });
});
