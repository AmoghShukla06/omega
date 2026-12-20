import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { backupCommand } from "./backup-command.js";

const homes: string[] = [];
const workspaces: string[] = [];

afterEach(async () => {
  await Promise.all(
    [...homes, ...workspaces].map((directory) => rm(directory, { recursive: true, force: true })),
  );
  homes.length = 0;
  workspaces.length = 0;
});

function output(): { readonly stdout: { write(text: string): void }; readonly lines: string[] } {
  const lines: string[] = [];
  return { stdout: { write: (text) => lines.push(text) }, lines };
}

async function fixture(): Promise<{ readonly home: string; readonly workspace: string }> {
  const home = await mkdtemp(path.join(tmpdir(), "omega-backup-home-"));
  const workspace = await mkdtemp(path.join(tmpdir(), "omega-backup-workspace-"));
  homes.push(home);
  workspaces.push(workspace);
  await writeFile(path.join(workspace, "placeholder"), "not included");
  await writeFile(
    path.join(await mkdirOmega(workspace), "skills.json"),
    JSON.stringify({ skills: ["v1"] }),
  );
  await writeFile(
    path.join(workspace, ".omega", "memory.json"),
    JSON.stringify({ records: ["memory-v1"] }),
  );
  await writeFile(
    path.join(workspace, ".omega", "chat-memory.json"),
    JSON.stringify({ records: ["chat-memory-v1"] }),
  );
  await writeFile(
    path.join(workspace, ".omega", "chat-sessions.json"),
    JSON.stringify([{ id: "session-v1" }]),
  );
  return { home, workspace };
}

async function mkdirOmega(workspace: string): Promise<string> {
  const omega = path.join(workspace, ".omega");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(omega, { recursive: true });
  return omega;
}

describe("backup command", () => {
  it("creates, lists, and restores a point-in-time state snapshot without credentials or unrelated files", async () => {
    const { home, workspace } = await fixture();
    const env = { OMEGA_HOME: home };
    const created = output();
    expect(
      await backupCommand(
        ["create", "--workspace", workspace, "--label", "before-change", "--json"],
        { stdout: created.stdout, env },
      ),
    ).toBe(0);
    const summary = JSON.parse(created.lines[0]!) as {
      id: string;
      items: Array<{ relativePath: string; exists: boolean }>;
    };
    expect(summary.items.filter((item) => item.exists).map((item) => item.relativePath)).toEqual([
      ".omega/skills.json",
      ".omega/memory.json",
      ".omega/chat-memory.json",
      ".omega/chat-sessions.json",
    ]);
    expect(summary.items.some((item) => item.relativePath.includes("credential"))).toBe(false);

    const listed = output();
    expect(await backupCommand(["list", "--json"], { stdout: listed.stdout, env })).toBe(0);
    expect(
      (JSON.parse(listed.lines[0]!) as { backups: Array<{ id: string; label?: string }> }).backups,
    ).toEqual([expect.objectContaining({ id: summary.id, label: "before-change" })]);

    await writeFile(
      path.join(workspace, ".omega", "skills.json"),
      JSON.stringify({ skills: ["changed"] }),
    );
    await writeFile(
      path.join(workspace, ".omega", "memory.json"),
      JSON.stringify({ records: ["changed"] }),
    );
    await writeFile(
      path.join(workspace, ".omega", "chat-memory.json"),
      JSON.stringify({ records: ["changed"] }),
    );
    await writeFile(path.join(workspace, ".omega", "new-unrelated.json"), "keep");
    const restored = output();
    expect(
      await backupCommand(["restore", summary.id, "--workspace", workspace, "--yes", "--json"], {
        stdout: restored.stdout,
        env,
      }),
    ).toBe(0);
    expect(await readFile(path.join(workspace, ".omega", "skills.json"), "utf8")).toContain("v1");
    expect(await readFile(path.join(workspace, ".omega", "memory.json"), "utf8")).toContain(
      "memory-v1",
    );
    expect(await readFile(path.join(workspace, ".omega", "chat-memory.json"), "utf8")).toContain(
      "chat-memory-v1",
    );
    expect(await readFile(path.join(workspace, ".omega", "chat-sessions.json"), "utf8")).toContain(
      "session-v1",
    );
    expect(await readFile(path.join(workspace, ".omega", "new-unrelated.json"), "utf8")).toBe(
      "keep",
    );
  });

  it("refuses restore without explicit confirmation", async () => {
    const { home, workspace } = await fixture();
    const env = { OMEGA_HOME: home };
    const created = output();
    await backupCommand(["create", "--workspace", workspace, "--json"], {
      stdout: created.stdout,
      env,
    });
    const id = (JSON.parse(created.lines[0]!) as { id: string }).id;
    const errors: string[] = [];
    expect(
      await backupCommand(["restore", id, "--workspace", workspace], {
        env,
        stderr: { write: (text) => errors.push(text) },
      }),
    ).toBe(2);
    expect(errors.join(" ")).toContain("--yes");
  });
});
