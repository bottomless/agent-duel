/**
 * @vitest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AssistantFileLinkResolverProvider } from "@/assistant-file-links";
import { MarkdownRenderer } from "./renderer";

const MIDDLE = 1;
const RIGHT = 2;
const client = { getDirectorySuggestions: async () => ({ entries: [], error: null }) };

afterEach(cleanup);

async function renderLinks(text: string) {
  const onOpenWorkspaceFile = vi.fn();
  const onOpenExternalUrl = vi.fn(() => true);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AssistantFileLinkResolverProvider
        client={client}
        serverId="server-1"
        workspaceRoot="/Users/test/project"
        onOpenWorkspaceFile={onOpenWorkspaceFile}
        onOpenExternalUrl={onOpenExternalUrl}
      >
        <MarkdownRenderer text={text} />
      </AssistantFileLinkResolverProvider>
    </QueryClientProvider>,
  );
  const link = await screen.findByRole("link");
  /** Whether the browser still acts on the click itself, which opens a window. */
  const auxClick = (button: number) =>
    fireEvent(link, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button }));
  return { auxClick, link, onOpenWorkspaceFile, onOpenExternalUrl };
}

it("opens a file link on middle-click the way a click does", async () => {
  const view = await renderLinks("See [the source](/Users/test/project/src/index.ts:2).");

  fireEvent.click(view.link);
  expect(view.auxClick(MIDDLE)).toBe(false);

  await vi.waitFor(() => expect(view.onOpenWorkspaceFile).toHaveBeenCalledTimes(2));
  const [click, middleClick] = view.onOpenWorkspaceFile.mock.calls;
  expect(middleClick).toEqual(click);
});

it("opens a web link on middle-click where a click opens it", async () => {
  const view = await renderLinks("See [the site](https://example.com/docs).");

  expect(view.auxClick(MIDDLE)).toBe(false);

  await vi.waitFor(() =>
    expect(view.onOpenExternalUrl.mock.calls).toEqual([["https://example.com/docs"]]),
  );
});

it("leaves a right-click to the context menu", async () => {
  const view = await renderLinks("See [the source](/Users/test/project/src/index.ts:2).");

  expect(view.auxClick(RIGHT)).toBe(true);
  expect(view.onOpenWorkspaceFile).not.toHaveBeenCalled();
});
