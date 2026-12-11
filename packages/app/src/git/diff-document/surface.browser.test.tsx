import React from "react";
import { render } from "@testing-library/react";
import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import { afterEach, expect, it, vi } from "vitest";
import { darkTheme } from "@/styles/theme";
import { createDiffPalette } from "./palette";
import { DiffSurface } from "./surface.web";
import type { DiffSurfaceProps } from "./types";
import { DiffDocumentWorkspaceCacheProvider } from "./workspace-cache";

// What sits on top of the canvases, none of it drawn here.
vi.mock("@/contexts/toast-context", () => ({ useToast: () => ({}) }));
vi.mock("@/review", () => ({ InlineReviewAddButton: () => null, InlineReviewThread: () => null }));
vi.mock("./document-file-header", () => ({ DocumentFileHeader: () => null }));
vi.mock("@/components/ui/context-menu", () => {
  const Children = ({ children }: { children?: React.ReactNode }) => children;
  const Nothing = () => null;
  return {
    ContextMenu: Children,
    ContextMenuTrigger: Children,
    ContextMenuContent: Nothing,
    ContextMenuItem: Nothing,
    ContextMenuSeparator: Nothing,
  };
});

const FILES: ParsedDiffFile[] = [
  {
    path: "src/example.ts",
    isNew: true,
    isDeleted: false,
    additions: 200,
    deletions: 0,
    hunks: [
      {
        oldStart: 0,
        oldCount: 0,
        newStart: 1,
        newCount: 200,
        lines: Array.from({ length: 200 }, (_, index) => ({
          type: "add" as const,
          content: `export const value${index} = ${index};`,
        })),
      },
    ],
  },
];
const wait = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const noop = () => {};
let cleanup = noop;
afterEach(() => cleanup());

const PROPS: DiffSurfaceProps = {
  files: FILES,
  mode: { kind: "commit" },
  displayPreferences: { layout: "unified", wrapLines: false, codeFontSize: 12, monoFontFamily: "" },
  palette: createDiffPalette(darkTheme),
  headerTypography: { family: "sans-serif", size: 14, statSize: 12 },
  collapsedFilePaths: new Set(),
  onToggleFile: noop,
  selectedPath: null,
  onSelectPath: noop,
};

// A canvas nothing has drawn on keeps the browser's default 300x150.
const pixels = (root: HTMLElement) =>
  [...root.querySelectorAll("canvas")]
    .map((canvas) => canvas.width * canvas.height)
    .filter((count) => count !== 300 * 150);

function isBlank(canvas: HTMLCanvasElement) {
  const { data } = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
  return data.every((value) => value === 0);
}

it("frees its canvases while hidden and repaints them in the frame that shows it again", async () => {
  const view = render(
    <DiffDocumentWorkspaceCacheProvider>
      <div data-testid="pane">
        <DiffSurface {...PROPS} />
      </div>
    </DiffDocumentWorkspaceCacheProvider>,
  );
  cleanup = () => view.unmount();
  const pane = view.getByTestId("pane");
  pane.style.cssText = "width:800px;height:500px;display:flex";
  await wait(1_000);
  const shown = pixels(pane);
  expect(Math.max(...shown)).toBeGreaterThan(800 * 500);

  pane.style.display = "none";
  await wait(10_500);
  expect(pixels(pane).every((count) => count === 0)).toBe(true);

  pane.style.display = "flex";
  await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
  expect(pixels(pane).filter((count) => count > 0)).toEqual(shown);
  expect(isBlank(pane.querySelector("canvas")!)).toBe(false);
}, 30_000);
