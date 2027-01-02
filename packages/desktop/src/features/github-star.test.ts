import { expect, it, vi } from "vitest";
import { createGitHubStar } from "./github-star.js";

function response(login = "alice", starred = false, scope = "gist, repo") {
  return (
    "HTTP/2.0 200 OK\r\nX-OAuth-Scopes: " +
    scope +
    "\r\n\r\n" +
    JSON.stringify({ data: { viewer: { login }, repository: { viewerHasStarred: starred } } })
  );
}

it("only writes after the click, to Agent Duel, after rechecking the account", async () => {
  const run = vi.fn(async (_args: string[]) => response());
  const star = createGitHubStar(run);
  expect(await star.check()).toBe("alice");
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0][0]).toContain("graphql");
  expect(await star.add("alice")).toBe(true);
  expect(run.mock.calls[1]).toEqual(run.mock.calls[0]);
  expect(run.mock.calls[2][0]).toEqual(["--method", "PUT", "user/starred/bottomless/agent-duel"]);
});

it.each([
  response("alice", true),
  response("alice", false, "read:user"),
  "bad response",
  response().replace("false", "null"),
])("skips unavailable or ineligible accounts %#", async (output) => {
  const run = vi.fn(async () => output);
  expect(await createGitHubStar(run).check()).toBeNull();
  expect(run).toHaveBeenCalledTimes(1);
});

it("fails closed on CLI errors and changed accounts", async () => {
  const run = vi
    .fn(async () => response("bob", false, "public_repo"))
    .mockRejectedValueOnce(new Error("offline"));
  const star = createGitHubStar(run);
  expect(await star.check()).toBeNull();
  expect(await star.add("alice")).toBe(false);
  expect(run).toHaveBeenCalledTimes(2);
  expect(await star.check()).toBe("bob");
});
it("does not report a failed write as a star", async () => {
  const run = vi
    .fn(async () => response())
    .mockResolvedValueOnce(response())
    .mockRejectedValueOnce(new Error("denied"));
  expect(await createGitHubStar(run).add("alice")).toBe(false);
  expect(run).toHaveBeenCalledTimes(2);
});
