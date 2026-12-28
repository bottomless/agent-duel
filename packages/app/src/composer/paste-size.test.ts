import { describe, expect, it } from "vitest";
import { pastedCharsInMessage } from "./paste-size";

const paste = [
  "The parser drops the last token when the input ends without a newline.",
  "It should keep it and report the right end offset.",
  "Add a test for both cases.",
].join("\n");

describe("pastedCharsInMessage", () => {
  it("counts a paste that is still whole in the message", () => {
    expect(pastedCharsInMessage(`Please fix this:\n${paste}`, [paste])).toBe(paste.length);
  });

  it("counts nothing for a paste that was deleted, undone or typed over", () => {
    expect(pastedCharsInMessage("fix the parser please", [paste])).toBe(0);
    expect(pastedCharsInMessage("", [paste])).toBe(0);
  });

  it("counts the lines and sentences an edited paste still has", () => {
    const edited = paste.replace("Add a test for both cases.", "Skip tests.");
    const kept =
      "The parser drops the last token when the input ends without a newline.".length +
      "It should keep it and report the right end offset.".length;
    expect(pastedCharsInMessage(edited, [paste])).toBe(kept);
  });

  it("does not count short pieces that typed text can match by chance", () => {
    expect(pastedCharsInMessage("ok. yes.", ["ok. yes. " + "x".repeat(500)])).toBe(0);
  });

  it("keeps the largest of several pastes, and reads Windows line ends", () => {
    const windows = paste.replace(/\n/g, "\r\n");
    expect(pastedCharsInMessage(`${paste}\nand short paste`, ["short paste", windows])).toBe(
      paste.length,
    );
  });
});
