import { describe, expect, it } from "vitest";
import { ENGINE_STDERR_TAIL_CHARACTERS, stderrTailLines } from "./server-manager.js";

describe("engine stderr in a crash report", () => {
  it("keeps the last lines without colors or blank lines", () => {
    const stderr = [
      "starting",
      "",
      "\u001b[31mpanic: out of memory\u001b[39m",
      "  at alloc",
      "",
    ].join("\r\n");

    expect(stderrTailLines(stderr, false)).toEqual([
      "starting",
      "panic: out of memory",
      "  at alloc",
    ]);
  });

  it("drops the cut first line of a full tail and keeps the newest forty", () => {
    const lines = Array.from({ length: 60 }, (_, index) => `line ${index}`);
    const body = `\n${lines.join("\n")}`;
    // The tail starts inside a line the buffer cut.
    const tail = `${"x".repeat(ENGINE_STDERR_TAIL_CHARACTERS - body.length)}${body}`;

    const kept = stderrTailLines(tail, true);

    expect(kept).toHaveLength(40);
    expect(kept.at(-1)).toBe("line 59");
    expect(kept.at(0)).toBe("line 20");
  });

  it("keeps the first line of a full tail cut on a line break", () => {
    const first = "panic: out of memory";
    const tail = `\n${first}\n${"y".repeat(ENGINE_STDERR_TAIL_CHARACTERS - first.length - 2)}`;

    expect(stderrTailLines(tail, true)).toEqual([
      first,
      "y".repeat(tail.length - first.length - 2),
    ]);
  });

  it("keeps the first line of a stderr exactly as long as the cap, since nothing was cut", () => {
    const first = "panic: out of memory";
    const tail = `${first}\n${"z".repeat(ENGINE_STDERR_TAIL_CHARACTERS - first.length - 1)}`;

    expect(tail).toHaveLength(ENGINE_STDERR_TAIL_CHARACTERS);
    expect(stderrTailLines(tail, false).at(0)).toBe(first);
  });
});
