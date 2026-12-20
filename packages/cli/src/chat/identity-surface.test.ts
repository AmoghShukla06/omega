import { describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import {
  createIdentitySlashCommand,
  PERSONAL_IDENTITY_FILES,
  type IdentitySandbox,
} from "./identity-surface.js";

function capture() {
  const chunks: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        chunks.push(value);
        return true;
      },
    },
    text: () => chunks.join(""),
  };
}

function fixtureSandbox(
  initial: Partial<Record<(typeof PERSONAL_IDENTITY_FILES)[number], string>> = {},
) {
  const files = new Map<string, string>(Object.entries(initial));
  const sandbox: IdentitySandbox = {
    readFile: async (file) => {
      const content = files.get(file);
      if (content === undefined) throw new Error("not found");
      return content;
    },
    writeFile: async (file, content) => {
      files.set(file, content);
    },
  };
  return { files, sandbox };
}

describe("/identity", () => {
  it("writes the personal agent identity set from the core kit", async () => {
    const out = capture();
    const fixture = fixtureSandbox();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(
      createIdentitySlashCommand({
        sandbox: fixture.sandbox,
        workspaceRoot: "/workspace",
        io: { stdout: out.stdout },
        json: true,
      }),
    );

    await expect(registry.dispatch("/identity --yes --json", undefined)).resolves.toBe(true);

    const receipt = JSON.parse(out.text()).identity as {
      files: Array<{ path: string; status: string; written: boolean }>;
    };
    expect(receipt.files.map(({ path, status, written }) => ({ path, status, written }))).toEqual(
      PERSONAL_IDENTITY_FILES.map((path) => ({ path, status: "created", written: true })),
    );
    expect(fixture.files.get("SOUL.md")).toContain("# Soul");
    expect(fixture.files.get("IDENTITY.md")).toContain("# Identity");
    expect(fixture.files.get("USER.md")).toContain("# User");
    expect(fixture.files.get("BOOTSTRAP.md")).toContain("# Bootstrap");
  });

  it("shows a diff before writing and keeps existing files unless overwrite is requested", async () => {
    const out = capture();
    const fixture = fixtureSandbox({ "SOUL.md": "# Existing soul\n" });
    let review = "";
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(
      createIdentitySlashCommand({
        sandbox: fixture.sandbox,
        workspaceRoot: "/workspace",
        io: { stdout: out.stdout },
        json: false,
        confirmWrite: async (request) => {
          review = request.detail;
          return false;
        },
      }),
    );

    await expect(registry.dispatch("/identity --overwrite", undefined)).resolves.toBe(true);

    expect(review).toContain("## SOUL.md");
    expect(review).toContain("-# Existing soul");
    expect(review).toContain("+# Soul");
    expect(review).toContain("## USER.md");
    expect(fixture.files.get("SOUL.md")).toBe("# Existing soul\n");
    expect(fixture.files.has("USER.md")).toBe(false);
  });

  it("edits one identity file through the editor seam and reviews the resulting diff", async () => {
    const out = capture();
    const fixture = fixtureSandbox({ "USER.md": "# User\n" });
    let reviewed = "";
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(
      createIdentitySlashCommand({
        sandbox: fixture.sandbox,
        workspaceRoot: "/workspace",
        io: { stdout: out.stdout },
        json: false,
        openEditor: async () => "# User\nTimezone: UTC\n",
        confirmWrite: async (request) => {
          reviewed = request.detail;
          return true;
        },
      }),
    );

    await expect(registry.dispatch("/identity edit USER.md", undefined)).resolves.toBe(true);

    expect(reviewed).toContain("+Timezone: UTC");
    expect(fixture.files.get("USER.md")).toBe("# User\nTimezone: UTC\n");
    expect(out.text()).toContain("USER.md: updated after review");
  });
});
