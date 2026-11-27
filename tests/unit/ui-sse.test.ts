import { describe, expect, it } from "vitest";
import { createSSEParser } from "@/lib/sse";

describe("SSE parser", () => {
  const collect = () => {
    const events: unknown[] = [];
    return { events, parser: createSSEParser((e) => events.push(e)) };
  };
  it("parses whole frames", () => {
    const { events, parser } = collect();
    parser.push('data: {"type":"delta","text":"hi"}\n\ndata: {"type":"done"}\n\n');
    expect(events).toEqual([{ type: "delta", text: "hi" }, { type: "done" }]);
  });
  it("handles frames split at arbitrary byte boundaries", () => {
    const { events, parser } = collect();
    const payload = 'data: {"type":"delta","text":"héllo"}\n\ndata: {"type":"status","stage":"generating"}\n\n';
    for (let i = 0; i < payload.length; i += 3) parser.push(payload.slice(i, i + 3));
    expect(events).toHaveLength(2);
    expect((events[0] as { text: string }).text).toBe("héllo");
  });
  it("handles CRLF and ignores malformed / comment frames", () => {
    const { events, parser } = collect();
    parser.push(': keep-alive\n\ndata: {bad json}\n\r\ndata: {"type":"done"}\r\n\r\n');
    expect(events).toEqual([{ type: "done" }]);
  });
  it("flushes a trailing frame without terminator", () => {
    const { events, parser } = collect();
    parser.push('data: {"type":"done"}');
    expect(events).toHaveLength(0);
    parser.flush();
    expect(events).toHaveLength(1);
  });
});
