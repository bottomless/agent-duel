import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerDaemonManager } from "../daemon/daemon-manager";
import { attachmentWindowClosed, attachmentWindowLoading } from "./attachments";

type Invoke = (
  event: { sender: { id: number } },
  command: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

const electron = vi.hoisted(() => ({ home: "", handle: vi.fn() }));
const cleanup = vi.hoisted(() => ({ onceListed: async () => {}, locked: "" }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    unlinkSync: (file: string) => {
      if (file.endsWith(cleanup.locked || "\0")) throw new Error("locked");
      actual.unlinkSync(file);
    },
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readdir: async (dirPath: string) => {
      const entries = await actual.readdir(dirPath, { withFileTypes: true });
      await cleanup.onceListed();
      return entries;
    },
  };
});

vi.mock("electron", () => ({
  app: { getPath: () => electron.home, getVersion: () => "1.2.3", isPackaged: true },
  ipcMain: { handle: electron.handle },
  powerMonitor: { getSystemIdleTime: () => 0 },
}));

vi.mock("electron-log/main", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

vi.mock("@getpaseo/server/daemon-control", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolvePaseoHome: () => electron.home,
}));

vi.mock("../settings/desktop-settings-electron.js", () => ({
  getDesktopSettingsStore: () => ({}),
}));

