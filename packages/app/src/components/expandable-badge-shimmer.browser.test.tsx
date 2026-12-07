import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExpandableBadge } from "@/components/message";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function renderBadge(isLoading: boolean) {
  act(() =>
    root.render(
      <ExpandableBadge
        testID="shell-row"
        label="Shell"
        secondaryLabel="sleep 120"
        isExpanded={false}
        isLoading={isLoading}
      />,
    ),
  );
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe("ExpandableBadge shimmer", () => {
  it("shows a running row's text once while it shimmers", () => {
    renderBadge(true);

    const shimmer = container.querySelector<HTMLElement>('[data-paseo-shimmer-text="sleep 120"]');
    expect(shimmer).not.toBeNull();
    // The overlay still paints the text the shimmer runs across.
    expect(getComputedStyle(shimmer!, "::before").content).toBe('"sleep 120"');
    expect(shimmer!.closest('[aria-hidden="true"]')).not.toBeNull();

    expect(occurrences(container.innerText, "Shell")).toBe(1);
    expect(occurrences(container.innerText, "sleep 120")).toBe(1);
    expect(occurrences(container.textContent ?? "", "sleep 120")).toBe(1);
  });

  it("keeps the row once after it finishes", () => {
    renderBadge(true);
    renderBadge(false);

    expect(container.querySelector("[data-paseo-shimmer-text]")).toBeNull();
    expect(occurrences(container.innerText, "Shell")).toBe(1);
    expect(occurrences(container.innerText, "sleep 120")).toBe(1);
  });
});
