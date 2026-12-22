import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OmegaAccountStore, type AccountSession } from "./session-store.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { accountCommand } from "../account-command.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function root() {
  const value = mkdtempSync(path.join(tmpdir(), "ref2203-ea-"));
  roots.push(value);
  return value;
}
function session(): AccountSession {
  return {
    version: 1,
    serverUrl: "https://account.example",
    token: new RedactedSecret(randomUUID(), "fixture"),
    accountId: "fixture",
    email: "fixture@example.test",
    loggedInAt: "2026-01-01T00:00:00Z",
  };
}
const attachment = {
  schemaVersion: "omega-cli-session/v1",
  account: { id: "fixture", email: "fixture@example.test" },
  billingAccountId: "fixture",
  memory: { id: "account:fixture", kind: "account", readable: true },
  rateCardVersion: "fixture",
  models: [],
  notices: [],
};

describe("account environment: explicit environment selection", () => {
  it("EA01", async () => {
    const dir = root();
    const token = randomUUID();
    const env = { OMEGA_ACCOUNT_TOKEN: token, OMEGA_SERVER_URL: "HTTPS://ACCOUNT.EXAMPLE:443" };
    const store = new OmegaAccountStore({ dir, env });
    const loaded = await store.load();
    expect(
      loaded?.token.reveal() === token && loaded.serverUrl === "https://account.example",
      "EA01 environment route selected",
    ).toBe(true);
    expect(!existsSync(store.file), "EA01 no session persisted").toBe(true);
  });
  it("EA02", async () => {
    const dir = root();
    const env: NodeJS.ProcessEnv = {};
    const store = new OmegaAccountStore({ dir, env });
    await store.save(session());
    const before = readFileSync(store.file, "utf8");
    const token = randomUUID();
    env.OMEGA_ACCOUNT_TOKEN = token;
    env.OMEGA_SERVER_URL = "https://account.example";
    expect((await store.load())?.token.reveal() === token, "EA02 env wins over disk").toBe(true);
    expect(readFileSync(store.file, "utf8") === before, "EA02 disk unchanged").toBe(true);
    delete env.OMEGA_ACCOUNT_TOKEN;
    const replacement = session();
    await store.save(replacement);
    expect(
      (await store.load())?.token.reveal() === replacement.token.reveal(),
      "EA02 explicit login replacement allowed",
    ).toBe(true);
    expect(
      (statSync(store.file).mode & 0o777) === 0o600,
      "EA02 private persistence preserved",
    ).toBe(true);
  });
  it("EA03", async () => {
    const store = new OmegaAccountStore({
      dir: root(),
      env: { OMEGA_ACCOUNT_TOKEN: randomUUID() },
    });
    let refused = false;
    try {
      await store.load();
    } catch {
      refused = true;
    }
    expect(refused && !existsSync(store.file), "EA03 unbound environment session refused").toBe(
      true,
    );
  });
  it("EA04", async () => {
    const token = randomUUID();
    const dir = root();
    const env = { OMEGA_ACCOUNT_TOKEN: token, OMEGA_SERVER_URL: "https://account.example" };
    const store = new OmegaAccountStore({ dir, env });
    const lines: string[] = [];
    const stream = {
      write: (text: string) => {
        lines.push(text);
        return true;
      },
    } as unknown as NodeJS.WritableStream;
    let authorized = false;
    const code = await accountCommand(["login"], {
      env,
      store,
      stdout: stream,
      stderr: stream,
      fetch: async (url, init) => {
        authorized =
          url === "https://account.example/auth/cli/session" &&
          new Headers(init?.headers).get("authorization") === `Bearer ${token}`;
        return new Response(JSON.stringify(attachment));
      },
    });
    expect(code === 0 && authorized, "EA04 environment login attaches").toBe(true);
    expect(!existsSync(store.file), "EA04 login does not persist env token").toBe(true);
    expect(!lines.join("").includes(token), "EA04 no token output").toBe(true);
  });
  it("EA05", async () => {
    const store = new OmegaAccountStore({ dir: root(), env: {} });
    const issued = randomUUID();
    const lines: string[] = [];
    const stream = {
      write: (text: string) => {
        lines.push(text);
        return true;
      },
    } as unknown as NodeJS.WritableStream;
    const code = await accountCommand(
      [
        "login",
        "--server",
        "https://account.example",
        "--email",
        "fixture@example.test",
        "--code",
        "1",
      ],
      {
        store,
        env: {},
        stdout: stream,
        stderr: stream,
        fetch: async (url) =>
          new Response(
            JSON.stringify(
              url.endsWith("/auth/cli/session")
                ? attachment
                : { account: attachment.account, session: { token: issued } },
            ),
          ),
      },
    );
    expect(
      code === 0 && (await store.load())?.token.reveal() === issued,
      "EA05 normal login persists",
    ).toBe(true);
    expect(!lines.join("").includes(issued), "EA05 no token output").toBe(true);
  });
  it("EA06", async () => {
    const env = { OMEGA_ACCOUNT_TOKEN: randomUUID(), OMEGA_SERVER_URL: "https://account.example" };
    const store = new OmegaAccountStore({ dir: root(), env });
    const lines: string[] = [];
    const stream = {
      write: (text: string) => {
        lines.push(text);
        return true;
      },
    } as unknown as NodeJS.WritableStream;
    let requests = 0;
    const code = await accountCommand(["login", "--server", "https://other.example"], {
      env,
      store,
      stdout: stream,
      stderr: stream,
      fetch: async () => {
        requests++;
        return new Response(JSON.stringify(attachment));
      },
    });
    expect(code !== 0 && requests === 0, "EA06 destination mismatch refuses before send").toBe(
      true,
    );
    expect(!lines.join("").includes(env.OMEGA_ACCOUNT_TOKEN), "EA06 no credential in refusal").toBe(
      true,
    );
  });
  it("EA07", async () => {
    const env = { OMEGA_ACCOUNT_TOKEN: randomUUID(), OMEGA_SERVER_URL: "https://account.example" };
    const store = new OmegaAccountStore({ dir: root(), env });
    const lines: string[] = [];
    const stream = {
      write: (text: string) => {
        lines.push(text);
        return true;
      },
    } as unknown as NodeJS.WritableStream;
    const code = await accountCommand(["logout"], { env, store, stdout: stream, stderr: stream });
    expect(
      code === 0 && lines.join("").includes("unset OMEGA_ACCOUNT_TOKEN"),
      "EA07 logout reports continuing environment session",
    ).toBe(true);
  });
});
