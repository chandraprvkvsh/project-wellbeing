import { describe, expect, it } from "vitest";
import { statfsBytes } from "@/server/util/disk";

describe("statfsBytes", () => {
  it("handles synthetic virtiofs counters (1 MiB I/O size, 4 KiB block counts)", () => {
    const r = statfsBytes({ bsize: 1048576, blocks: 67108864, bavail: 2097152 });
    expect(r.free / 1024 ** 3).toBe(8); // synthetic counters represent 8 GiB free, not 2048 GiB
    expect(r.total / 1024 ** 3).toBe(256);
  });
  it("is unchanged on ordinary filesystems (bsize == fragment size)", () => {
    const r = statfsBytes({ bsize: 4096, blocks: 67108864, bavail: 33554432 });
    expect(r.free / 1024 ** 3).toBe(128);
  });
  it("accepts bigint fields", () => {
    expect(statfsBytes({ bsize: 4096n, blocks: 10n, bavail: 5n }).free).toBe(5 * 4096);
  });
});
