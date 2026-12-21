// The Docker page's claims about the repository's container files, checked against the files, and
// the command the CLI image runs, run from the checkout. CI starts no container: building and
// running the images is shown on the page as "Not run by CI".
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { REPO, containerCommand, execForm, inCheckout, lastValue, main, readStages } from "./container-command.ts";

const read = (path: string) => readFileSync(join(REPO, path), "utf8");

test("the CLI image runs `node -- /app/packages/cli/dist/index.js help` from /app, in exec form", () => {
  const { workdir, argv } = containerCommand();
  assert.equal(workdir, "/app");
  assert.deepEqual(argv, ["node", "--", "/app/packages/cli/dist/index.js", "help"]);
});

test("the entrypoint names its script by absolute path, so `-w` can pick another working directory", () => {
  const runtime = readStages(read("Dockerfile")).at(-1)!;
  const entrypoint = execForm(lastValue(runtime, "ENTRYPOINT"))!;
  const script = entrypoint.at(-1)!;
  assert.ok(script.startsWith("/app/"), script);
  assert.deepEqual(inCheckout(["node", "--", "/app/packages/cli/dist/index.js", "/apps/x"], "/app", "/checkout"), [
    "node",
    "--",
    join("/checkout", "packages/cli/dist/index.js"),
    "/apps/x"
  ]);
});

test("/app itself belongs to the node user, created before WORKDIR, so state can be written under it", () => {
  const runtime = readStages(read("Dockerfile")).at(-1)!;
  const keywords = runtime.instructions.map((i) => i.keyword);
  const chown = runtime.instructions.findIndex((i) => i.keyword === "RUN" && /mkdir -p \/app && chown node:node \/app$/.test(i.value));
  assert.ok(chown >= 0, "a RUN creates /app and gives it to node");
  assert.ok(chown < keywords.indexOf("WORKDIR"), "before WORKDIR, which would otherwise create it as root");
});

test("the build stage installs the locked dependencies and builds the CLI and what it depends on", () => {
  const [build, runtime] = readStages(read("Dockerfile"));
  assert.equal(build!.name, "build");
  assert.equal(build!.from, "node:22-bookworm-slim");
  const runs = build!.instructions.filter((i) => i.keyword === "RUN").map((i) => i.value);
  assert.ok(runs.some((value) => value.includes("pnpm install --frozen-lockfile")));
  assert.ok(runs.some((value) => value.includes('pnpm --filter "@omega/cli..." build')));
  assert.equal(lastValue(build!, "COPY"), ". .");
  assert.equal(runtime!.name, "runtime");
});

