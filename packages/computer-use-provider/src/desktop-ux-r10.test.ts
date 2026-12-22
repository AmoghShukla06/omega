import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { createMachineDesktop } from "./machine-desktop.js";
import { sandboxExecFromProvider } from "./sandbox-provider-exec.js";

/**
 * Desktop UX round 10: first-run polish. The three machine-exec examples name the image build the docs name and point
 * at the reason table, the esbuild notice says what to do, the package build is quiet on success, the two refusals are
 * easier to read, and the task-bar label has room and size.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (relative: string) => readFileSync(path.join(root, relative), "utf8");
const BANNED = /\b(never|until|yet|always|hosted)\b|coming soon/iu;
const docs = read("docs/public-docs/integrations/tools/computer-use-options.md");

describe("desktop UX round 10 item 1: example headers name build.sh and the reason table", () => {
  it.each(["machine-desktop.ts", "machine-desktop-wait.ts", "machine-desktop-advanced.ts"])("%s line 1", (name) => {
    const line1 = read(`examples/docs/integrations/tools/computer-use/${name}`).split("\n")[0] ?? "";
    expect(line1).toContain("sh docker/computer-use/build.sh");
    expect(line1).not.toContain("docker build -t");
    expect(line1).toContain("A desktop over the machine-exec provider");
    expect(line1).toMatch(/reason/u);
    expect(line1).not.toMatch(BANNED);
    expect(line1).not.toContain("http");
  });
});

describe("desktop UX round 10 item 2: the esbuild notice says what to do", () => {
  it("names the box, says nothing needs doing, and names approve-builds", () => {
    const after = docs.slice(docs.indexOf("pnpm install\n```"));
    const head = after.slice(0, 400);
    expect(head).toContain("Ignored build scripts: esbuild");
    expect(head).toMatch(/Nothing to do|You do not need to run/u);
    expect(head).toContain("pnpm approve-builds");
    const paragraph = after.split("\n\n")[1] ?? "";
    expect(paragraph).not.toMatch(BANNED);
  });
});

describe("desktop UX round 10 item 3: a quieter package build", () => {
  it("build:computer-use keeps pnpm's output in a log and shows it on failure", () => {
    const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    expect(pkg.scripts["build:computer-use"]).toBe("sh scripts/build-computer-use.sh");
    const script = read("scripts/build-computer-use.sh");
    expect(script).toMatch(/\$\{TMPDIR:-\/tmp\}/u);
    expect(script).toContain("Build failed; the full log is");
    expect(script).toContain("tail -n 40");
    expect(script).toContain("exit 1");
    expect(script).not.toMatch(/--silent|--reporter/u);
    expect(script).toMatch(/^echo "Building the computer-use provider and what it depends on \(about a minute on first build\)"$/mu);
    expect(script).toMatch(/echo "Built\. Next: sh docker\/computer-use\/build\.sh"$/mu);
  });
});

describe("desktop UX round 10 item 4: the two refusals", () => {
  it("the container-provider refusal shows the call", () => {
    let message = "";
    try {
      sandboxExecFromProvider({ kind: "container" } as never, {} as never);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("await createMachineDesktop()");
  });

  it("the root-user refusal is two sentences", async () => {
    const message = await createMachineDesktop({ image: "i", user: "root" }).then(
      () => "",
      (error: Error) => error.message
    );
    expect(message).toMatch(/\}\. A desktop runs as a non-root user/u);
    expect(message.endsWith(".")).toBe(true);
  });
});

describe("desktop UX round 10 item 5: the task-bar label", () => {
  const jwmrc = read("docker/computer-use/jwmrc.xml");
  it("has room before the label", () => {
    const tray = /<Tray[^>]*>([\s\S]*?)<\/Tray>/u.exec(jwmrc)?.[1] ?? "";
    const spacer = /<Spacer width="(\d+)"\s*\/>/u.exec(tray);
    const spacerBefore = spacer !== null && Number(spacer[1]) >= 8 && tray.indexOf(spacer[0]) < tray.indexOf("<Clock");
    const clockWidth = /<Clock[^>]*\swidth="(\d+)"/u.exec(tray);
    expect(spacerBefore || (clockWidth !== null && Number(clockWidth[1]) >= 120)).toBe(true);
  });
  it("sets the label font to size 12 or more", () => {
    const font = /<ClockStyle[^>]*>[\s\S]*?<Font>[^<]*?-(\d+)[^<]*<\/Font>/u.exec(jwmrc);
    expect(font).not.toBeNull();
    expect(Number(font?.[1])).toBeGreaterThanOrEqual(12);
  });
});
