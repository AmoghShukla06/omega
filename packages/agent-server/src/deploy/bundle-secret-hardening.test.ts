// The bundle scan reads every project file's text however it is encoded, ignore files are read with their bracket
// classes and escapes, and the build overrides a bundle carries are checked against every shape the scan refuses.
// Every credential below is a fake built at run time from a prefix and repeated filler.
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseBuildOverrides } from "./build-config.js";
import { BundleError, bundleProject } from "./bundle.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const fake = (prefix: string, length: number): string => prefix + "Q".repeat(length);
const AWS_KEY_ID = fake("AKIA", 16);
let project: string;

beforeEach(async () => {
  project = path.join(
    await realpath(await mkdtemp(path.join(tmpdir(), "omega-bundle-hardening-"))),
    "project",
  );
  await cp(FIXTURE, project, { recursive: true });
});
afterEach(async () => {
  await rm(path.dirname(project), { recursive: true, force: true });
});

function utf16be(text: string): Buffer {
  return Buffer.from(text, "utf16le").swap16();
}

describe("bundle content scan", () => {
  const text = `aws_access_key_id = ${AWS_KEY_ID}\n`;
  it.each([
    [
      "UTF-16LE with a byte-order mark",
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]),
    ],
    ["UTF-16LE without one", Buffer.from(text, "utf16le")],
    ["UTF-16BE with a byte-order mark", Buffer.concat([Buffer.from([0xfe, 0xff]), utf16be(text)])],
    ["UTF-16BE without one", utf16be(text)],
  ])("refuses a key in %s text", async (_name, bytes) => {
    await writeFile(path.join(project, "aws.txt"), bytes);
    expect(() => bundleProject(project)).toThrow(
      /Refusing to bundle aws\.txt: it appears to contain an AWS access key id/,
    );
  });

  it("still bundles binary data that is not text", async () => {
    await writeFile(
      path.join(project, "image.bin"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 1, 0]),
    );
    expect(bundleProject(project).files.map((file) => file.path)).toContain("image.bin");
  });
});

describe("bundle ignore patterns", () => {
  async function bundled(ignore: string, files: readonly string[]): Promise<string[]> {
    await writeFile(path.join(project, ".dockerignore"), ignore);
    for (const file of files) {
      await mkdir(path.dirname(path.join(project, file)), { recursive: true });
      await writeFile(path.join(project, file), "kept: yes\n");
    }
    const paths = bundleProject(project).files.map((file) => file.path);
    return files.filter((file) => paths.includes(file));
  }

  it("matches bracket classes, negated classes, ranges and escapes", async () => {
    expect(
      await bundled("config/[Ss]ecret*\n", [
        "config/Secret.yaml",
        "config/secret.yaml",
        "config/public.yaml",
      ]),
    ).toEqual(["config/public.yaml"]);
    expect(await bundled("logs/run[!0-4].txt\n", ["logs/run3.txt", "logs/run7.txt"])).toEqual([
      "logs/run3.txt",
    ]);
    expect(await bundled("notes/draft[^a].md\n", ["notes/drafta.md", "notes/draftb.md"])).toEqual([
      "notes/drafta.md",
    ]);
    expect(await bundled("data/a\\[1\\].csv\n", ["data/a[1].csv", "data/a1.csv"])).toEqual([
      "data/a1.csv",
    ]);
  });

  it("never matches a path separator with a class", async () => {
    expect(await bundled("x[/]y\n", ["x/y"])).toEqual(["x/y"]);
  });

  it("reads an unclosed bracket as a literal character", async () => {
    expect(await bundled("odd[name\n", ["odd[name", "oddname"])).toEqual(["oddname"]);
  });

  it("re-includes from the project root only, as Docker does", async () => {
    expect(await bundled("config\n!app.yaml\n", ["config/app.yaml", "app.yaml"])).toEqual([
      "app.yaml",
    ]);
  });

  it("refuses a pattern Docker cannot read instead of dropping the whole ignore file", async () => {
    await writeFile(path.join(project, ".dockerignore"), "secret.txt\nfile[z-a]\n");
    await writeFile(path.join(project, "secret.txt"), "kept: yes\n");
    expect(() => bundleProject(project)).toThrow(BundleError);
  });
});

describe("build overrides carried in the bundle", () => {
  it.each([
    ["a Hugging Face token", fake("hf_", 34)],
    ["a live API key", fake("sk_live_", 24)],
    ["a webhook secret", fake("whsec_", 32)],
    ["an AWS access key id", fake("ASIA", 16)],
  ])("refuses %s in --install-command", async (what, token) => {
    const overrides = { install: ["npm", "ci", `--//registry.example/:_authToken=${token}`] };
    expect(parseBuildOverrides(overrides).problems.join(" ")).toContain(what);
    const manifest = path.join(project, "omega.studio.json");
    expect(() => bundleProject(project, { buildOverrides: overrides })).toThrow(BundleError);
    expect(await readFile(manifest, "utf8")).not.toContain(token);
  });

  it("scans the manifest bytes that ship, with the overrides in them", async () => {
    // The file names the manifest allowed past the scan; the overrides are still checked.
    const token = fake("whsec_", 32);
    expect(() =>
      bundleProject(project, {
        buildOverrides: { command: ["make", token] },
        allowSecretFiles: ["omega.studio.json"],
      }),
    ).toThrow(BundleError);
  });
});
