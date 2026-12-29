import { isExternalUrl } from "../features/opener.js";

interface AppWindow {
  webContents: {
    getURL(): string;
    setWindowOpenHandler(handler: (details: { url: string }) => { action: "deny" }): void;
  };
}

const isAppPage = (url: string, appUrl: string): boolean =>
  URL.canParse(appUrl) && new URL(url).origin === new URL(appUrl).origin;

/**
 * An app window never opens another window for a link: with no handler, Electron opens a bare one
 * on any address. A web page goes to the system browser and everything else is dropped. That
 * includes an address on the app's own origin, which is how a relative file path resolves against
 * the development server.
 */
export function setupWindowOpenPolicy(
  win: AppWindow,
  options: { openExternalUrl: (url: string) => void },
): void {
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalUrl(url) && !isAppPage(url, win.webContents.getURL())) {
      options.openExternalUrl(url);
    }
    return { action: "deny" };
  });
}
