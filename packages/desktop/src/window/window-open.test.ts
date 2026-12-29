import { describe, expect, it } from "vitest";

import { setupWindowOpenPolicy } from "./window-open";

function openFrom(appUrl: string, url: string) {
  const opened: string[] = [];
  let handler: ((details: { url: string }) => { action: string }) | undefined;
  setupWindowOpenPolicy(
    {
      webContents: {
        getURL: () => appUrl,
        setWindowOpenHandler: (next) => {
          handler = next;
        },
      },
    },
    { openExternalUrl: (external) => opened.push(external) },
  );
  return { result: handler?.({ url }), opened };
}

const PACKAGED = "paseo://app/h/srv/workspace/wks";
const DEVELOPMENT = "http://localhost:8081/h/srv/workspace/wks";

describe("app window open requests", () => {
  it.each([
    [PACKAGED, "https://example.com/docs"],
    [DEVELOPMENT, "https://example.com/docs"],
    [DEVELOPMENT, "http://localhost:3000/"],
  ])("from %s sends %s to the system browser", (appUrl, url) => {
    expect(openFrom(appUrl, url)).toEqual({ result: { action: "deny" }, opened: [url] });
  });

  it.each([
    [PACKAGED, "paseo://app/h/srv/workspace/guide.md"],
    [PACKAGED, "file:///Users/test/project/guide.md"],
    [PACKAGED, "about:blank"],
    [PACKAGED, "javascript:alert(1)"],
    [DEVELOPMENT, "http://localhost:8081/h/srv/workspace/guide.md"],
  ])("from %s drops %s", (appUrl, url) => {
    expect(openFrom(appUrl, url)).toEqual({ result: { action: "deny" }, opened: [] });
  });
});
