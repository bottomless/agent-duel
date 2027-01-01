import type { DesktopSettingsStore } from "./desktop-settings.js";

/** `windowId` is the web contents id of the window that asks. */
export type DesktopCommandHandler = (args?: Record<string, unknown>, windowId?: number) => unknown;

export function createDesktopSettingsCommandHandlers({
  settingsStore,
}: {
  settingsStore: DesktopSettingsStore;
}): Record<string, DesktopCommandHandler> {
  return {
    get_desktop_settings: () => settingsStore.get(),
    patch_desktop_settings: (args) => settingsStore.patch(args),
    migrate_legacy_desktop_settings: (args) => settingsStore.migrateLegacyRendererSettings(args),
  };
}
