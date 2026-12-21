#!/usr/bin/env node
/**
 * Build a portable Homebrew `:all` bottle tarball and render bottle-enabled formula
 * metadata for `@future-agi/omega`.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createGzip } from "node:zlib";

const LAUNCHER_CANDIDATES = [
  "package/omega-launch.cjs",
  "omega-launch.cjs",
  "package/omega.mjs",
  "omega.mjs",
];

function validateVersion(version) {
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Invalid release version for Homebrew bottle: ${JSON.stringify(version)}`);
  }
}

function validateSha256(digest, label) {
  if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) {
    throw new Error(`Invalid SHA-256 hex digest for ${label}: ${JSON.stringify(digest)}`);
  }
}

async function sha256File(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

/** Portable POSIX wrapper inside `:any_skip_relocation` bottles; resolves Cellar/prefix symlinks dynamically. */
export function renderBottleLauncherScript() {
  return [
    "#!/bin/sh",
    "set -eu",
    'SELF="$0"',
    'while [ -L "$SELF" ]; do',
    '  LINK="$(readlink "$SELF")"',
    '  case "$LINK" in',
    '    /*) SELF="$LINK" ;;',
    '    *) SELF="$(dirname "$SELF")/$LINK" ;;',
    "  esac",
    "done",
    'KEG_DIR="$(CDPATH= cd -- "$(dirname "$SELF")/.." && pwd -P)"',
    // KEG_DIR is <prefix>/Cellar/omega/<version>; three levels up is the Homebrew prefix that holds opt/node.
    'PREFIX_DIR="$(CDPATH= cd -- "$KEG_DIR/../../.." && pwd -P)"',
    'NODE_BIN="${PREFIX_DIR}/opt/node/bin/node"',
    'if [ ! -x "$NODE_BIN" ]; then',
    '  NODE_BIN="$(command -v node || true)"',
    "fi",
    'if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then',
    "  echo \"omega: Node.js runtime not found; run 'brew install node'.\" >&2",
    "  exit 1",
    "fi",
    "for CANDIDATE in \\",
    '  "$KEG_DIR/libexec/package/omega-launch.cjs" \\',
    '  "$KEG_DIR/libexec/omega-launch.cjs" \\',
    '  "$KEG_DIR/libexec/package/omega.mjs" \\',
    '  "$KEG_DIR/libexec/omega.mjs"',
    "do",
    '  if [ -f "$CANDIDATE" ]; then',
    '    exec "$NODE_BIN" -- "$CANDIDATE" "$@"',
    "  fi",
    "done",
    'echo "omega: CLI launcher not found in $KEG_DIR/libexec" >&2',
    "exit 1",
    "",
  ].join("\n");
}

/** Render `Formula/omega.rb` for a release version, source tarball SHA, and optional `:all` bottle SHA. */
export function renderOmegaFormula({ version, cliSha256, bottleSha256 }) {
  validateVersion(version);
  if (cliSha256 !== "REPLACE_WITH_RELEASE_TARBALL_SHA256") validateSha256(cliSha256, "cliSha256");
  if (bottleSha256 !== undefined && bottleSha256 !== "REPLACE_WITH_BOTTLE_SHA256") {
    validateSha256(bottleSha256, "bottleSha256");
  }
  const bottleBlock =
    bottleSha256 === undefined
      ? []
      : [
          "",
          "  bottle do",
          `    root_url "https://github.com/future-agi/omega/releases/download/v${version}"`,
          `    sha256 cellar: :any_skip_relocation, all: "${bottleSha256}"`,
          "  end",
        ];
  return [
    "# Template formula; publish.yml stamps the release tarball and bottle SHA256 into the GitHub Release asset and Homebrew tap.",
    "class Omega < Formula",
    '  desc "Terminal-first agent framework, Society runtime, and local Studio by Future AGI"',
    '  homepage "https://docs.futureagi.com/docs/omega/"',
    `  url "https://github.com/future-agi/omega/releases/download/v${version}/omega-cli-${version}.tar.gz"`,
    `  sha256 "${cliSha256}"`,
    '  license "Apache-2.0"',
    ...bottleBlock,
    "",
    '  depends_on "node"',
    "",
    "  def install",
    '    libexec.install Dir["*"]',
    '    node_bin = Formula["node"].opt_bin/"node"',
    "    entry = [",
    '      libexec/"package/omega-launch.cjs",',
    '      libexec/"omega-launch.cjs",',
    '      libexec/"package/omega.mjs",',
    '      libexec/"omega.mjs",',
    "    ].find(&:exist?)",
    '    odie "Omega CLI launcher not found in #{libexec}" unless entry',
    "",
    '    (bin/"omega").write <<~SH',
    "      #!/bin/bash",
    '      exec "#{node_bin}" -- "#{entry}" "$@"',
    "    SH",
    '    chmod 0755, bin/"omega"',
    "  end",
    "",
    "  def caveats",
    "    <<~EOS",
    "      Get started with Omega:",
    "        omega setup      # connect a model provider (OpenAI, Anthropic, Gemini, or Gateway)",
    "        omega chat       # launch the interactive terminal chat experience",
    "        omega dev        # open local Omega Studio",
    "    EOS",
    "  end",
    "",
    "  test do",
    `    assert_match "${version}", shell_output("#{bin}/omega --version")`,
    "  end",
    "end",
    "",
  ].join("\n");
}