test("the build stage gathers a production-only runtime tree: manifests, dist and links, no source", () => {
  const [build] = readStages(read("Dockerfile"));
  const runs = build!.instructions.filter((i) => i.keyword === "RUN").map((i) => i.value);
  const tree = runs.at(-1)!;
  // Dev dependencies are dropped before anything is gathered: the node_modules links are removed and re-linked
  // from the store with production dependencies only.
  assert.ok(tree.startsWith("rm -rf node_modules packages/*/node_modules && pnpm install --frozen-lockfile --offline --prod"), tree);
  assert.match(tree, /cp -a package\.json pnpm-workspace\.yaml node_modules \/runtime\//);
  // Of each built package: its manifest, dist/, links and shipped files, nothing else.
  const [built, plain] = tree.split(/\belif\b/);
  assert.match(built!, /if \[ -d "\$dir\/dist" \]/);
  assert.match(built!, /for part in package\.json dist node_modules provisioners README\.md LICENSE; do/);
  // Only a package with no dist/ and a plain-ESM entry (@omega/hub) ships its JavaScript, schema and templates.
  assert.match(plain!, /^ \[ -f "\$dir\/src\/index\.mjs" \]/);
  assert.match(plain!, /for part in package\.json src schema template index\.d\.ts README\.md LICENSE; do/);
  assert.doesNotMatch(built!, /\bsrc\b/, "a built package's src is not gathered");
  for (const left of ["docs", "examples", "scripts", "test"]) {
    assert.doesNotMatch(tree, new RegExp(`\\b${left}\\b`), `${left} is not gathered`);
  }
});

test("the runtime image is only that tree, owned by and run as the node user", () => {
  const stages = readStages(read("Dockerfile"));
  const runtime = stages.at(-1)!;
  assert.equal(runtime.from, "node:22-bookworm-slim");
  assert.equal(lastValue(runtime, "COPY"), "--from=build --chown=node:node /runtime ./");
  assert.equal(lastValue(runtime, "ENV"), "NODE_ENV=production");
  assert.equal(lastValue(runtime, "USER"), "node");
  const keywords = runtime.instructions.map((i) => i.keyword);
  assert.ok(keywords.lastIndexOf("USER") > keywords.lastIndexOf("RUN"), "USER comes after every RUN, so nothing after it needs root");
  assert.equal(stages[0]!.instructions.filter((i) => i.keyword === "USER").length, 0);
  assert.equal(stages.flatMap((stage) => stage.instructions).filter((i) => i.keyword === "EXPOSE").length, 0);
});

test("compose runs the server and Studio by default, puts the CLI, sandbox and computer-use images behind profiles, and tags the sandbox", () => {
  const compose = read("docker-compose.yml");
  // Every provider and Future AGI Gateway credential reaches the containers through one shared block.
  for (const name of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY", "OMEGA_API_KEY", "OMEGA_GATEWAY_URL"]) {
    assert.match(compose, new RegExp(`\\n  ${name}: \\$\\{${name}:-\\}\\n`), name);
  }
  assert.match(compose, /omega-server:\n\s+image: ghcr\.io\/future-agi\/omega-server:\$\{OMEGA_VERSION:-1\.8\.2\}/);
  assert.match(compose, /- "127\.0\.0\.1:\$\{OMEGA_PORT:-4100\}:4100"/);
  assert.match(compose, /omega-studio:\n\s+image: ghcr\.io\/future-agi\/omega-studio:\$\{OMEGA_VERSION:-1\.8\.2\}/);
  assert.match(compose, /- "127\.0\.0\.1:\$\{OMEGA_STUDIO_PORT:-4110\}:4110"/);
  assert.match(compose, /omega-cli:\n\s+profiles: \[cli\]\n\s+image: ghcr\.io\/future-agi\/omega-cli:\$\{OMEGA_VERSION:-1\.8\.2\}\n\s+command: \["help"\]/);
  assert.match(compose, /omega-sandbox:\n\s+profiles: \[sandbox\]/);
  assert.match(compose, /image: \$\{OMEGA_SANDBOX_IMAGE:-ghcr\.io\/future-agi\/omega-sandbox:\$\{OMEGA_VERSION:-1\.8\.2\}\}/);
  assert.match(compose, /network_mode: none\n\s+read_only: true/);
  assert.match(compose, /omega-computer-use:\n\s+profiles: \[computer-use\]/);
  // docker-compose.build.yml builds the same services from source and tags them :dev, never a release tag.
  const build = read("docker-compose.build.yml");
  assert.match(build, /omega-server:\n\s+build:\n\s+context: \.\n\s+dockerfile: docker\/agent-server\.Dockerfile\n\s+image: omega-server:dev/);
  assert.match(build, /omega-studio:\n\s+build:\n\s+context: \.\n\s+dockerfile: docker\/studio\.Dockerfile\n\s+image: omega-studio:dev/);
  assert.match(build, /omega-cli:\n\s+build: \.\n\s+image: omega-cli:dev/);
  assert.match(build, /dockerfile: docker\/sandbox\.Dockerfile/);
  assert.match(compose, /omega-browser-takeover:\n\s+profiles: \[computer-use\]/);
  // Nothing from the host is mounted: the server and Studio keep their state in named volumes.
  assert.doesNotMatch(compose, /^\s+- \.\.?\//m, "no relative bind mount");
  assert.doesNotMatch(compose, /^\s+- \/[^:\n]+:\//m, "no absolute bind mount");
  assert.match(compose, /- omega-server-data:\/data/);
  assert.match(compose, /- omega-studio-data:\/data/);
  const env = read(".env.example").split("\n").filter((line) => /^[A-Z_]+=/.test(line));
  assert.deepEqual(env, [
    "OPENAI_API_KEY=",
    "ANTHROPIC_API_KEY=",
    "GEMINI_API_KEY=",
    "GOOGLE_API_KEY=",
    "OPENROUTER_API_KEY=",
    "FUTUREAGI_API_KEY=",
    "AGENTCC_API_KEY=",
    "OMEGA_GATEWAY_URL=",
    "OMEGA_API_KEY=",
    "OMEGA_PORT=4100",
    "OMEGA_STUDIO_PORT=4110",
    "OMEGA_SANDBOX_IMAGE="
  ]);
});

test("the sandbox image is Node 22 with git, Python 3, CA certificates, ripgrep, curl and jq, and prints node --version", () => {
  const [stage] = readStages(read("docker/sandbox.Dockerfile"));
  assert.equal(stage!.from, "node:22-bookworm-slim");
  assert.equal(lastValue(stage!, "WORKDIR"), "/workspace");
  assert.match(lastValue(stage!, "RUN")!, /apt-get install -y --no-install-recommends git python3 python3-pip python3-venv ca-certificates ripgrep curl jq/);
  assert.equal(lastValue(stage!, "USER"), "node");
  const keywords = stage!.instructions.map((i) => i.keyword);
  assert.ok(keywords.lastIndexOf("USER") > keywords.lastIndexOf("RUN"), "packages and workspace ownership are set before dropping root");
  assert.match(lastValue(stage!, "RUN")!, /chown node:node \/workspace/);
  assert.deepEqual(execForm(lastValue(stage!, "CMD")), ["node", "--version"]);
});

test("the multinode image runs the reference node as the node user, bound for a container", () => {
  const runtime = readStages(read("examples/multinode/deploy/Dockerfile")).at(-1)!;
  assert.equal(lastValue(runtime, "USER"), "node");
  assert.deepEqual(execForm(lastValue(runtime, "ENTRYPOINT")), ["node", "/app/examples/multinode/node.mjs"]);
  const env = runtime.instructions.filter((i) => i.keyword === "ENV").map((i) => i.value);
  for (const setting of ["OMEGA_STATE_DIR=/var/lib/omega-node", "OMEGA_BIND_HOST=0.0.0.0", "OMEGA_PORT=8080"]) {
    assert.ok(env.includes(setting), setting);
  }
  assert.ok(runtime.instructions.some((i) => i.keyword === "RUN" && /chown -R node:node \/var\/lib\/omega-node/.test(i.value)));
  assert.ok(runtime.instructions.some((i) => i.keyword === "RUN" && i.value.includes("postgresql-client")));
  assert.match(lastValue(runtime, "HEALTHCHECK")!, /\/healthz/);
  assert.equal(lastValue(runtime, "EXPOSE"), "8080");
});

for (const dockerfile of [
  "examples/docs/tutorials/ship-to-production/Dockerfile",
  "examples/multinode/deploy/Dockerfile"
]) {
  test(`${dockerfile}: normalize the root-owned final checkout before running as node`, () => {
    const runtime = readStages(read(dockerfile)).at(-1)!;
    const instructions = runtime.instructions;
    const copy = instructions.findIndex((i) => i.keyword === "COPY" && i.value === "--from=build /app ./");
    const normalize = instructions.findIndex((i) => i.keyword === "RUN" && i.value === "chmod -R a+rX,go-w /app");
    const user = instructions.findIndex((i) => i.keyword === "USER");
    assert.ok(copy >= 0 && copy < normalize && normalize < user, "COPY, root chmod, then USER");
    assert.equal(instructions[user]!.value, "node");
    assert.equal(lastValue(runtime, "USER"), "node");
    assert.ok(instructions.filter((i) => i.keyword === "COPY").every((i) => !i.value.includes("--chown")));
    assert.ok(instructions.every((i) => !/chown[^;&]*\/app/.test(i.value)), "node must not own the code");
    assert.ok(instructions.slice(normalize + 1).every((i) => i.keyword !== "COPY"), "no unnormalized later COPY");
  });

  test(`${dockerfile}: the chmod repairs restrictive modes without making code writable`, (t) => {
    const runtime = readStages(read(dockerfile)).at(-1)!;
    const normalize = runtime.instructions.find((i) => i.keyword === "RUN" && i.value.startsWith("chmod -R "));
    assert.ok(normalize, "the runtime normalizes its copied checkout");
    const root = mkdtempSync(join(tmpdir(), "omega-example-modes-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const dir = join(root, "nested");
    const source = join(dir, "server.ts");
    const executable = join(dir, "bin");
    mkdirSync(dir);
    writeFileSync(source, "// checkout source\n");
    writeFileSync(executable, "#!/bin/sh\n");
    const owner = statSync(source).uid;
    for (const [directoryMode, fileMode, executableMode] of [[0o700, 0o600, 0o700], [0o777, 0o666, 0o777]]) {
      chmodSync(root, directoryMode!);
      chmodSync(dir, directoryMode!);
      chmodSync(source, fileMode!);
      chmodSync(executable, executableMode!);
      const parts: string[] = normalize.value.split(" "); const [command, recursive, mode, target] = parts;
      assert.equal(target, "/app");
      const run = spawnSync(command!, [recursive!, mode!, root], { encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual([root, dir, source, executable].map((file) => statSync(file).mode & 0o777),
        [0o755, 0o755, 0o644, 0o755]);
      assert.equal(statSync(source).uid, owner, "normalization preserves ownership");
    }
  });
}

test("the multinode barrel smoke runs in the final image as node, not as root in the build stage", () => {
  const stages = readStages(read("examples/multinode/deploy/Dockerfile"));
  const smokes = stages.flatMap((stage) => stage.instructions.flatMap((instruction, index) =>
    instruction.keyword === "RUN" && instruction.value.includes("missing export:")
      ? [{ stage, index }] : []));
  assert.equal(smokes.length, 1);
  const { stage, index } = smokes[0]!;
  assert.equal(stage, stages.at(-1), "check the runtime's copied files");
  assert.equal(stage.instructions.slice(0, index).filter((i) => i.keyword === "USER").at(-1)?.value, "node");
});

test("check that it works: the command the image runs prints the CLI's help", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const run = await main();
  assert.equal(run.status, 0);
  const printed = log.mock.calls.map((call) => String(call.arguments[0])).join("\n").split("\n");
  assert.equal(printed[0], "$ node -- /app/packages/cli/dist/index.js help");
  assert.equal(printed[1], "omega — terminal-first agent framework");
  assert.ok(printed.includes("  omega run --spec <file> --input \"...\"  run an agent spec"));
});

test("the root-mapped harness fragment includes its unchanged explicit opt-in config", () => {
  const source = read("examples/docs/deploy/docker/harness-root-workspace.json");
  const page = read("docs/public-docs/deploy/docker.md");
  const marker = "<!-- sandbox-root-mapped-workspace -->\n<!-- include: examples/docs/deploy/docker/harness-root-workspace.json -->";
  const at = page.indexOf(marker);
  assert.ok(at >= 0, "the JSON fence must name its source immediately after its stable marker");
  const block = page.slice(at + marker.length).match(/^\s*```json\n([\s\S]*?)\n```/u);
  assert.ok(block, "the include marker must be followed by the JSON fence");
  assert.equal(`${block[1]}\n`, source, "the fence must equal the included file byte for byte");
  assert.deepEqual(JSON.parse(source), {
    sandbox: "container",
    container: { image: "omega-agent-sandbox:latest", user: "0:0" }
  });
});

test("the durable-run command passes OMEGA_STORE_KEY, and the page has the reader make and save that key first", () => {
  const page = read("docs/public-docs/deploy/docker.md");
  const setup = "`export OMEGA_STORE_KEY=$(openssl rand -base64 32)`";
  const command = page.indexOf("omega-cli run --spec omega.agent.json");
  assert.ok(command >= 0, "the page has the durable-run command");
  const fence = page.lastIndexOf("```text", command);
  assert.match(page.slice(fence, command), /docker run --rm [^\n]*-e OMEGA_STORE_KEY /, "the container gets the key by name");
  // Without the export, `-e OMEGA_STORE_KEY` passes nothing: the container makes its own key, `--rm` deletes it,
  // and the store left on the host can never be read again.
  const at = page.indexOf(setup);
  assert.ok(at >= 0 && at < fence, "the setup line comes before the command");
  assert.match(page.slice(at, fence), /save/i, "the page says to save the key");
});
