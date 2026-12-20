import { describe, expect, it } from "vitest";
import { createPrSlashCommand, type ChatPrReceipt } from "./pr-surface.js";

function surface(overrides: Partial<Parameters<typeof createPrSlashCommand>[0]> = {}) {
  const output: string[] = [];
  const input = {
    io: {
      stdout: {
        write: (value: string) => {
          output.push(value);
          return true;
        },
      },
    },
    json: true,
    workspaceRoot: "/workspace",
    confirm: async () => true,
    runGit: async (args: readonly string[]) => (args[0] === "branch" ? "feature/pr\n" : ""),
    runGh: async (args: readonly string[]) =>
      args[1] === "create"
        ? { ok: true, stdout: "https://github.com/acme/demo/pull/42\n", stderr: "" }
        : {
            ok: true,
            stdout: JSON.stringify({
              number: 42,
              url: "https://github.com/acme/demo/pull/42",
              title: "Demo",
              baseRefName: "main",
            }),
            stderr: "",
          },
    ...overrides,
  } as Parameters<typeof createPrSlashCommand>[0];
  return { command: createPrSlashCommand<undefined>(input), output };
}

function receipt(output: readonly string[]): ChatPrReceipt {
  const line = output.find((value) => value.startsWith('{"pr":'));
  expect(line).toBeDefined();
  return (JSON.parse(line!) as { readonly pr: ChatPrReceipt }).pr;
}

describe("/pr slash command", () => {
  it("requires approval before pushing and opens a draft PR", async () => {
    const calls: string[][] = [];
    const fixture = surface({
      confirm: async (request) => {
        expect(request.command).toContain("gh pr create --draft");
        return true;
      },
      runGit: async (args) => {
        calls.push([...args]);
        return args[0] === "branch" ? "feature/pr\n" : "";
      },
      runGh: async (args) => {
        calls.push([...args]);
        return args[1] === "create"
          ? { ok: true, stdout: "https://github.com/acme/demo/pull/42\n", stderr: "" }
          : {
              ok: true,
              stdout: JSON.stringify({ number: 42, url: "https://github.com/acme/demo/pull/42" }),
              stderr: "",
            };
      },
    });

    await fixture.command.run("/pr --json", undefined);

    expect(calls).toEqual([
      ["branch", "--show-current"],
      ["push", "--set-upstream", "origin", "HEAD"],
      ["pr", "create", "--draft", "--fill"],
      ["pr", "view", "--json", "number,url,title,baseRefName"],
    ]);
    expect(receipt(fixture.output)).toEqual(
      expect.objectContaining({
        status: "opened",
        branch: "feature/pr",
        approval: "approved",
        pullRequest: expect.objectContaining({
          number: 42,
          url: "https://github.com/acme/demo/pull/42",
        }),
      }),
    );
  });

  it("does not push when approval is denied", async () => {
    const calls: string[][] = [];
    const fixture = surface({
      confirm: async () => false,
      runGit: async (args) => {
        calls.push([...args]);
        return args[0] === "branch" ? "feature/pr\n" : "";
      },
    });

    await fixture.command.run("/pr", undefined);

    expect(calls).toEqual([["branch", "--show-current"]]);
    expect(receipt(fixture.output)).toEqual(
      expect.objectContaining({ status: "denied", approval: "denied" }),
    );
  });

  it("refuses to push the default branch", async () => {
    const fixture = surface({ runGit: async () => "main\n" });

    await fixture.command.run("/pr --json", undefined);

    expect(receipt(fixture.output)).toEqual(
      expect.objectContaining({
        status: "failed",
        error: expect.stringContaining("default branch"),
      }),
    );
  });
});
