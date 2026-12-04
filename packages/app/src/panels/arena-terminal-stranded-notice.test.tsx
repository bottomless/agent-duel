/** @vitest-environment jsdom */
import { i18n as testI18n } from "@/i18n/i18next";
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ArenaTerminalStrandedNotice } from "./arena-terminal-stranded-notice";

vi.mock("react-native-unistyles", async () => import("../../test-stubs/react-native-unistyles"));
vi.mock("lucide-react-native", () => ({ Pause: () => null }));
vi.stubGlobal("React", React);

void testI18n;

afterEach(cleanup);

it("offers the workspace's terminal from a paused seat", () => {
  const openWorkspaceTerminal = vi.fn();
  render(<ArenaTerminalStrandedNotice side="a" onOpenWorkspaceTerminal={openWorkspaceTerminal} />);

  expect(screen.getByText("No battle in progress")).toBeTruthy();
  fireEvent.click(screen.getByText("Open workspace terminal"));
  expect(openWorkspaceTerminal).toHaveBeenCalledTimes(1);
});

it("shows only the pause where the pane cannot open a terminal", () => {
  render(<ArenaTerminalStrandedNotice side="b" />);

  expect(screen.getByText("No battle in progress")).toBeTruthy();
  expect(screen.queryByText("Open workspace terminal")).toBeNull();
});
