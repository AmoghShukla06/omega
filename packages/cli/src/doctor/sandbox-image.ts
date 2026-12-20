/**
 * Docker image provenance for `omega doctor sandbox`.
 *
 * The sandbox provider deliberately accepts user-supplied image references, so this module does not reject a
 * mutable or locally-built image. It makes that trade-off visible instead: the operator sees the exact reference,
 * resolved repository digest, build date, age, and OCI source label when Docker has the image locally.
 */
import { spawnSync } from "node:child_process";
import { DEFAULT_CONTAINER_IMAGE, SANDBOX_NETWORK_NONE_DOCKER_IMAGE } from "@omega/core";

export const SANDBOX_IMAGE_MAX_AGE_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;
const DIGEST_RE = /@sha256:([0-9a-f]{64})$/iu;
const REPOSITORY_DIGEST_RE = /@sha256:([0-9a-f]{64})(?:$|\s)/iu;

/** The built-in references that can start a Docker-backed sandbox without project configuration. */
export const DEFAULT_SANDBOX_IMAGES = [
  { role: "workspace", reference: DEFAULT_CONTAINER_IMAGE },
  { role: "network-none fallback", reference: SANDBOX_NETWORK_NONE_DOCKER_IMAGE },
  { role: "agent templates", reference: "omega-agent-sandbox:latest" },
  { role: "browser takeover", reference: "omega-browser-takeover:dev" },
] as const;

export type SandboxImageRole = (typeof DEFAULT_SANDBOX_IMAGES)[number]["role"];

export interface SandboxImageMetadata {
  readonly id?: string;
  readonly repoDigests?: readonly string[];
  readonly created?: string;
  readonly source?: string;
  readonly version?: string;
  readonly revision?: string;
}

export interface SandboxImageProbeResult {
  readonly image?: SandboxImageMetadata;
  /** A stable reason safe to show; Docker stderr is intentionally never surfaced. */
  readonly reason?: "docker-unavailable" | "not-present" | "invalid-response";
}

export type SandboxImageProbe = (reference: string) => SandboxImageProbeResult;

export interface SandboxImageInspection {
  readonly role: SandboxImageRole;
  readonly reference: string;
  readonly present: boolean;
  readonly status: "ok" | "warn" | "unknown";
  readonly digest?: string;
  readonly createdAt?: string;
  readonly ageDays?: number;
  readonly source?: string;
  readonly version?: string;
  readonly revision?: string;
  readonly reasons: readonly string[];
}

/** Inspect one local image without leaking the Docker daemon's stderr into a doctor report. */
export function probeSandboxImage(reference: string): SandboxImageProbeResult {
  const result = spawnSync("docker", ["image", "inspect", "--format", "{{json .}}", reference], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 2_000,
    maxBuffer: 64 * 1024,
  });
  if (result.error !== undefined || result.status !== 0) {
    const errorCode = (result.error as NodeJS.ErrnoException | undefined)?.code;
    return { reason: errorCode === "ENOENT" ? "docker-unavailable" : "not-present" };
  }
  try {
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    const config = parsed["Config"];
    const labels =
      config !== null && typeof config === "object" && !Array.isArray(config)
        ? (config as Record<string, unknown>)["Labels"]
        : undefined;
    const labelMap =
      labels !== null && typeof labels === "object" && !Array.isArray(labels)
        ? (labels as Record<string, unknown>)
        : {};
    const repoDigests = Array.isArray(parsed["RepoDigests"])
      ? parsed["RepoDigests"].filter((value): value is string => typeof value === "string")
      : [];
    return {
      image: {
        ...(typeof parsed["Id"] === "string" ? { id: parsed["Id"] } : {}),
        repoDigests,
        ...(typeof parsed["Created"] === "string" ? { created: parsed["Created"] } : {}),
        ...(typeof labelMap["org.opencontainers.image.source"] === "string"
          ? { source: labelMap["org.opencontainers.image.source"] }
          : {}),
        ...(typeof labelMap["org.opencontainers.image.version"] === "string"
          ? { version: labelMap["org.opencontainers.image.version"] }
          : {}),
        ...(typeof labelMap["org.opencontainers.image.revision"] === "string"
          ? { revision: labelMap["org.opencontainers.image.revision"] }
          : {}),
      },
    };
  } catch {
    return { reason: "invalid-response" };
  }
}

