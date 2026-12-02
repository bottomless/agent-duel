/**
 * @vitest-environment jsdom
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopPanelPresentation } from "@/components/desktop-sidebar-layout";

const { presentation } = vi.hoisted(() => ({
  presentation: { agentList: "inline" as DesktopPanelPresentation },
}));

vi.mock("react-native-unistyles", () => ({
  StyleSheet: {
    create: (factory: unknown) =>
      typeof factory === "function"
        ? (factory as (theme: unknown) => unknown)({
            spacing: { 2: 8 },
            iconSize: { md: 18 },
            borderRadius: { full: 999 },
            colors: {},
          })
        : factory,
  },
  withUnistyles: <T,>(component: T) => component,
}));

vi.mock("lucide-react-native", () => ({
  PanelLeft: () => React.createElement("span", { "data-icon": "PanelLeft" }),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("./header-toggle-button", () => ({
  headerIconSlotStyle: { slot: {} },
  HeaderToggleButton: ({
    onPress,
    testID,
    accessibilityLabel,
  }: {
    onPress: () => void;
    testID: string;
    accessibilityLabel: string;
  }) =>
    React.createElement(
      "button",
      { type: "button", "data-testid": testID, onClick: onPress },
      accessibilityLabel,
    ),
}));

vi.mock("@/components/ui/icon-button-chrome", () => ({
  extraMutedIconColorMapping: () => ({}),
  mutedIconColorMapping: () => ({}),
  iconButtonChromeGlyphSize: () => 18,
}));

vi.mock("@/components/use-desktop-panel-presentation", () => ({
  useDesktopPanelPresentation: () => presentation,
}));

import { usePanelStore } from "@/stores/panel-store";
import { WindowSidebarMenuToggle } from "./sidebar-menu-toggle";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

let root: Root;
let container: HTMLDivElement;

function renderToggle() {
  act(() => {
    root.render(<WindowSidebarMenuToggle />);
  });
  return container.querySelector<HTMLButtonElement>('[data-testid="menu-button"]')!;
}

describe("WindowSidebarMenuToggle", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    usePanelStore.setState((state) => ({
      desktop: { ...state.desktop, agentListOpen: true },
      mobilePanel: { target: "agent", revision: state.mobilePanel.revision },
    }));
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("closes the docked list", () => {
    presentation.agentList = "inline";
    const button = renderToggle();
    expect(button.textContent).toBe("shell.menu.close");

    act(() => button.click());

    expect(usePanelStore.getState().desktop.agentListOpen).toBe(false);
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent");
    expect(button.textContent).toBe("shell.menu.open");
  });

  // A battle's panes make a wide window float the list; the window toggle must open that one.
  it("opens and closes the list floating in a wide window", () => {
    presentation.agentList = "overlay";
    const button = renderToggle();
    expect(button.textContent).toBe("shell.menu.open");

    act(() => button.click());

    expect(usePanelStore.getState().mobilePanel.target).toBe("agent-list");
    expect(usePanelStore.getState().desktop.agentListOpen).toBe(true);
    expect(button.textContent).toBe("shell.menu.close");

    act(() => button.click());

    expect(usePanelStore.getState().mobilePanel.target).toBe("agent");
  });
});
