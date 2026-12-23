import { describe, expect, it } from "vitest";
import { formatHostResourceUsage, formatResourceBytes } from "./process-resource-usage.js";

describe("process resource usage formatting", () => {
  it("formats main CPU, RSS, and disk use together", () => {
    expect(
      formatHostResourceUsage({
        cpuPercent: 12.34,
        rssBytes: 64 * 1024 * 1024,
        diskUsedBytes: 40 * 1024 ** 3,
        diskTotalBytes: 100 * 1024 ** 3,
      }),
    ).toBe("main · CPU 12.3% · RSS 64 MB · disk 40.0% (40 GB/100 GB)");
  });

  it("keeps partial metrics honest instead of inventing values", () => {
    expect(formatHostResourceUsage({ rssBytes: 512 })).toBe("main · CPU — · RSS 512 B · disk —");
    expect(formatResourceBytes(-1)).toBe("—");
  });
});
