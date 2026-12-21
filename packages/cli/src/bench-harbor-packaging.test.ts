import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { benchOfficialPlanCommand } from "./bench-official-command.js";
import { bench, main } from "./cli-main.js";

describe("omega bench Harbor packaging & help accuracy", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("bench --help does not advertise the invalid --agent omega-terminal-agent name and marks checkout-only Harbor examples", async () => {
    let stdout = "";
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdout += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    let allHelp = "";
    try {
      const code = await bench(["--help"]);
      expect(code).toBe(0);
      const benchHelp = stdout;
      stdout = "";
      await main(["help", "--all"]);
      allHelp = stdout;
      stdout = benchHelp;
    } finally {
      process.stdout.write = write;
    }
    expect(stdout).not.toContain("--agent omega-terminal-agent");
    expect(stdout).toContain("checkout-only");
    expect(stdout).toContain("integrations/harbor/README.md");
    expect(allHelp).not.toContain("--agent omega-terminal-agent");
    expect(allHelp).toContain("--agent-import-path omega_agent:OmegaAgent");
    expect(allHelp).toContain("checkout-only");
  }, 30_000);

  it("refuses --agent omega-terminal-agent before writing a manifest", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-harbor-invalid-agent-"));
    dirs.push(dir);
    const outPath = path.join(dir, "manifest.json");
    await expect(
      benchOfficialPlanCommand([
        "--runner",
        "harbor",
        "--agent",
        "omega-terminal-agent",
        "--model",
        "openai/gpt-4o-mini",
        "--dataset",
        "terminal-bench@2.0",
        "--out",
        outPath,
      ]),
    ).rejects.toThrow(/omega-terminal-agent[\s\S]*omega_agent:OmegaAgent/i);
    expect(existsSync(outPath)).toBe(false);
  });

  it("fails before writing a manifest with exact source-checkout steps when --omega-agent adapter directory is missing", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-harbor-missing-adapter-"));
    dirs.push(dir);
    const outPath = path.join(dir, "manifest.json");
    const emptyAdapterDir = path.join(dir, "no-adapter-here");
    await expect(
      benchOfficialPlanCommand([
        "--runner",
        "harbor",
        "--omega-agent",
        "--omega-agent-dir",
        emptyAdapterDir,
        "--model",
        "ollama:qwen2.5:1.5b",
        "--dataset",
        "terminal-bench@2.0",
        "--n-attempts",
        "1",
        "--out",
        outPath,
      ]),
    ).rejects.toThrow(
      /source checkout build[\s\S]*pnpm install --frozen-lockfile && pnpm build[\s\S]*integrations\/harbor\/README\.md/i,
    );
    expect(existsSync(outPath)).toBe(false);
  });
});
