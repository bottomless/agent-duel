import { describe, expect, it } from "vitest";
import { isArenaSessionCommand } from "./session-command";

describe("isArenaSessionCommand", () => {
  it.each([
    "/compact",
    "/summarize",
    " /compact now ",
    "/goal pause",
    "/goal  Clear ",
    '/goal "clear"',
    "/goal “ pause ”",
  ])("%s is sent to no model", (text) => {
    expect(isArenaSessionCommand(text)).toBe(true);
  });

  it.each([
    "/goal pause the deploy job",
    '/goal "clear the cache"',
    "/goal",
    "/goal resume",
    "/compactor",
    "/review",
    "run /compact",
  ])("%s is a message", (text) => {
    expect(isArenaSessionCommand(text)).toBe(false);
  });
});
