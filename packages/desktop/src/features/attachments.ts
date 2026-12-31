import { unlinkSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolvePaseoHome } from "@getpaseo/server/daemon-control";

const ATTACHMENTS_DIRNAME = "desktop-attachments";
const ATTACHMENT_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const EXTENSION_PATTERN = /^\.[A-Za-z0-9]{1,16}$/;

interface AttachmentFileResult {
  path: string;
  byteSize: number;
}

/**
 * The images each open window uses. All windows share one folder and a window knows only its own
 * images, so a file goes once no window uses it. A window's own list is what it last reported, and
 * the images it has saved or read since then.
 */
const windows = new Map<number | undefined, { reported: boolean; ids: Set<string> }>();

/** A window that opens or reloads. Nothing is deleted until it has reported what it uses. */
export function attachmentWindowLoading(windowId: number): void {
  windows.set(windowId, { reported: false, ids: new Set() });
}

export function attachmentWindowClosed(windowId: number): void {
  windows.delete(windowId);
}

function isAttachmentInUse(attachmentId: string): boolean {
  return [...windows.values()].some((window) => !window.reported || window.ids.has(attachmentId));
}

function attachmentsDirPath(): string {
  return path.join(resolvePaseoHome(process.env), ATTACHMENTS_DIRNAME);
}

async function ensureAttachmentsDir(): Promise<string> {
  const dirPath = attachmentsDirPath();
  await mkdir(dirPath, { recursive: true });
  return dirPath;
}

function normalizeAttachmentId(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("Attachment id is required.");
  }
  const normalized = value.trim();
  if (!ATTACHMENT_ID_PATTERN.test(normalized)) {
    throw new Error(`Invalid attachment id: ${value}`);
  }
  return normalized;
}

function normalizeExtension(value: unknown): string {
  if (value == null || value === "") {
    return ".bin";
  }
  if (typeof value !== "string") {
    throw new Error("Attachment extension must be a string.");
  }
  const normalized = value.trim().toLowerCase();
  const extension = normalized.startsWith(".") ? normalized : `.${normalized}`;
  if (!EXTENSION_PATTERN.test(extension)) {
    throw new Error(`Invalid attachment extension: ${value}`);
  }
  return extension;
}

async function buildManagedAttachmentPath(
  input: { attachmentId?: unknown; extension?: unknown },
  windowId: number | undefined,
): Promise<string> {
  const dirPath = await ensureAttachmentsDir();
  const attachmentId = normalizeAttachmentId(input.attachmentId);
  const extension = normalizeExtension(input.extension);
  windows.get(windowId)?.ids.add(attachmentId);
  return path.join(dirPath, `${attachmentId}${extension}`);
}

function resolveManagedAttachmentPath(inputPath: unknown): string {
  if (typeof inputPath !== "string" || inputPath.trim().length === 0) {
    throw new Error("Attachment path is required.");
  }
  const resolvedDir = `${path.resolve(attachmentsDirPath())}${path.sep}`;
  const resolvedPath = path.resolve(inputPath.trim());
  if (!resolvedPath.startsWith(resolvedDir)) {
    throw new Error("Attachment path must stay within desktop-managed storage.");
  }
  return resolvedPath;
}

export async function writeAttachmentBase64(
  input: { attachmentId?: unknown; base64?: unknown; extension?: unknown },
  windowId?: number,
): Promise<AttachmentFileResult> {
  const base64 = typeof input.base64 === "string" ? input.base64.trim() : "";
  if (base64.length === 0) {
    throw new Error("Attachment base64 payload is required.");
  }

  const targetPath = await buildManagedAttachmentPath(input, windowId);
  await writeFile(targetPath, Buffer.from(base64, "base64"));
  const fileInfo = await stat(targetPath);
  return {
    path: targetPath,
    byteSize: fileInfo.size,
  };
}

function normalizeBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (Array.isArray(value)) {
    return Uint8Array.from(value);
  }
  throw new Error("Attachment byte payload is required.");
}

export async function writeAttachmentBytes(
  input: { attachmentId?: unknown; bytes?: unknown; extension?: unknown },
  windowId?: number,
): Promise<AttachmentFileResult> {
  const bytes = normalizeBytes(input.bytes);
  const targetPath = await buildManagedAttachmentPath(input, windowId);
  await writeFile(targetPath, bytes);
  const fileInfo = await stat(targetPath);
  return {
    path: targetPath,
    byteSize: fileInfo.size,
  };
}

export async function copyAttachmentFileToManagedStorage(
  input: { attachmentId?: unknown; sourcePath?: unknown; extension?: unknown },
  windowId?: number,
): Promise<AttachmentFileResult> {
  if (typeof input.sourcePath !== "string" || input.sourcePath.trim().length === 0) {
    throw new Error("Attachment source path is required.");
  }

  const sourcePath = path.resolve(input.sourcePath.trim());
  const targetPath = await buildManagedAttachmentPath(input, windowId);

  if (sourcePath !== targetPath) {
    await copyFile(sourcePath, targetPath);
  }

  const fileInfo = await stat(targetPath);
  return {
    path: targetPath,
    byteSize: fileInfo.size,
  };
}

export async function readManagedFileBase64(
  input: { path?: unknown },
  windowId?: number,
): Promise<string> {
  const filePath = resolveManagedAttachmentPath(input.path);
  windows.get(windowId)?.ids.add(path.parse(filePath).name);
  const bytes = await readFile(filePath);
  return bytes.toString("base64");
}

export async function deleteManagedAttachmentFile(
  input: { path?: unknown },
  windowId?: number,
): Promise<boolean> {
  const filePath = resolveManagedAttachmentPath(input.path);
  const attachmentId = path.parse(filePath).name;
  windows.get(windowId)?.ids.delete(attachmentId);
  // The same chat can be open in another window, with this image in its message box too.
  if (!isAttachmentInUse(attachmentId)) await rm(filePath, { force: true });
  return true;
}

/** `referencedIds` are the images the calling window uses, not those of the other windows. */
export async function garbageCollectManagedAttachmentFiles(
  input: { referencedIds?: unknown },
  windowId?: number,
): Promise<number> {
  const referencedIds = Array.isArray(input.referencedIds)
    ? new Set(
        input.referencedIds
          .filter((value): value is string => typeof value === "string")
          .map((value) => value.trim())
          .filter((value) => ATTACHMENT_ID_PATTERN.test(value)),
      )
    : new Set<string>();
  windows.set(windowId, { reported: true, ids: referencedIds });

  const dirPath = await ensureAttachmentsDir();
  const entries = await readdir(dirPath, { withFileTypes: true });
  // Checked and deleted in one go: with an await in between, a window could save or read a file
  // that is about to be deleted.
  const toDelete = entries.filter((entry) => {
    const { name } = path.parse(entry.name);
    // Its own list too, for a window that closed while the folder was read.
    return entry.isFile() && !referencedIds.has(name) && !isAttachmentInUse(name);
  });
  await Promise.all(
    // Async only so that a file that can't be deleted doesn't keep the others from being deleted.
    toDelete.map(async (entry) => {
      const filePath = path.join(dirPath, entry.name);
      try {
        // Not rmSync, which can't delete a read-only file on Windows.
        unlinkSync(filePath);
      } catch (error) {
        // Another window can have removed it just now.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }),
  );

  return toDelete.length;
}
