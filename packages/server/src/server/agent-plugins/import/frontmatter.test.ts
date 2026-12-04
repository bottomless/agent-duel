import { describe, expect, it } from "vitest";

import { repairFrontmatter } from "./frontmatter.js";

describe("repairFrontmatter", () => {
  it("quotes an unquoted value with a colon in it", () => {
    expect(
      repairFrontmatter("---\nname: hunter\ndescription: Use when: it fails\n---\nBody\n"),
    ).toBe('---\nname: hunter\ndescription: "Use when: it fails"\n---\nBody\n');
  });

  it("quotes a value that starts like a list but is not one", () => {
    expect(repairFrontmatter("---\nargument-hint: [system] [--source <path>]\n---\n")).toBe(
      '---\nargument-hint: "[system] [--source <path>]"\n---\n',
    );
  });

  it("leaves valid frontmatter, quoted values and the body alone", () => {
    expect(
      repairFrontmatter(
        "---\nname: hunter\nurl: https://example.com # docs\ntools: [Read, Grep]\nsummary: 'Use when: it fails'\ndescription: >-\n  Use when: it fails\n---\nNote: body\n",
      ),
    ).toBeNull();
    // Its first line fails on its own, but the block is valid YAML.
    expect(repairFrontmatter("---\nname: hunter\ntools: [Read,\n  Grep]\n---\n")).toBeNull();
    expect(repairFrontmatter("No frontmatter: here\n")).toBeNull();
    expect(repairFrontmatter("---\n---\nBody\n")).toBeNull();
  });

  it("keeps an inline comment out of the quotes and Windows line ends in place", () => {
    expect(repairFrontmatter("---\r\ndescription: Use when: it fails # why\r\n---\r\n")).toBe(
      '---\r\ndescription: "Use when: it fails"\r\n---\r\n',
    );
  });
});