/** Describe built-in images with an injected probe so the check remains deterministic and cheap in tests. */
export function inspectDefaultSandboxImages(
  options: { readonly now?: number; readonly probe?: SandboxImageProbe } = {},
): readonly SandboxImageInspection[] {
  const now = options.now ?? Date.now();
  const probe = options.probe ?? probeSandboxImage;
  return DEFAULT_SANDBOX_IMAGES.map(({ role, reference }) =>
    inspectSandboxImage(role, reference, probe(reference), now),
  );
}

export function inspectSandboxImage(
  role: SandboxImageRole,
  reference: string,
  result: SandboxImageProbeResult,
  now = Date.now(),
): SandboxImageInspection {
  if (result.image === undefined) {
    return {
      role,
      reference,
      present: false,
      status: "unknown",
      reasons: [
        result.reason === "docker-unavailable"
          ? "Docker is unavailable"
          : result.reason === "invalid-response"
            ? "Docker returned invalid metadata"
            : "image is not present locally",
      ],
    };
  }

  const expectedDigest = DIGEST_RE.exec(reference)?.[1]?.toLowerCase();
  const actualDigest = result.image.repoDigests
    ?.map((value) => REPOSITORY_DIGEST_RE.exec(value)?.[1]?.toLowerCase())
    .find(Boolean);
  const digest = actualDigest === undefined ? expectedDigest : actualDigest;
  const reasons: string[] = [];
  if (expectedDigest === undefined) reasons.push("mutable tag");
  if (digest === undefined) reasons.push("no repository digest");
  if (expectedDigest !== undefined && actualDigest !== undefined && expectedDigest !== actualDigest)
    reasons.push("resolved digest differs from the reference");

  const createdMs =
    result.image.created === undefined ? Number.NaN : Date.parse(result.image.created);
  const ageDays = Number.isFinite(createdMs)
    ? Math.max(0, Math.floor((now - createdMs) / DAY_MS))
    : undefined;
  if (ageDays === undefined) reasons.push("build date unavailable");
  else if (ageDays > SANDBOX_IMAGE_MAX_AGE_DAYS)
    reasons.push(`build is ${ageDays} days old (max ${SANDBOX_IMAGE_MAX_AGE_DAYS})`);

  return {
    role,
    reference,
    present: true,
    status: reasons.length === 0 ? "ok" : "warn",
    ...(digest === undefined ? {} : { digest: `sha256:${digest}` }),
    ...(result.image.created === undefined ? {} : { createdAt: result.image.created }),
    ...(ageDays === undefined ? {} : { ageDays }),
    ...(result.image.source === undefined ? {} : { source: result.image.source }),
    ...(result.image.version === undefined ? {} : { version: result.image.version }),
    ...(result.image.revision === undefined ? {} : { revision: result.image.revision }),
    reasons,
  };
}

/** One compact, human-readable line; JSON consumers receive the individual fields above. */
export function formatSandboxImageInspection(image: SandboxImageInspection): string {
  const state =
    image.status === "ok"
      ? "ok"
      : image.status === "warn"
        ? image.reasons.join(", ")
        : (image.reasons[0] ?? "not checked");
  const details = [
    image.digest === undefined ? "digest unknown" : image.digest,
    image.ageDays === undefined || image.createdAt === undefined
      ? "build date unknown"
      : `built ${image.createdAt} (${image.ageDays}d old)`,
    image.source === undefined ? undefined : `source ${image.source}`,
    image.version === undefined ? undefined : `version ${image.version}`,
  ].filter((value): value is string => value !== undefined);
  return `${image.role}: ${image.reference} · ${state}${details.length === 0 ? "" : ` · ${details.join(" · ")}`}`;
}
