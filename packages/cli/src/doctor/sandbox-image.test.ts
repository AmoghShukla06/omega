import { describe, expect, it } from "vitest";
import {
  DEFAULT_SANDBOX_IMAGES,
  SANDBOX_IMAGE_MAX_AGE_DAYS,
  formatSandboxImageInspection,
  inspectDefaultSandboxImages,
  inspectSandboxImage,
  type SandboxImageProbeResult,
} from "./sandbox-image.js";

const NOW = Date.parse("2026-12-21T00:00:00.000Z");
const digest = (letter: string): string => `sha256:${letter.repeat(64)}`;

function probeWith(images: Record<string, SandboxImageProbeResult>) {
  return (reference: string): SandboxImageProbeResult =>
    images[reference] ?? { reason: "not-present" };
}

describe("sandbox image inspection", () => {
  it("reports the built-in references and their resolved digest, age, and provenance", () => {
    const refs = Object.fromEntries(
      DEFAULT_SANDBOX_IMAGES.map(({ reference }) => [
        reference,
        {
          image: {
            repoDigests: [`registry.example/${reference}@${digest("a")}`],
            created: "2026-12-20T00:00:00.000Z",
            source: "https://github.com/future-agi/omega",
            version: "1.8.2",
          },
        } satisfies SandboxImageProbeResult,
      ]),
    );

    const inspected = inspectDefaultSandboxImages({ now: NOW, probe: probeWith(refs) });
    expect(inspected).toHaveLength(4);
    expect(inspected[0]).toMatchObject({
      reference: "ghcr.io/future-agi/omega-sandbox:latest",
      present: true,
      status: "warn",
      digest: digest("a"),
      ageDays: 1,
      source: "https://github.com/future-agi/omega",
      version: "1.8.2",
    });
    expect(inspected[0]?.reasons).toContain("mutable tag");
  });

  it("warns when a local image is old and has no immutable repository digest", () => {
    const result = inspectSandboxImage(
      "agent templates",
      "omega-agent-sandbox:latest",
      {
        image: { created: "2026-10-01T00:00:00.000Z" },
      },
      NOW,
    );

    expect(result.status).toBe("warn");
    expect(result.digest).toBeUndefined();
    expect(result.ageDays).toBeGreaterThan(SANDBOX_IMAGE_MAX_AGE_DAYS);
    expect(result.reasons).toEqual(
      expect.arrayContaining([
        "mutable tag",
        "no repository digest",
        expect.stringContaining("build is"),
      ]),
    );
  });

  it("does not turn a missing Docker image into a false failure", () => {
    const inspected = inspectDefaultSandboxImages({
      now: NOW,
      probe: () => ({ reason: "docker-unavailable" }),
    });
    expect(inspected.every((image) => image.status === "unknown" && image.present === false)).toBe(
      true,
    );
    expect(inspected[0]?.reasons).toEqual(["Docker is unavailable"]);
  });

  it("formats the warning while keeping the full digest available to JSON callers", () => {
    const result = inspectSandboxImage(
      "workspace",
      "alpine:latest",
      {
        image: {
          repoDigests: [`alpine@${digest("b")}`],
          created: "2026-12-20T00:00:00.000Z",
          source: "https://github.com/example/repository",
        },
      },
      NOW,
    );

    expect(formatSandboxImageInspection(result)).toContain(
      `workspace: alpine:latest · mutable tag · ${digest("b")} · built 2026-12-20T00:00:00.000Z (1d old)`,
    );
    expect(result.source).toBe("https://github.com/example/repository");
  });
});
