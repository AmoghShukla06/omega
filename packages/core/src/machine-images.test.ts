import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const sandbox = readFileSync(new URL("../../../docker/sandbox.Dockerfile", import.meta.url), "utf8");
const machine = readFileSync(new URL("../provisioners/machine-images/omega-agent.Dockerfile", import.meta.url), "utf8");
function instructions(text: string) {
  return text.replace(/\\\r?\n\s*/gu, " ").split(/\r?\n/u)
    .map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
}

function nonRootAfterInstall(lines: string[]) {
  expect(lines.filter((line) => line.startsWith("USER "))).toEqual(["USER node"]);
  const user = lines.indexOf("USER node");
  expect(lines.slice(user + 1).some((line) => /^(RUN|COPY|ADD) /u.test(line))).toBe(false);
  expect(lines.findIndex((line) => line.includes("apt-get install"))).toBeLessThan(user);
}

describe("repository sandbox and machine image users", () => {
  it("runs the sandbox as node only after package installation and workspace ownership", () => {
    const lines = instructions(sandbox);
    nonRootAfterInstall(lines);
    expect(lines.some((line) => line.includes("chown node:node /workspace"))).toBe(true);
    expect(lines.at(-1)).toBe('CMD ["node", "--version"]');
  });

  it("keeps agent package installation in root build steps and selects node for runtime", () => {
    const all = instructions(machine);
    const runtime = all.slice(all.findIndex((line) => /^FROM .* AS runtime$/u.test(line)));
    nonRootAfterInstall(runtime);
    expect(runtime.some((line) => line.includes("git python3 python3-venv curl ca-certificates build-essential procps chromium"))).toBe(true);
    expect(runtime.findIndex((line) => line.includes("npm install --global"))).toBeLessThan(runtime.indexOf("USER node"));
    expect(all.some((line) => line.includes("pnpm install --frozen-lockfile"))).toBe(true);
    expect(runtime).toContain('CMD ["sleep", "infinity"]');
  });

  it("allows host-matching UIDs to create workspaces and install project-local packages with a writable home", () => {
    const runtime = instructions(machine).slice(instructions(machine).findIndex((line) => /^FROM .* AS runtime$/u.test(line)));
    expect(runtime.some((line) => line.startsWith("ENV HOME=/home/omega "))).toBe(true);
    expect(runtime.some((line) => line.includes("mkdir -p /workspaces /home/omega") &&
      line.includes("chmod 1777 /workspaces /home/omega"))).toBe(true);
    expect(runtime.some((line) => line.startsWith("COPY --from=build /runtime"))).toBe(true);
    expect(runtime.some((line) => /chown.*\/app/u.test(line))).toBe(false);
  });
});

// Opt-in real image qualification, never a silent claim that static Dockerfile checks built an
// image. The orchestrator builds the candidate and sets this tag; tests do not build or pull it.
const image = process.env["OMEGA_MACHINE_HARDENING_IMAGE"];
describe.skipIf(!image)("agent image offline package-install smoke", () => {
  it.each([undefined, "1000:1000", "12345:23456"])("supports the image default and a numeric override (%s)", (user) => {
    const output = execFileSync("docker", [
      "run", "--rm", "--pull", "never", "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      ...(user ? ["--user", user] : []), image!, "sh", "-eu", "-c", `
        test "$(id -u)" -ne 0
        test -w "$HOME"
        workspace=$(mktemp -d /workspaces/package-smoke-XXXXXX)
        cd "$workspace"
        mkdir fixture
        printf '{"name":"offline-fixture","version":"1.0.0","main":"index.js"}' > fixture/package.json
        printf 'module.exports = 42;' > fixture/index.js
        printf '{"name":"workspace-smoke","version":"1.0.0","private":true}' > package.json
        npm install --offline --ignore-scripts --no-audit --no-fund ./fixture
        node -e 'if(require("offline-fixture") !== 42) process.exit(1)'
        printf 'int main(void) { return 0; }' > main.c
        cc main.c -o native-smoke
        ./native-smoke
        git init -q
        git -c user.name=smoke -c user.email=smoke@example.invalid commit --allow-empty -qm smoke
        python3 --version
        omega --version
        printf 'package-smoke-ok\\n'
      `
    ], { encoding: "utf8", timeout: 120_000 });
    expect(output).toContain("package-smoke-ok");
  }, 130_000);
});
