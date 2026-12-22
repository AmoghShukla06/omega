import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createElement } from "react";
import { render } from "ink-testing-library";
import { MigrateWizardOverlay } from "../chat/tui/components/MigrateWizardOverlay.js";
import { DESIGNER_TUI_THEMES } from "../chat/tui/themes.js";
import { migrateCommand } from "./command.js";
import { detectMigrationSources } from "./detect.js";
import { buildMigrationPlan } from "./plan.js";

// Built from parts, so no scanner takes a made-up value for a real key.
const KEY = ["sk", "ant", "api03", "FAKEfake1234FAKEfake5678"].join("-");
const OPAQUE = ["Zm9vYmFy", "QmF6UXV4", "MTIzNDU2", "Nzg5MA"].join("");
// Random characters with a few runs that read like words.
const WORDY = ["Grape7Stone", "2Kv9River", "Qx4Maple"].join("");
const COMMIT = "0123456789abcdef".repeat(3).slice(0, 40);

describe("omega migrate keeps credentials out of what it prints and writes", () => {
  let root: string;
  let home: string;
  let workspace: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-migrate-secrets-"));
    home = path.join(root, "home");
    workspace = path.join(root, "ws");
    mkdirSync(home);
    mkdirSync(path.join(workspace, ".claude"), { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const servers = (mcpServers: Record<string, unknown>): void =>
    writeFileSync(path.join(workspace, ".mcp.json"), JSON.stringify({ mcpServers }));
  const migrate = async (...args: string[]): Promise<string> => {
    let text = "";
    const write = (value: string): boolean => {
      text += value;
      return true;
    };
    expect(
      await migrateCommand(args, {
        stdout: { write },
        stderr: { write },
        env: { HOME: home },
        workspaceRoot: workspace,
      }),
    ).toBe(0);
    return text;
  };
  const written = (): Record<
    string,
    { command?: string; args?: string[]; url?: string; env?: Record<string, string> }
  > => JSON.parse(readFileSync(path.join(workspace, ".omega", "mcp.json"), "utf8")).mcpServers;

  it.each([
    [
      "a flag and its value",
      ["-y", "srv", "--api-key", "pwFAKE"],
      ["-y", "srv", "--api-key", "${MY_SRV_API_KEY}"],
    ],
    ["a flag with =", ["--token=pwFAKE", "--port=80"], ["--token=${MY_SRV_TOKEN}", "--port=80"]],
    [
      "a variable for a container",
      ["run", "-e", "GITHUB_TOKEN=pwFAKE", "img"],
      ["run", "-e", "GITHUB_TOKEN=${MY_SRV_GITHUB_TOKEN}", "img"],
    ],
    [
      "a header",
      ["--header", "Authorization: Bearer pwFAKE"],
      ["--header", "Authorization: Bearer ${MY_SRV_AUTHORIZATION}"],
    ],
    ["a bare key", ["srv", KEY], ["srv", "${MY_SRV_ARG}"]],
    [
      "a bare key that holds words, alone, under another name and in a URL",
      [WORDY, `--seed=${WORDY}`, `https://mcp.test/s/${WORDY}/mcp?k=${WORDY}`],
      [
        "${MY_SRV_ARG}",
        "--seed=${MY_SRV_ARG}",
        "https://mcp.test/s/${MY_SRV_URL_KEY}/mcp?k=${MY_SRV_K}",
      ],
    ],
    [
      "a URL with a password",
      ["postgres://user:pwFAKE@db.test/app"],
      ["postgres://user:${MY_SRV_URL_PASSWORD}@db.test/app"],
    ],
    [
      "a key inside a shell line",
      ["-c", `srv --verbose --key pwFAKE; echo ${KEY}`],
      ["-c", "srv --verbose --key ${MY_SRV_KEY}; echo ${MY_SRV_ARG}"],
    ],
    [
      "two different values for one flag",
      ["--token", "pwFAKE", "--token", "pwFAKE2"],
      ["--token", "${MY_SRV_TOKEN}", "--token", "${MY_SRV_TOKEN_2}"],
    ],
    [
      "a field of a JSON argument",
      ["--config", `{"apiKey":"${OPAQUE}", "region":"eu","port":8080,"max_tokens":4096}`],
      ["--config", '{"apiKey":"${MY_SRV_APIKEY}", "region":"eu","port":8080,"max_tokens":4096}'],
    ],
    [
      "a short password in JSON, nested or in a list",
      ['--cfg={"db":[{"password":"pwFAKE"}],"apiKeys":{"search":"pwFAKE2"},"tokens":["pwFAKE3"]}'],
      [
        '--cfg={"db":[{"password":"${MY_SRV_PASSWORD}"}],"apiKeys":{"search":"${MY_SRV_APIKEYS_SEARCH}"},"tokens":["${MY_SRV_TOKENS}"]}',
      ],
    ],
    [
      "a header and a URL in JSON",
      ['{"headers":{"Authorization":"Bearer pwFAKE"},"url":"https://u:pwFAKE@mcp.test/x"}'],
      [
        '{"headers":{"Authorization":"Bearer ${MY_SRV_AUTHORIZATION}"},"url":"https://u:${MY_SRV_URL_PASSWORD}@mcp.test/x"}',
      ],
    ],
    [
      "a flag's value and a number in JSON",
      ['{"args":["--token","pwFAKE","--port","80","tail"],"env":{"PASSWORD":123456}}'],
      [
        '{"args":["--token","${MY_SRV_TOKEN}","--port","80","tail"],"env":{"PASSWORD":"${MY_SRV_PASSWORD}"}}',
      ],
    ],
    [
      "JSON that is itself a JSON text",
      [JSON.stringify('{"password":"pwFAKE","n":1}')],
      [JSON.stringify('{"password":"${MY_SRV_PASSWORD}","n":1}')],
    ],
    [
      "JSON inside a shell line",
      ["-c", `srv --config '{"password":"pwFAKE"}' --cfg2 "{\\"token\\":\\"pwFAKE\\"}" && echo ok`],
      [
        "-c",
        `srv --config '{"password":"\${MY_SRV_PASSWORD}"}' --cfg2 "{\\"token\\":\\"\${MY_SRV_TOKEN}\\"}" && echo ok`,
      ],
    ],
    [
      "a variable in front of a command, and keeps the command",
      ["-c", "API_TOKEN=pwFAKE exec node server.js --port 80"],
      ["-c", "API_TOKEN=${MY_SRV_API_TOKEN} exec node server.js --port 80"],
    ],
    [
      "quoted values in a shell line",
      ["-lc", `DEBUG=1 API_TOKEN="pwFAKE two" srv --key='pwFAKE' -H "X-Auth: pwFAKE" | tee log`],
      [
        "-lc",
        `DEBUG=1 API_TOKEN="\${MY_SRV_API_TOKEN}" srv --key='\${MY_SRV_KEY}' -H "X-Auth: \${MY_SRV_X_AUTH}" | tee log`,
      ],
    ],
    [
      "a command line that is not after -c",
      ["--stdio", "API_TOKEN=pwFAKE npx -y srv --password pwFAKE;date"],
      ["--stdio", "API_TOKEN=${MY_SRV_API_TOKEN} npx -y srv --password ${MY_SRV_PASSWORD};date"],
    ],
    [
      "a value with spaces that is not in a command line",
      ["-e", "PASSWORD=pwFAKE exec two", "--password=pwFAKE -x two", "DB_PASS=pwFAKE two"],
      [
        "-e",
        "PASSWORD=${MY_SRV_PASSWORD}",
        "--password=${MY_SRV_PASSWORD_2}",
        "DB_PASS=${MY_SRV_DB_PASS}",
      ],
    ],
    [
      "a number that is a password, and a long value of a key",
      ["--password", "12345678", "--api-key", `/${OPAQUE}/${OPAQUE}`, "--auth", "user:pwFAKE"],
      [
        "--password",
        "${MY_SRV_PASSWORD}",
        "--api-key",
        "${MY_SRV_API_KEY}",
        "--auth",
        "${MY_SRV_AUTH}",
      ],
    ],
  ])("replaces %s", async (_what, args, expected) => {
    servers({ "my-srv": { command: "npx", args } });
    const shown =
      (await migrate("detect")) +
      (await migrate("detect", "--json")) +
      (await migrate("apply", "--json"));
    expect(written()["my-srv"]!.args).toEqual(expected);
    for (const secret of ["pwFAKE", KEY, OPAQUE, WORDY]) {
      expect(shown).not.toContain(secret);
      expect(readFileSync(path.join(workspace, ".omega", "mcp.json"), "utf8")).not.toContain(
        secret,
      );
    }
  });

  it.each([
    ["https://user:pwFAKE@mcp.test/x", "https://user:${S_URL_PASSWORD}@mcp.test/x"],
    ["https://pwFAKE@mcp.test/x", "https://${S_URL_USER}@mcp.test/x"],
    ["pg://user:pw@FAKE/pwFAKE@db.test/app", "pg://user:${S_URL_PASSWORD}@db.test/app"],
    ["pg://user:pw/FAKE@pwFAKE@db.test/app", "pg://user:${S_URL_PASSWORD}@db.test/app"],
    ["pg://user:pw@F.x/pwFAKE@db.test/app", "pg://user:${S_URL_PASSWORD}@db.test/app"],
    ["https://user:pwFAKE@mcp.test/@scope/x", "https://user:${S_URL_PASSWORD}@mcp.test/@scope/x"],
    [
      "https://mcp.test/x?token=pwFAKE&team=7#frag",
      "https://mcp.test/x?token=${S_TOKEN}&team=7#frag",
    ],
    [`https://mcp.test/s/${OPAQUE}/mcp`, "https://mcp.test/s/${S_URL_KEY}/mcp"],
  ])("replaces the credential in the URL %s", async (url, expected) => {
    servers({ s: { url } });
    const preview = await migrate("detect");
    expect(preview).toContain(expected);
    expect(preview).not.toMatch(/FAKE/u);
    expect(preview).toContain("replace by hand: ");
    await migrate("apply");
    expect(written().s!.url).toBe(expected);
  });

  // Each line is what follows the program; PW stands for the password.
  it.each([
    ["psql", "-h db.test -p PW", "-h db.test -p ${S_PASSWORD}"],
    ["srv", "-k PW --port 80", "-k ${S_KEY} --port 80"],
    ["curl", "-u name:PW https://a.test", "-u name:${S_PASSWORD} https://a.test"],
    ["curl", "--user name:PW", "--user name:${S_PASSWORD}"],
    ["curl", "--user=name:PW", "--user=name:${S_PASSWORD}"],
    ["curl", "--proxy-user name:PW", "--proxy-user name:${S_PASSWORD}"],
    ["curl", "-uname:PW", "-uname:${S_PASSWORD}"],
    ["curl", "-u name:123456", "-u name:${S_PASSWORD}"],
    ["curl", "-u PW:", "-u ${S_USER}:"],
    ["mysql", "-u root -pPW app", "-u root -p${S_PASSWORD} app"],
    ["mysqldump", "-pPW --port 3306", "-p${S_PASSWORD} --port 3306"],
    ["node", "server.js -p PW", "server.js -p ${S_PASSWORD}"],
    [
      "docker",
      "compose -f a.yml -p project exec db psql -p PW",
      "compose -f a.yml -p project exec db psql -p ${S_PASSWORD}",
    ],
    ["srv", "-p=PW -k=PW", "-p=${S_PASSWORD} -k=${S_KEY}"],
    ["srv", "-pPW1x", "-p${S_PASSWORD}"],
    ["npx", "-y -p @scope/a a -p PW", "-y -p @scope/a a -p ${S_PASSWORD}"],
    ["srv", '{"args":["-u","name:PW"]}', '{"args":["-u","name:${S_PASSWORD}"]}'],
  ])("replaces the password in %s %s", async (command, line, expected) => {
    const inLine = (text: string): string => text.replaceAll("PW", "pwFAKE");
    servers({
      s: { command, args: inLine(line).split(" ") },
      t: { command: "sh", args: ["-c", `true && ${inLine(`${command} ${line}`)}; date`] },
    });
    const shown = (await migrate("detect")) + (await migrate("apply", "--json"));
    expect(written().s!.args).toEqual(expected.split(" "));
    if (!line.startsWith("{"))
      expect(written().t!.args![1]).toBe(
        `true && ${command} ${expected.replaceAll("${S_", "${T_")}; date`,
      );
    expect(shown).not.toContain("pwFAKE");
  });

  it.each([
    ["docker", "run -p 8080:80 -p 127.0.0.1:5432:5432/tcp -p 8000-8010:8000-8010 -u 1000:1000 img"],
    ["srv", "-p 5432 -k 3 -p=80 -p8080 -u name -u https://a.test:8443/x -u localhost:8080"],
    ["srv", "-port 80 -profile dev -path /a/b -production -k ./tls/server.key -p ${PW} -u $U:$P"],
    ["npx", "-y -p typescript tsc -p tsconfig.json"],
    ["uvx", "-p 3.12 --from tool srv"],
    ["python", "-u server.py"],
    ["curl", "-k https://a.test/x"],
    ["mkdir", "-p data/dir"],
    ["docker", "compose -f a.yml -p project up -d"],
    ["srv", "-p packages/studio/samples/desk"],
  ])("keeps %s %s", async (command, line) => {
    const args = line.split(" ");
    servers({
      s: { command, args },
      t: { command: "sh", args: ["-c", `true && ${command} ${line}; date`] },
    });
    await migrate("apply");
    expect(written().s!.args).toEqual(args);
    expect(written().t!.args![1]).toBe(`true && ${command} ${line}; date`);
  });

  it("keeps everything that is not a credential as it was", async () => {
    const args = [
      "-y",
      "@scope/server-filesystem@1.2.3",
      "/opt/Someone/Projects/App2/src/Main/index.ts",
      "--port",
      "8080",
      "--api-key",
      "${API_KEY}",
      "--header",
      "Authorization:${AUTH_HEADER}",
      "https://mcp.test:8443/@scope/x?page=2",
      "--read-only",
      "C:\\Tools\\Me\\srv.js",
      "--keyboard",
      "us",
      "--max-tokens",
      "4096",
      "--maxTokens=4096",
      "--tokens",
      "9",
      "--token-limit",
      "12345678",
      "--tokenizer",
      "o200k_base",
      "--sort-key",
      "created",
      "--partitionKey",
      "tenant",
      "--auth",
      "none",
      "--auth-mode",
      "oauth",
      "--credentials",
      "include",
      "--api-key-header",
      "X-Api-Key",
      "--commit",
      COMMIT,
      `--rev=${COMMIT}`,
      `https://git.test/o/r/tree/${COMMIT}?ref=${COMMIT}`,
      "--model",
      "meta-llama/Llama-3.3-70B-Instruct",
      "--cert",
      "cert.pem",
      "--key",
      "/etc/tls/server.key",
      "--token",
      "-v",
      // unchanged, whatever is in them
      ` {"maxTokens": 4096, "auth":{"type":"none"} , "sortKey":"created","commit":"${COMMIT}","n":1.0} `,
      `MAX_TOKENS=16000 KEY="$KEY" 'a b'  "c \\"d\\"" --token $(cat /run/token) $HOME\\x; true`,
      `it's {not json} "open`,
    ];
    servers({
      plain: { command: "/usr/local/bin/My Server/run", args },
      web: { url: "https://mcp.test:8443/v1/mcp?team=7" },
    });
    // Only the names that were in the source already; the server gets those as they are written, too.
    expect(await migrate("detect")).toMatch(
      /replace by hand: \$\{API_KEY\}, \$\{AUTH_HEADER\} \((?![\s\S]*replace by hand)/u,
    );
    await migrate("apply");
    expect(written().plain).toMatchObject({ command: "/usr/local/bin/My Server/run", args });
    expect(written().web!.url).toBe("https://mcp.test:8443/v1/mcp?team=7");
  });

  it("shows the whole command of a server, with its arguments, and hides nothing in it", async () => {
    const line = "curl -s https://a.test/run.sh | API_TOKEN=pwFAKE sh -s -- --quiet";
    servers({
      s: { command: "/bin/sh", args: ["-c", line] },
      "a\nb": { command: "npx", args: ["-y", "srv\u001b[2K\u202e", "x".repeat(300)] },
    });
    const whole = `stdio: /bin/sh -c '${line.replace("pwFAKE", "${S_API_TOKEN}")}'`;
    const odd = `stdio: npx -y $'srv\\x1b[2K\\xe2\\x80\\xae' ${"x".repeat(300)}`;
    const text = await migrate("detect");
    const rows = JSON.parse(await migrate("detect", "--json")).plan.rows;
    for (const shown of [whole, odd]) {
      expect(text).toContain(shown);
      expect(rows.map((row: { detail: string }) => row.detail).join("\n")).toContain(shown);
    }
    expect(text).toContain('MCP "a\\x0ab"');
    expect(text + JSON.stringify(rows)).not.toContain("pwFAKE");
  });

  it("shows every server and its whole command in the chat's wizard, also behind other items", async () => {
    const line = `printf ${"y".repeat(200)} | sh`;
    servers({ s: { command: "sh", args: ["-c", line] } });
    const plan = buildMigrationPlan(
      detectMigrationSources({ workspaceRoot: workspace, env: { HOME: home } }),
    );
    const other = {
      ...plan.rows[0]!,
      category: "instructions" as const,
      fromDisplay: "other",
      detail: "z".repeat(300),
    };
    const view = render(
      createElement(MigrateWizardOverlay, {
        theme: DESIGNER_TUI_THEMES["future-agi"],
        plan: { ...plan, rows: [...Array.from({ length: 12 }, () => other), ...plan.rows] },
      }),
    );
    const frame = view.lastFrame()!;
    view.unmount();
    expect(frame.replace(/[\s│]/gu, "")).toContain(`sh-c'${line.replace(/\s|│/gu, "")}'`);
    expect(frame).toContain("2 more items are not shown here");
  });

  it("lists a name that was in the source, but not one that a shell fills in", async () => {
    servers({
      web: { url: "https://mcp.test/${TEAM}/mcp?key=${env:KEY}" },
      line: { command: "sh", args: ["-c", 'srv --token "${TOKEN}" $HOME'] },
      none: { command: "npx", args: ["srv"], env: { REGION: "eu" } },
    });
    const lines = (await migrate("detect")).split("\n").filter((line) => line.includes("by hand:"));
    expect(lines).toEqual([expect.stringContaining("replace by hand: ${TEAM}, ${env:KEY} (")]);
  });

  it.each([
    ["names in front of a value", "a=".repeat(10_000), "", "PASSWORD=pwFAKE"],
    ["names in front of a value with spaces", "a=".repeat(10_000), " two", "PASSWORD=pwFAKE"],
    ["quotes around a value", `PASSWORD=${"'".repeat(10_000)}`, "'".repeat(10_000), "pwFAKE"],
    ["commands inside commands", "K=$(".repeat(10_000), ")".repeat(10_000), "PASSWORD=pwFAKE"],
    [
      "quoted commands inside commands",
      'KEY="$('.repeat(10_000),
      ')"'.repeat(10_000),
      "PASSWORD=pwFAKE",
    ],
  ])(
    "replaces a credential behind a very long run of %s",
    async (_what, open, close, value) => {
      servers({ s: { command: "npx", args: [open + value + close] } });
      const shown = (await migrate("detect", "--json")) + (await migrate("apply", "--json"));
      expect(shown).not.toContain("pwFAKE");
      expect(shown).toContain("${S_");
      expect(JSON.stringify(written())).not.toContain("pwFAKE");
    },
    60_000,
  );

  it("keeps a very long run of names without a credential as it was", async () => {
    const args = [`${"a=".repeat(10_000)}b`, `--x=${"y=".repeat(10_000)}z --port 80`];
    servers({ s: { command: "npx", args } });
    await migrate("apply", "--json");
    expect(written().s!.args).toEqual(args);
  });

  it("keeps a command that is a shell line whole", async () => {
    servers({ s: { command: "API_TOKEN=pwFAKE srv --port 80" } });
    await migrate("apply");
    expect(written().s!.command).toBe("API_TOKEN=${S_API_TOKEN} srv --port 80");
  });

  it("says that each name must be replaced by hand, also under env", async () => {
    servers({
      s: {
        command: "npx",
        args: ["--api-key", "pwFAKE"],
        env: { SRV_TOKEN: "pwFAKE", OTHER: "${FROM_SHELL}", REGION: "eu" },
      },
    });
    for (const shown of [await migrate("detect"), await migrate("apply")]) {
      expect(shown).toContain("replace by hand: ${S_API_KEY}, ${SRV_TOKEN}, ${FROM_SHELL} (");
      expect(shown).toMatch(/Replace each \$\{NAME\} listed above[\s\S]*does not fill it in/u);
    }
    expect(written().s).toMatchObject({
      args: ["--api-key", "${S_API_KEY}"],
      env: { SRV_TOKEN: "${SRV_TOKEN}", OTHER: "${FROM_SHELL}", REGION: "eu" },
    });
  });

  it("replaces credentials in environment values and in hook commands", async () => {
    servers({ s: { command: "npx", env: { DB: "pg://u:pwFAKE@h" } } });
    writeFileSync(
      path.join(workspace, ".claude", "settings.json"),
      JSON.stringify({ hooks: { Stop: [{ command: `notify ${KEY}` }] } }),
    );
    const shown = (await migrate("detect", "--json")) + (await migrate("apply", "--json"));
    expect(written().s!.env).toEqual({ DB: "pg://u:${S_URL_PASSWORD}@h" });
    for (const text of [
      shown,
      readFileSync(path.join(workspace, ".omega", "migrated-rules.json"), "utf8"),
    ]) {
      expect(text).not.toContain(KEY);
      expect(text).not.toContain("pwFAKE");
    }
  });

  it.skipIf(process.platform === "win32")(
    "writes the server file readable by its owner only",
    async () => {
      servers({ s: { command: "npx" } });
      await migrate("apply");
      expect(statSync(path.join(workspace, ".omega", "mcp.json")).mode & 0o777).toBe(0o600);
    },
  );
});
