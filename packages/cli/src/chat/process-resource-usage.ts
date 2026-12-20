/**
 * Lightweight host accounting for the `/processes` panel.
 *
 * Sampling is intentionally demand-driven: the panel asks for a sample only while it is visible, so
 * opening `/ps` adds no background work to an otherwise idle TUI. CPU is process CPU time between
 * samples; RSS is the current Omega process; disk is the filesystem containing the workspace.
 */
import { statfsSync } from "node:fs";

export interface HostResourceUsage {
  /** CPU used by the main Omega process since the previous sample, as a percent of one core. */
  readonly cpuPercent?: number;
  /** Resident memory used by the main Omega process. */
  readonly rssBytes?: number;
  /** Bytes used on the filesystem containing the workspace. */
  readonly diskUsedBytes?: number;
  /** Total bytes on the filesystem containing the workspace. */
  readonly diskTotalBytes?: number;
}

interface ResourceSample {
  readonly atMs: number;
  readonly cpuMicros: number;
  readonly rssBytes: number;
  readonly diskUsedBytes?: number;
  readonly diskTotalBytes?: number;
}

function diskSample(root: string): Pick<HostResourceUsage, "diskUsedBytes" | "diskTotalBytes"> {
  try {
    const stats = statfsSync(root);
    const total = Number(stats.blocks) * Number(stats.bsize);
    const free = Number(stats.bfree) * Number(stats.bsize);
    if (!Number.isFinite(total) || !Number.isFinite(free) || total <= 0 || free < 0) return {};
    return { diskUsedBytes: Math.max(0, total - free), diskTotalBytes: total };
  } catch {
    // Disk accounting is best effort. A missing or inaccessible workspace must not break `/ps`.
    return {};
  }
}

function sampleNow(root: string): ResourceSample {
  const usage = process.resourceUsage();
  return {
    atMs: Date.now(),
    cpuMicros: usage.userCPUTime + usage.systemCPUTime,
    rssBytes: process.memoryUsage().rss,
    ...diskSample(root),
  };
}

/**
 * Create a sampler whose first sample has no CPU percentage. Subsequent samples report process CPU
 * time divided by wall-clock time; RSS and disk are available on every successful sample.
 */
export function createHostResourceSampler(): (root?: string) => HostResourceUsage {
  let previous: ResourceSample | undefined;
  return (root = process.cwd()): HostResourceUsage => {
    const current = sampleNow(root);
    const cpuElapsedMicros = previous === undefined ? 0 : (current.atMs - previous.atMs) * 1_000;
    const cpuPercent =
      previous !== undefined && cpuElapsedMicros > 0
        ? Math.max(0, ((current.cpuMicros - previous.cpuMicros) / cpuElapsedMicros) * 100)
        : undefined;
    previous = current;
    return {
      ...(cpuPercent !== undefined ? { cpuPercent } : {}),
      rssBytes: current.rssBytes,
      ...(current.diskUsedBytes !== undefined ? { diskUsedBytes: current.diskUsedBytes } : {}),
      ...(current.diskTotalBytes !== undefined ? { diskTotalBytes: current.diskTotalBytes } : {}),
    };
  };
}

export function formatResourceBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"] as const;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

/** Compact, stable copy for the process panel header. */
export function formatHostResourceUsage(resources: HostResourceUsage): string {
  const cpu =
    resources.cpuPercent === undefined || !Number.isFinite(resources.cpuPercent)
      ? "CPU —"
      : `CPU ${resources.cpuPercent.toFixed(1)}%`;
  const rss =
    resources.rssBytes === undefined ? "RSS —" : `RSS ${formatResourceBytes(resources.rssBytes)}`;
  let disk = "disk —";
  if (
    resources.diskUsedBytes !== undefined &&
    resources.diskTotalBytes !== undefined &&
    resources.diskTotalBytes > 0
  ) {
    const percent = (resources.diskUsedBytes / resources.diskTotalBytes) * 100;
    disk = `disk ${percent.toFixed(1)}% (${formatResourceBytes(resources.diskUsedBytes)}/${formatResourceBytes(resources.diskTotalBytes)})`;
  }
  return `main · ${cpu} · ${rss} · ${disk}`;
}
