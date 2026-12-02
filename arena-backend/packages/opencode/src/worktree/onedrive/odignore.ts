import { mkdir, readFile, rm, writeFile } from "fs/promises"
import path from "path"
import { randomUUID } from "crypto"
import { renameRetrying } from "@/util/rename-retry"

/**
 * OneDrive's own exclusion file, `%LOCALAPPDATA%\Microsoft\OneDrive\settings\<account>\odignore.txt`.
 *
 * Undocumented. OneDrive 26.212's `SyncEngine.dll` reads sections headed
 * `# OneDrive-ODIgnore: <files|folders|both>`; the Settings UI writes its file-type exclusions
 * there as `*.ext` under `files`. Tested on a personal account (2026-12-02): a plain folder name
 * under `folders` excludes every folder created with that name afterwards, at any depth; `|name|`
 * does not. OneDrive reads the file only at start and never rewrote it across restarts.
 *
 * Because nothing documents it, every edit keeps the user's lines byte for byte and the result is
 * verified on a real folder before Agent Duel relies on it (`exclusion.ts`).
 */
export const ODIGNORE_FILENAME = "odignore.txt"

const HEADER = /^#\s*OneDrive-ODIgnore:\s*(\S+)\s*$/i
const FOLDERS = "folders"

type Parsed = {
  readonly bom: boolean
  readonly eol: string
  readonly lines: string[]
  readonly endsWithEol: boolean
}

function parse(text: string): Parsed {
  const bom = text.startsWith("﻿")
  const body = bom ? text.slice(1) : text
  const eol = body.includes("\r\n") || !body.includes("\n") ? "\r\n" : "\n"
  const endsWithEol = body.length === 0 || body.endsWith("\n")
  const lines = body.split(/\r?\n/)
  if (endsWithEol) lines.pop()
  return { bom, eol, lines, endsWithEol }
}

function format(parsed: Parsed, lines: readonly string[]) {
  if (lines.length === 0) return parsed.bom ? "﻿" : ""
  return `${parsed.bom ? "﻿" : ""}${lines.join(parsed.eol)}${parsed.eol}`
}

/** The `[start, end)` line ranges of every `folders` section's entries. */
function folderSections(lines: readonly string[]) {
  const sections: Array<{ header: number; start: number; end: number }> = []
  let current: { header: number; start: number } | undefined
  lines.forEach((line, index) => {
    const header = HEADER.exec(line.trim())
    if (!header) return
    if (current) sections.push({ ...current, end: index })
    current = header[1]!.toLowerCase() === FOLDERS ? { header: index, start: index + 1 } : undefined
  })
  if (current) sections.push({ ...current, end: lines.length })
  return sections
}

const sameName = (line: string, name: string) => line.trim().toLowerCase() === name.toLowerCase()

/** Whether `text` already excludes folders called `name`. */
export function hasFolderRule(text: string, name: string) {
  const { lines } = parse(text)
  return folderSections(lines).some((section) =>
    lines.slice(section.start, section.end).some((line) => sameName(line, name)),
  )
}

/**
 * `text` with folders called `name` excluded. Appended to the last `folders` section when there is
 * one, else as a new section at the end; every other line stays as it was.
 */
export function addFolderRule(text: string, name: string): { text: string; changed: boolean } {
  if (hasFolderRule(text, name)) return { text, changed: false }
  const parsed = parse(text)
  const lines = [...parsed.lines]
  const section = folderSections(lines).at(-1)
  if (section) {
    // After the section's last entry, so blank lines that close it stay after it.
    let at = section.end
    while (at > section.start && lines[at - 1]!.trim() === "") at--
    lines.splice(at, 0, name)
  } else {
    lines.push(`# OneDrive-ODIgnore: ${FOLDERS}`, name)
  }
  return { text: format(parsed, lines), changed: true }
}

/**
 * `text` without the rule for `name`. A `folders` header left with no entries goes too, since
 * `addFolderRule` may have written it; a header with anything under it stays.
 */
export function removeFolderRule(text: string, name: string): { text: string; changed: boolean } {
  if (!hasFolderRule(text, name)) return { text, changed: false }
  const parsed = parse(text)
  const lines = [...parsed.lines]
  for (const section of folderSections(lines).reverse()) {
    for (let index = section.end - 1; index >= section.start; index--) {
      if (sameName(lines[index]!, name)) lines.splice(index, 1)
    }
  }
  for (const section of folderSections(lines).reverse()) {
    if (lines.slice(section.start, section.end).every((line) => line.trim() === "")) {
      lines.splice(section.header, section.end - section.header)
    }
  }
  return { text: format(parsed, lines), changed: true }
}

async function readOptional(file: string) {
  return readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
}

/** Replace `file` whole, so OneDrive starting meanwhile never reads half of it. */
async function replace(file: string, text: string) {
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, text, "utf8")
  try {
    await renameRetrying(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

export type AddOutcome = { readonly added: boolean; readonly createdFile: boolean }

/** Exclude folders called `name` in the account's `odignore.txt`; idempotent. */
export async function ensureFolderRule(settings: string, name: string): Promise<AddOutcome> {
  const file = path.join(settings, ODIGNORE_FILENAME)
  const current = await readOptional(file)
  const next = addFolderRule(current ?? "", name)
  if (!next.changed) return { added: false, createdFile: false }
  await replace(file, next.text)
  return { added: true, createdFile: current === undefined }
}

/**
 * Drop the rule `ensureFolderRule` added. The file goes too when Agent Duel created it and nothing
 * else is left in it.
 */
export async function dropFolderRule(settings: string, name: string, createdFile: boolean) {
  const file = path.join(settings, ODIGNORE_FILENAME)
  const current = await readOptional(file)
  if (current === undefined) return { removed: false }
  const next = removeFolderRule(current, name)
  if (!next.changed) return { removed: false }
  if (createdFile && next.text.replace(/^﻿/, "").trim() === "") await rm(file, { force: true })
  else await replace(file, next.text)
  return { removed: true }
}

/** Whether the account's file currently excludes folders called `name`. */
export async function readFolderRule(settings: string, name: string) {
  const current = await readOptional(path.join(settings, ODIGNORE_FILENAME))
  return current !== undefined && hasFolderRule(current, name)
}