function createTarArchive(stagingRoot, rawTarPath) {
  try {
    execFileSync(
      "tar",
      [
        "--sort=name",
        "--mtime=@0",
        "--owner=0",
        "--group=0",
        "--numeric-owner",
        "-cf",
        rawTarPath,
        "-C",
        stagingRoot,
        "omega",
      ],
      { stdio: "pipe" },
    );
  } catch {
    execFileSync("tar", ["-cf", rawTarPath, "-C", stagingRoot, "omega"], { stdio: "pipe" });
  }
}

/** Package `omega-<version>.all.bottle.tar.gz` from the staged npm CLI tarball and compute its SHA-256. */
export async function buildBottleTarball({ version, cliTarball, cliSha256, outDir }) {
  validateVersion(version);
  if (!existsSync(cliTarball)) throw new Error(`CLI tarball not found: ${cliTarball}`);
  const resolvedCliSha = cliSha256 ?? (await sha256File(cliTarball));
  validateSha256(resolvedCliSha, "cliSha256");

  await mkdir(outDir, { recursive: true });
  const stagingRoot = await mkdtemp(path.join(tmpdir(), "omega-bottle-"));
  try {
    const kegDir = path.join(stagingRoot, "omega", version);
    const binDir = path.join(kegDir, "bin");
    const libexecDir = path.join(kegDir, "libexec");
    const brewDir = path.join(kegDir, ".brew");
    await Promise.all([
      mkdir(binDir, { recursive: true }),
      mkdir(libexecDir, { recursive: true }),
      mkdir(brewDir, { recursive: true }),
    ]);

    execFileSync("tar", ["-xzf", path.resolve(cliTarball), "-C", libexecDir], { stdio: "pipe" });
    const hasLauncher = LAUNCHER_CANDIDATES.some((rel) => existsSync(path.join(libexecDir, rel)));
    if (!hasLauncher) {
      throw new Error(
        `CLI tarball ${cliTarball} did not unpack any launcher in libexec (${LAUNCHER_CANDIDATES.join(", ")})`,
      );
    }

    const binPath = path.join(binDir, "omega");
    await writeFile(binPath, renderBottleLauncherScript(), "utf8");
    await chmod(binPath, 0o755);

    await writeFile(
      path.join(brewDir, "omega.rb"),
      renderOmegaFormula({ version, cliSha256: resolvedCliSha }),
      "utf8",
    );
    const receipt = {
      homebrew_version: "4.4.0",
      used_options: [],
      unused_options: [],
      built_as_bottle: true,
      poured_from_bottle: false,
      loaded_from_api: false,
      installed_as_dependency: false,
      installed_on_request: true,
      changed_files: [],
      time: 0,
      source_modified_time: 0,
      stdlib: null,
      compiler: "gcc-12",
      aliases: [],
      runtime_dependencies: [],
      source: {
        spec: "stable",
        versions: { stable: version, head: null, version_scheme: 0 },
        tap: "future-agi/homebrew-tap",
        path: "Formula/omega.rb",
      },
    };
    await writeFile(
      path.join(kegDir, "INSTALL_RECEIPT.json"),
      `${JSON.stringify(receipt, null, 2)}\n`,
      "utf8",
    );

    const rawTarPath = path.join(stagingRoot, "bottle.tar");
    createTarArchive(stagingRoot, rawTarPath);

    const bottleFileName = `omega-${version}.all.bottle.tar.gz`;
    const bottlePath = path.join(outDir, bottleFileName);
    await pipeline(
      createReadStream(rawTarPath),
      createGzip({ level: 9 }),
      createWriteStream(bottlePath),
    );
    const bottleSha256 = await sha256File(bottlePath);
    return { bottlePath, bottleFileName, bottleSha256, cliSha256: resolvedCliSha };
  } finally {
    await rm(stagingRoot, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const flags = {};
  let mode;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--build-bottle") {
      mode = arg;
      continue;
    }
    if (!arg.startsWith("--") || i + 1 >= argv.length) {
      throw new Error(`Invalid argument: ${arg}`);
    }
    flags[arg.slice(2)] = argv[i + 1];
    i += 1;
  }
  return { mode, flags };
}

async function main() {
  const { mode, flags } = parseCliArgs(process.argv.slice(2));
  if (mode === "--build-bottle") {
    const result = await buildBottleTarball({
      version: flags.version,
      cliTarball: flags.tarball,
      cliSha256: flags["cli-sha"],
      outDir: flags["out-dir"] ?? path.dirname(flags.tarball),
    });
    if (flags["sha-out"]) {
      await writeFile(flags["sha-out"], `${result.bottleSha256}\n`, "utf8");
    }
    if (flags["formula-out"]) {
      await writeFile(
        flags["formula-out"],
        renderOmegaFormula({
          version: flags.version,
          cliSha256: result.cliSha256,
          bottleSha256: result.bottleSha256,
        }),
        "utf8",
      );
    }
    process.stdout.write(`${result.bottleSha256}\n`);
    return;
  }
  throw new Error("Usage: homebrew.mjs --build-bottle [options]");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
