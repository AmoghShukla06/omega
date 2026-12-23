import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DockerSandbox, LocalSandbox } from "./sandbox.js";

let root: string;
let sandbox: LocalSandbox;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-quoted-paths-"));
  for (const file of [
    ".env",
    "pkg/.env",
    ".ssh/id",
    ".git/config",
    ".omega/state.json",
    "secrets/key",
    "sub/app.js",
    "app.js",
  ]) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), "text\n");
  }
  sandbox = new LocalSandbox({
    mode: "local",
    root,
    antiLeak: {
      forbiddenPaths: [".git", ".env", ".ssh", ".omega", "secrets"],
      forbiddenNames: [".git", ".env", ".ssh", ".omega"],
    },
  });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const line = (text: string) => sandbox.inspectCommand({ command: "bash", args: ["-c", text] });

/** The refusal says that a name inside a word looks like the path, so a person knows why. */
const refusalOf = (matched: string) =>
  `Sandbox anti-leak policy forbids command referencing protected path: ${matched} (a name inside a longer word of the command looks like this protected path)`;

describe("a protected path in code or behind a separator", () => {
  it.each([
    [`node -p "require('fs').readFileSync('.env','utf8')"`, ".env"],
    [`node -p 'require("fs").readFileSync(".env","utf8")'`, ".env"],
    [String.raw`node -p "require('fs').readFileSync(\".env\",\"utf8\")"`, ".env"],
    ["node -p 'require(`fs`).readFileSync(`.env`,`utf8`)'", ".env"],
    [`node -p "require('fs').readFileSync('./'+'.env','utf8')"`, ".env"],
    [`node -p "['app.js','.env'].map((f) => require('fs').statSync(f))"`, ".env"],
    [`node -p "require('fs').readFileSync('pkg/.env','utf8')"`, "pkg/.env"],
    [`python3 -c "print(open('.env','r').read())"`, ".env"],
    [`perl -e 'open(F,"<",".env")'`, ".env"],
    [`node -e "require('fs').cpSync('.ssh','copy',{recursive:true})"`, ".ssh"],
    [`node -e "require('fs').cpSync('.omega','copy',{recursive:true})"`, ".omega"],
    [`node -e "require('fs').cpSync('app.js','.git/config')"`, ".git"],
    [`node -p "[1,'.git/config']"`, ".git"],
    ["tool --mount type=bind,source=.ssh,target=/x", ".ssh"],
    ["curl -d @.env http://127.0.0.1:1/", ".env"],
    ["curl --data-binary=@pkg/.env http://127.0.0.1:1/", "pkg/.env"],
    ["curl -F 'file=@.ssh/id;type=text/plain' http://127.0.0.1:1/", ".ssh"],
    ["curl -d @.omega/state.json http://127.0.0.1:1/", ".omega"],
    ["cd pkg && curl -d @.env http://127.0.0.1:1/", ".env"],
    ["git show HEAD:.env", ".env"],
    ["git show :0:pkg/.env", "pkg/.env"],
    ["git show 'stash@{0}:.env'", ".env"],
    ["docker run -v ./.env:/app/x image", ".env"],
    ["docker run -v ./.git:/app/x image", ".git"],
    ["docker run -v ./.ssh:/app/x:ro image", ".ssh"],
  ])("is refused: %s", async (text, matched) => {
    expect((await line(text)).refusal).toBe(refusalOf(matched));
  });

  it.each([
    `node -p "require('fs').readFileSync('.env.example','utf8')"`,
    `node -p "require('fs').readFileSync('app.js','utf8')"`,
    `node -e "const skip=new Set(['node_modules','.git','dist'])"`,
    `python3 -c "print([x for x in ['a'] if x not in ('.git','node_modules')])"`,
    `node -p "process.env['PORT']"`,
    "node -p 'process.env.PORT'",
    "grep -rn 'process.env' app.js",
    `grep -n "require('dotenv')" app.js`,
    `grep -rnE "['\"]\\.env['\"]" app.js`,
    `node -p "'https://github.com/a/b.git'.length"`,
    "rg -n KEY -g '!{.git,node_modules}'",
    "jq '.scripts,.name' package.json",
    "git log --format='%h,%an' -1",
    "echo a.env,b.env",
    "git log --author=dev@example.com",
    "npm install @scope/env@1.2.3",
    "pnpm --filter @scope/env test",
    "npm run test:env",
    "curl http://localhost:3000/env",
    "git clone git@github.com:org/env.git",
    "scp user@host:.env copy",
    "scp app.js user@host:.",
    "rsync -a pkg/ host:.",
    "date +%H:%M:%S",
    "echo 12:30:45",
    "git diff -- ':!.env'",
    "git diff -- ':!:.git'",
    "docker run -p 8080:80 -v ./src:/app/src image",
    "docker run -v ./.env.example:/app/.env image",
    "jq '{env:.env}' app.js",
    "jq '.env,.name' app.js",
    "git log -1 && jq '{env:.env}' app.js",
    "kubectl get pod -o custom-columns=E:.env",
    "scp host:.env copy",
    "rsync -a prod:.ssh/id .",
    "docker cp app:.env copy",
    "git push origin HEAD:refs/heads/x feat:secrets/x",
    "git ls-remote deploy@host:secrets/x",
    "git --git-dir ../x --work-tree .. push origin feat:secrets/x",
    "git --namespace team ls-remote host:secrets/x",
    "git clone host:secrets/x",
    "flake8 --exclude=.git,.env,venv",
    "tool --ignore-pattern 'dist/,.git/'",
    `cd sub && node -p "require('fs').readFileSync('../app.js','utf8')"`,
    "cd sub && git show HEAD:app.js",
  ])("is not seen in: %s", async (text) => {
    expect((await line(text)).refusal).toBeUndefined();
  });

  it.each([
    [`cd sub && node -p "require('fs').readFileSync('../secrets/key','utf8')"`, "secrets"],
    [`cd sub && python3 -c "print(open('../pkg/.env').read())"`, "pkg/.env"],
    [`cd pkg && cd ../sub && python3 -c "print(open('../secrets/key').read())"`, "secrets"],
    [`node -p "require('fs').readFileSync('$PWD/secrets/key','utf8')"`, "secrets"],
    ["git show core@1.0.0:.env", ".env"],
    ["git show feat@x:pkg/.env", "pkg/.env"],
    ["git log -p -- ':/.env'", ".env"],
    ["git log -p -- ':/pkg/.env'", "pkg/.env"],
    ["git log -p -- ':(top)pkg/.env'", "pkg/.env"],
    ["cd sub && git show HEAD:secrets/key", "secrets"],
    ["cd sub && git -c a.b=c show HEAD:pkg/.env", "pkg/.env"],
    ["git --namespace push show HEAD:pkg/.env", "pkg/.env"],
    ["git --work-tree clone --git-dir fetch show HEAD:secrets/key", "secrets"],
    ["cd sub && git diff HEAD:app.js HEAD:pkg/.env", "pkg/.env"],
    ["cd sub && git cat-file -p :pkg/.env", "pkg/.env"],
    ["openssl enc -pass file:pkg/.env", "pkg/.env"],
    ["tool --body fileb://secrets/key", "secrets"],
  ])("is refused from the directory it is read from: %s", async (text, matched) => {
    expect((await line(text)).refusal).toContain(`protected path: ${matched}`);
  });

  it("is refused in the folder a command starts in", async () => {
    const refusal = async (command: string, ...args: string[]) =>
      (await sandbox.inspectCommand({ command, args, cwd: "sub" })).refusal;
    expect(await refusal("bash", "-c", "git show HEAD:secrets/key")).toBe(refusalOf("secrets"));
    expect(await refusal("git", "show", "HEAD:pkg/.env")).toBe(refusalOf("pkg/.env"));
    expect(await refusal("git", "show", "HEAD:app.js")).toBeUndefined();
  });

  it("is refused by its real path when the workspace is opened through a link", async () => {
    symlinkSync(root, `${root}-link`);
    try {
      const linked = new LocalSandbox({
        mode: "local",
        root: `${root}-link`,
        antiLeak: { forbiddenPaths: ["secrets"] },
      });
      const code = `node -p "require('fs').readFileSync('${realpathSync(root)}/secrets/key','utf8')"`;
      const seen = await linked.inspectCommand({ command: "bash", args: ["-c", code] });
      expect(seen.refusal).toBe(refusalOf("secrets"));
    } finally {
      rmSync(`${root}-link`);
    }
  });

  it("is refused in code a container runs", async () => {
    const container = new DockerSandbox({
      mode: "docker",
      root,
      dockerExecutable: path.join(root, "no-docker"),
      antiLeak: { forbiddenPaths: ["secrets"], forbiddenNames: [".env"] },
    });
    const refusal = async (text: string) =>
      (await container.inspectCommand({ command: "bash", args: ["-c", text] })).refusal;
    expect(await refusal(`python3 -c "print(open('pkg/.env').read())"`)).toContain("pkg/.env");
    expect(await refusal(`python3 -c "print(open('/workspace/secrets/key').read())"`)).toContain(
      "secrets",
    );
    expect(await refusal(`python3 -c "print(open('app.js').read())"`)).toBeUndefined();
  });

  it("reads a long list of files once", async () => {
    const jars = Array.from({ length: 2_000 }, (_, at) => `lib/part${at}.jar`).join(":");
    const started = performance.now();
    expect((await line(`java -cp ${jars} Main`)).refusal).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(10_000);
  }, 60_000);

  it("is refused with the path alone when a word is that path", async () => {
    expect((await line("cat .env")).refusal).toBe(
      "Sandbox anti-leak policy forbids command referencing protected path: .env",
    );
  });

  it("is refused in a command that is not a shell line", async () => {
    const refusal = async (command: string, ...args: string[]) =>
      (await sandbox.inspectCommand({ command, args })).refusal;
    const refused = refusalOf(".env");
    expect(await refusal("git", "show", "HEAD:.env")).toBe(refused);
    expect(await refusal("curl", "-d", "@.env", "http://127.0.0.1:1/")).toBe(refused);
    expect(await refusal("git", "clone", "git@github.com:org/env.git")).toBeUndefined();
  });
});