describe("images of several windows in the one attachments folder", () => {
  let invoke: Invoke;

  beforeEach(() => {
    electron.home = mkdtempSync(path.join(tmpdir(), "desktop-attachments-windows-"));
    electron.handle.mockClear();
    registerDaemonManager();
    invoke = electron.handle.mock.calls[0][1] as Invoke;
  });

  afterEach(() => {
    cleanup.onceListed = async () => {};
    cleanup.locked = "";
    for (const windowId of [1, 2, 3]) attachmentWindowClosed(windowId);
    rmSync(electron.home, { recursive: true, force: true });
  });

  const call = (windowId: number, command: string, args: Record<string, unknown>) =>
    invoke({ sender: { id: windowId } }, command, args);
  const addImage = (windowId: number, attachmentId: string) =>
    call(windowId, "write_attachment_bytes", {
      attachmentId,
      bytes: new Uint8Array([1]),
      extension: ".png",
    });
  const pathOf = (attachmentId: string) =>
    path.join(electron.home, "desktop-attachments", `${attachmentId}.png`);
  const readImage = (windowId: number, attachmentId: string) =>
    call(windowId, "read_file_base64", { path: pathOf(attachmentId) });
  const removeImage = (windowId: number, attachmentId: string) =>
    call(windowId, "delete_attachment_file", { path: pathOf(attachmentId) });
  /** What a window sends when it has loaded and after its drafts change. */
  const cleanUp = (windowId: number, ownImages: string[]) =>
    call(windowId, "garbage_collect_attachment_files", { referencedIds: ownImages });
  const images = () =>
    readdirSync(path.join(electron.home, "desktop-attachments"))
      .map((file) => path.parse(file).name)
      .sort();
  const openWindows = async (...windowIds: number[]) => {
    for (const windowId of windowIds) {
      attachmentWindowLoading(windowId);
      await cleanUp(windowId, []);
    }
  };

  it("keeps an image waiting in one window when another window cleans up", async () => {
    await openWindows(1, 2);
    await addImage(1, "waiting");
    await cleanUp(1, ["waiting"]);
    await addImage(2, "other");
    await cleanUp(2, ["other"]);
    await cleanUp(2, []);

    expect(images()).toEqual(["waiting"]);
  });

  it("deletes an image nothing uses when one window is open", async () => {
    await openWindows(1);
    await addImage(1, "waiting");
    await addImage(1, "unused");
    await cleanUp(1, ["waiting"]);
    expect(images()).toEqual(["waiting"]);

    await removeImage(1, "waiting");
    expect(images()).toEqual([]);
  });

  it("deletes the other images when one can't be deleted", async () => {
    await openWindows(1);
    for (const image of ["a", "b", "c"]) await addImage(1, image);
    cleanup.locked = "b.png";

    await expect(cleanUp(1, [])).rejects.toThrow("locked");
    expect(images()).toEqual(["b"]);

    cleanup.locked = "";
    expect(await cleanUp(1, [])).toBe(1);
    expect(images()).toEqual([]);
  });

  it("deletes an image only when the last of three windows stops using it", async () => {
    await openWindows(1, 2, 3);
    await addImage(1, "shared");
    await cleanUp(1, ["shared"]);
    await cleanUp(3, ["shared"]);
    await cleanUp(1, []);
    await cleanUp(2, []);
    expect(images()).toEqual(["shared"]);

    await cleanUp(3, []);
    expect(images()).toEqual([]);
  });

  it.each([
    ["write_attachment_bytes", { bytes: new Uint8Array([1]) }],
    ["write_attachment_base64", { base64: "AQ==" }],
    ["copy_attachment_file", { sourcePath: __filename }],
  ])("keeps an image %s saved just before another window cleans up", async (command, source) => {
    await openWindows(1, 2);
    await call(1, command, { attachmentId: "saved", extension: ".png", ...source });
    await cleanUp(2, []);

    expect(images()).toEqual(["saved"]);
  });

  it("doesn't fail when another window's cleanup deleted the same file first", async () => {
    await openWindows(1, 2);
    await addImage(1, "unused");
    attachmentWindowLoading(3);
    await cleanUp(1, []);
    cleanup.onceListed = async () => {
      cleanup.onceListed = async () => {};
      await cleanUp(2, []);
    };
    await cleanUp(3, []);

    expect(images()).toEqual([]);
  });

  it("keeps an image saved again while another window's cleanup is running", async () => {
    await openWindows(1);
    await addImage(1, "preview");
    attachmentWindowLoading(2);
    await cleanUp(1, []);
    expect(images()).toEqual(["preview"]);

    // Nothing uses the old preview when this starts, and then window 1 makes the same one.
    cleanup.onceListed = async () => void (await addImage(1, "preview"));
    await cleanUp(2, []);
    expect(images()).toEqual(["preview"]);
  });

  it("keeps the images of a window that closes while its own cleanup is running", async () => {
    await openWindows(1);
    await addImage(1, "waiting");

    cleanup.onceListed = async () => attachmentWindowClosed(1);
    await cleanUp(1, ["waiting"]);

    expect(images()).toEqual(["waiting"]);
  });

  it("keeps an image another window has just read", async () => {
    await openWindows(1, 2);
    await addImage(1, "shown");
    await cleanUp(1, ["shown"]);
    await readImage(2, "shown");
    await cleanUp(1, []);

    expect(images()).toEqual(["shown"]);
  });

  it("waits for a window that opens or reloads to say what it uses", async () => {
    await openWindows(1, 2);
    await addImage(2, "draft");

    // Window 1 loads a draft with an image that so far only window 2 had.
    attachmentWindowLoading(1);
    await cleanUp(2, []);
    expect(images()).toEqual(["draft"]);
    await cleanUp(1, ["draft"]);
    await cleanUp(2, []);
    expect(images()).toEqual(["draft"]);

    // Closed, and opened again with the draft it had before another window cleaned up.
    attachmentWindowClosed(1);
    attachmentWindowLoading(3);
    await cleanUp(2, []);
    await cleanUp(3, ["draft"]);
    await cleanUp(2, []);
    expect(images()).toEqual(["draft"]);
  });

  it("deletes a closed window's images at the next cleanup", async () => {
    await openWindows(1, 2);
    await addImage(1, "draft");
    await cleanUp(1, ["draft"]);
    // One that never loaded doesn't hold up the others either once it is closed.
    attachmentWindowLoading(3);
    attachmentWindowClosed(1);
    attachmentWindowClosed(3);
    await cleanUp(2, []);

    expect(images()).toEqual([]);
  });

  it("keeps an image removed in one window while another still has it in its message box", async () => {
    await openWindows(1, 2);
    await addImage(1, "same-chat");
    await cleanUp(1, ["same-chat"]);
    await cleanUp(2, ["same-chat"]);

    await removeImage(2, "same-chat");
    await cleanUp(2, []);
    expect(images()).toEqual(["same-chat"]);

    await removeImage(1, "same-chat");
    expect(images()).toEqual([]);
  });
});
