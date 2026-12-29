import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parsePassthroughCliArgs,
  parsePassthroughCliArgsFromArgv,
  runPassthroughCli,
} from "./passthrough";

const originalDefaultApp = process.defaultApp;
const originalDesktopCli = process.env.PASEO_DESKTOP_CLI;

function setDefaultApp(value: boolean): void {
  Object.defineProperty(process, "defaultApp", {
    configurable: true,
    value,
  });
}

describe("passthrough CLI", () => {
  afterEach(() => {
    setDefaultApp(originalDefaultApp);
    if (originalDesktopCli === undefined) {
      delete process.env.PASEO_DESKTOP_CLI;
    } else {
      process.env.PASEO_DESKTOP_CLI = originalDesktopCli;
    }
  });

  it("returns null when no CLI args are provided", () => {
    expect(
      parsePassthroughCliArgs({
        argv: ["/Applications/Agent Duel.app/Contents/MacOS/Agent Duel"],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toBeNull();
  });

  it("ignores macOS GUI launch arguments", () => {
    expect(
      parsePassthroughCliArgs({
        argv: ["/Applications/Agent Duel.app/Contents/MacOS/Agent Duel", "-psn_0_12345"],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toBeNull();
  });

  it("opens the app when the Windows installer relaunches it after an update", () => {
    expect(
      parsePassthroughCliArgs({
        argv: ["C:\\Users\\me\\AppData\\Local\\Programs\\Agent Duel\\Agent Duel.exe", "--updated"],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toBeNull();
  });

  it("ignores --no-sandbox injected by Linux wrapper", () => {
    expect(
      parsePassthroughCliArgs({
        argv: ["/usr/bin/Agent Duel", "--no-sandbox", "status"],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toEqual(["status"]);
  });

  it("returns null when only --no-sandbox is present", () => {
    expect(
      parsePassthroughCliArgs({
        argv: ["/usr/bin/Agent Duel", "--no-sandbox"],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toBeNull();
  });

  it("ignores Linux desktop identity arguments injected by the Nix wrapper", () => {
    expect(
      parsePassthroughCliArgs({
        argv: [
          "/nix/store/electron/bin/electron",
          "/nix/store/paseo-desktop/share/paseo-desktop/electron-app",
          "--no-sandbox",
          "--class=paseo-desktop",
          "daemon",
          "status",
        ],
        isDefaultApp: true,
        forceCli: false,
      }),
    ).toEqual(["daemon", "status"]);
  });

  it.each([
    "--ozone-platform=wayland",
    "--ozone-platform-hint=auto",
    "--enable-features=UseOzonePlatform,WaylandWindowDecorations",
    "--disable-features=WaylandFractionalScaleV1",
    "--disable-gpu",
    "--use-gl=egl",
    "--enable-wayland-ime",
    "--wayland-text-input-version=3",
    "--password-store=basic",
    "--gtk-version=4",
    "--force-device-scale-factor=1.5",
    "--use-angle=gl",
  ])("opens the app when a Chromium switch %s is passed", (flag) => {
    expect(
      parsePassthroughCliArgs({
        argv: ["/usr/bin/Agent Duel", flag],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toBeNull();
  });

  it("keeps CLI args that follow Chromium switches", () => {
    expect(
      parsePassthroughCliArgs({
        argv: ["/usr/bin/Agent Duel", "--ozone-platform=wayland", "--enable-wayland-ime", "status"],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toEqual(["status"]);
  });

  it("opens the app for the Wayland launch command line", () => {
    expect(
      parsePassthroughCliArgs({
        argv: ["/usr/bin/agent-duel", "--ozone-platform=wayland"],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toBeNull();
  });

  it("does not filter CLI arguments after the command or --", () => {
    expect(
      parsePassthroughCliArgs({
        argv: ["/usr/bin/Agent Duel", "run", "--", "--disable-gpu causes a black screen"],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toEqual(["run", "--", "--disable-gpu causes a black screen"]);
    expect(
      parsePassthroughCliArgs({
        argv: ["/usr/bin/Agent Duel", "--ozone-platform=wayland", "run", "--use-gl=egl is broken"],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toEqual(["run", "--use-gl=egl is broken"]);
    expect(
      parsePassthroughCliArgs({
        argv: ["/usr/bin/Agent Duel", "--", "--disable-gpu"],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toEqual(["--", "--disable-gpu"]);
  });

  it("ignores Electron remote debugging switches", () => {
    expect(
      parsePassthroughCliArgs({
        argv: ["/usr/bin/Agent Duel", "--remote-debugging-port=9233"],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toBeNull();
  });

  it("preserves CLI flags for direct app invocations", () => {
    expect(
      parsePassthroughCliArgs({
        argv: ["/Applications/Agent Duel.app/Contents/MacOS/Agent Duel", "--version"],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toEqual(["--version"]);
  });

  it("passes --open-project through as a normal CLI arg", () => {
    expect(
      parsePassthroughCliArgs({
        argv: [
          "/Applications/Agent Duel.app/Contents/MacOS/Agent Duel",
          "--open-project",
          "/tmp/project",
        ],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toEqual(["--open-project", "/tmp/project"]);
  });

  it("forces CLI mode for shim launches even without args", () => {
    expect(
      parsePassthroughCliArgs({
        argv: ["/Applications/Agent Duel.app/Contents/MacOS/Agent Duel"],
        isDefaultApp: false,
        forceCli: true,
      }),
    ).toEqual([]);
  });

  it("parses terminal args for direct app CLI passthrough", () => {
    setDefaultApp(false);
    delete process.env.PASEO_DESKTOP_CLI;

    expect(
      parsePassthroughCliArgsFromArgv([
        "/Applications/Agent Duel.app/Contents/MacOS/Agent Duel",
        "daemon",
        "set-password",
      ]),
    ).toEqual(["daemon", "set-password"]);
  });

  it("runs passthrough CLI through the programmatic entrypoint", async () => {
    const runCli = vi.fn(async () => 7);

    await expect(runPassthroughCli(["daemon", "set-password"], { runCli })).resolves.toBe(7);

    expect(runCli).toHaveBeenCalledWith(["daemon", "set-password"]);
  });
});
