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

    expect(stderrTailLines(stderr)).toEqual(["starting", "panic: out of memory", "  at alloc"]);
  });

  it("drops the cut first line of a full tail and keeps the newest forty", () => {
    const lines = Array.from({ length: 60 }, (_, index) => `line ${index}`);
    const body = `\n${lines.join("\n")}`;
    // The tail starts inside a line the buffer cut.
    const tail = `${"x".repeat(ENGINE_STDERR_TAIL_CHARACTERS - body.length)}${body}`;

    const kept = stderrTailLines(tail);

    expect(kept).toHaveLength(40);
    expect(kept.at(-1)).toBe("line 59");
    expect(kept.at(0)).toBe("line 20");
  });
});
