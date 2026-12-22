import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { accountCommand } from "../account-command.js";
import { OmegaAccountStore } from "./session-store.js";
import { RedactedSecret } from "../connect/redacted-secret.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const attachment = {
  schemaVersion: "omega-cli-session/v1",
  account: { id: "b", email: "b@example.test" },
  billingAccountId: "b",
  memory: { id: "account:b", kind: "account", readable: true },
  rateCardVersion: "fixture",
  models: [],
  notices: [],
};
function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "ref2203-login-r2-"));
  roots.push(dir);
  const env = { OMEGA_ACCOUNT_TOKEN: randomUUID(), OMEGA_SERVER_URL: "https://account.example" };
  const store = new OmegaAccountStore({ dir, env });
  const disk = new OmegaAccountStore({ dir, env: {} });
  const lines: string[] = [];
  const stream = {
    write: (text: string) => {
      lines.push(text);
      return true;
    },
  } as unknown as NodeJS.WritableStream;
  return { env, store, disk, lines, stdout: stream, stderr: stream };
}

// RED-intent against r1: explicit credentials must reach auth, not the environment attach route.
// Runtime-generated needles stay inside boolean assertions; never snapshot requests, sessions or output.
describe("account login: explicit credentials while an environment session is set", () => {
  for (const [id, mode, differentServer] of [
    ["EA2-01", "code", false],
    ["EA2-02", "password", false],
    ["EA2-03", "code", true],
    ["EA2-04", "password", true],
    ["EA2-05", "prompt-password", false],
  ] as const) {
    it(id, async () => {
      const f = fixture();
      const issued = randomUUID();
      const credential = randomUUID();
      const server = differentServer ? "https://other.example" : f.env.OMEGA_SERVER_URL;
      await f.disk.save({
        version: 1,
        serverUrl: f.env.OMEGA_SERVER_URL,
        token: new RedactedSecret(randomUUID(), "fixture"),
        accountId: "previous",
        email: "previous@example.test",
        loggedInAt: "2026-01-01T00:00:00Z",
      });
      const inode = statSync(f.store.file).ino;
      let auth = false;
      let attached = false;
      let leaked = false;
      let requests = 0;
      const flags =
        mode === "code"
          ? ["--code", credential]
          : mode === "password"
            ? ["--password", "--password-value", credential]
            : ["--password"];
      const result = await accountCommand(
        ["login", "--server", server, "--email", attachment.account.email, ...flags],
        {
          ...f,
          prompt: async () => credential,
          fetch: async (url, init) => {
            requests++;
            const bearer = new Headers(init?.headers).get("authorization");
            leaked ||= bearer === `Bearer ${f.env.OMEGA_ACCOUNT_TOKEN}`;
            if (url === `${server}/auth/cli/session`) {
              attached = bearer === `Bearer ${issued}`;
              return new Response(JSON.stringify(attachment));
            }
            const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
            auth =
              url === `${server}${mode === "code" ? "/auth/email/verify" : "/auth/login"}` &&
              init?.method === "POST" &&
              bearer === null &&
              body.email === attachment.account.email &&
              body[mode === "code" ? "code" : "password"] === credential;
            return new Response(
              JSON.stringify({ account: attachment.account, session: { token: issued } }),
            );
          },
        },
      );
      const stored = await f.disk.load();
      expect(
        result === 0 && requests === 2 && auth && attached && !leaked,
        "EA2 explicit exchange uses requested credentials only",
      ).toBe(true);
      expect(
        stored?.token.reveal() === issued &&
          stored.accountId === "b" &&
          stored.serverUrl === server,
        "EA2 authorized replacement persists requested identity",
      ).toBe(true);
      expect(
        statSync(f.store.file).ino !== inode && (statSync(f.store.file).mode & 0o777) === 0o600,
        "EA2 replacement remains a private fresh inode",
      ).toBe(true);
      expect(
        (await f.store.load())?.token.reveal() === f.env.OMEGA_ACCOUNT_TOKEN,
        "EA2 environment still takes precedence",
      ).toBe(true);
      const output = f.lines.join("");
      expect(
        output.includes("environment session takes precedence") &&
          output.includes("unset OMEGA_ACCOUNT_TOKEN"),
        "EA2 continuing precedence is explicit",
      ).toBe(true);
      expect(
        ![issued, credential, f.env.OMEGA_ACCOUNT_TOKEN].some((needle) => output.includes(needle)),
        "EA2 output has no credential values",
      ).toBe(true);
    });
  }

  it("EA2-06", async () => {
    const f = fixture();
    let started = false;
    let attached = false;
    const result = await accountCommand(["login", "--email", attachment.account.email], {
      ...f,
      fetch: async (url, init) => {
        started =
          url === `${f.env.OMEGA_SERVER_URL}/auth/start` &&
          init?.method === "POST" &&
          new Headers(init?.headers).get("authorization") === null;
        attached ||= url.endsWith("/auth/cli/session");
        return new Response("{}");
      },
    });
    expect(
      result === 2 && started && !attached && !existsSync(f.store.file),
      "EA2-06 email-only requests code rather than attaching environment identity",
    ).toBe(true);
  });

  it("EA2-07", async () => {
    const f = fixture();
    const old = randomUUID();
    await f.disk.save({
      version: 1,
      serverUrl: f.env.OMEGA_SERVER_URL,
      token: new RedactedSecret(old, "fixture"),
      accountId: "previous",
      email: "previous@example.test",
      loggedInAt: "2026-01-01T00:00:00Z",
    });
    const before = readFileSync(f.store.file, "utf8");
    let requested = false;
    const result = await accountCommand(
      ["login", "--email", attachment.account.email, "--code", randomUUID()],
      {
        ...f,
        fetch: async (url) => {
          requested = url.endsWith("/auth/email/verify");
          return new Response("{}", { status: 401 });
        },
      },
    );
    expect(
      result !== 0 && requested && readFileSync(f.store.file, "utf8") === before,
      "EA2-07 failed explicit login does not replace stored identity",
    ).toBe(true);
    expect(
      !f.lines.join("").includes("Signed in as"),
      "EA2-07 failed explicit login never reports environment success",
    ).toBe(true);
  });

  it("EA2-08", async () => {
    const f = fixture();
    let authorized = false;
    let requests = 0;
    const result = await accountCommand(["login"], {
      ...f,
      fetch: async (url, init) => {
        requests++;
        authorized =
          url === `${f.env.OMEGA_SERVER_URL}/auth/cli/session` &&
          new Headers(init?.headers).get("authorization") === `Bearer ${f.env.OMEGA_ACCOUNT_TOKEN}`;
        return new Response(JSON.stringify(attachment));
      },
    });
    expect(
      result === 0 && authorized && requests === 1 && !existsSync(f.store.file),
      "EA2-08 bare environment login remains read-only",
    ).toBe(true);
  });

  it("EA2-09", async () => {
    const f = fixture();
    let requests = 0;
    const result = await accountCommand(["login", "--server", "https://other.example"], {
      ...f,
      fetch: async () => {
        requests++;
        return new Response(JSON.stringify(attachment));
      },
    });
    expect(
      result !== 0 && requests === 0 && !existsSync(f.store.file),
      "EA2-09 bare environment login cannot change bearer destination",
    ).toBe(true);
  });

  for (const [id, flags] of [
    ["EA2-10", ["--email"]],
    ["EA2-11", ["--code"]],
    ["EA2-12", ["--password-value"]],
  ] as const) {
    it(id, async () => {
      const f = fixture();
      let requests = 0;
      const result = await accountCommand(["login", ...flags], {
        ...f,
        fetch: async () => {
          requests++;
          return new Response(JSON.stringify(attachment));
        },
      });
      expect(
        result !== 0 && requests === 0 && !existsSync(f.store.file),
        "EA2 malformed explicit credential flags do not select environment login",
      ).toBe(true);
    });
  }
});
