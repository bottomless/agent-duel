import { describe, expect, test } from "bun:test"
import { readFile, writeFile } from "fs/promises"
import { existsSync } from "fs"
import path from "path"
import {
  addFolderRule,
  dropFolderRule,
  ensureFolderRule,
  hasFolderRule,
  ODIGNORE_FILENAME,
  readFolderRule,
  removeFolderRule,
} from "@/worktree/onedrive/odignore"
import { tempDirectory } from "./fakes"

const NAME = ".agent-duel"
const USER_FILE = "# OneDrive-ODIgnore: files\r\n*.tmp\r\n*.log\r\n"

describe("odignore folder rule", () => {
  test("writes a folders section with CRLF and no BOM into an empty file", () => {
    expect(addFolderRule("", NAME)).toEqual({
      text: "# OneDrive-ODIgnore: folders\r\n.agent-duel\r\n",
      changed: true,
    })
  })

  test("keeps the user's own sections byte for byte", () => {
    const { text } = addFolderRule(USER_FILE, NAME)
    expect(text).toBe(`${USER_FILE}# OneDrive-ODIgnore: folders\r\n.agent-duel\r\n`)
  })

  test("joins an existing folders section, before the blank lines that close it", () => {
    const before = "# OneDrive-ODIgnore: folders\r\nnode_modules\r\n\r\n# OneDrive-ODIgnore: files\r\n*.log\r\n"
    expect(addFolderRule(before, NAME).text).toBe(
      "# OneDrive-ODIgnore: folders\r\nnode_modules\r\n.agent-duel\r\n\r\n# OneDrive-ODIgnore: files\r\n*.log\r\n",
    )
  })

  test("keeps a BOM and LF line ends the file already has", () => {
    expect(addFolderRule("﻿# OneDrive-ODIgnore: files\n*.tmp\n", NAME).text).toBe(
      "﻿# OneDrive-ODIgnore: files\n*.tmp\n# OneDrive-ODIgnore: folders\n.agent-duel\n",
    )
  })

  test("is idempotent and matches the name in any case", () => {
    const once = addFolderRule(USER_FILE, NAME).text
    expect(addFolderRule(once, NAME)).toEqual({ text: once, changed: false })
    expect(hasFolderRule("# OneDrive-ODIgnore: folders\r\n.Agent-Duel\r\n", NAME)).toBe(true)
  })

  test("does not count the name under a files section", () => {
    expect(hasFolderRule("# OneDrive-ODIgnore: files\r\n.agent-duel\r\n", NAME)).toBe(false)
  })

  test("removing the rule gives back the file it was added to", () => {
    for (const original of ["", USER_FILE, "# OneDrive-ODIgnore: folders\r\nnode_modules\r\n"]) {
      const added = addFolderRule(original, NAME).text
      expect(removeFolderRule(added, NAME)).toEqual({ text: original, changed: true })
    }
  })

  test("removing a rule that is not there changes nothing", () => {
    expect(removeFolderRule(USER_FILE, NAME)).toEqual({ text: USER_FILE, changed: false })
  })
})

describe("odignore file", () => {
  test("creates the file, then deletes it again on undo", async () => {
    await using tmp = await tempDirectory()
    expect(await ensureFolderRule(tmp.path, NAME)).toEqual({ added: true, createdFile: true })
    expect(await ensureFolderRule(tmp.path, NAME)).toEqual({ added: false, createdFile: false })
    expect(await readFolderRule(tmp.path, NAME)).toBe(true)
    expect(await dropFolderRule(tmp.path, NAME, true)).toEqual({ removed: true })
    expect(existsSync(path.join(tmp.path, ODIGNORE_FILENAME))).toBe(false)
  })

  test("leaves the user's file as it was after undo", async () => {
    await using tmp = await tempDirectory()
    const file = path.join(tmp.path, ODIGNORE_FILENAME)
    await writeFile(file, USER_FILE)
    expect(await ensureFolderRule(tmp.path, NAME)).toEqual({ added: true, createdFile: false })
    expect(await readFile(file, "utf8")).toContain(".agent-duel")
    expect(await dropFolderRule(tmp.path, NAME, false)).toEqual({ removed: true })
    expect(await readFile(file, "utf8")).toBe(USER_FILE)
  })

  test("keeps a file it created once the user added lines of their own", async () => {
    await using tmp = await tempDirectory()
    const file = path.join(tmp.path, ODIGNORE_FILENAME)
    await ensureFolderRule(tmp.path, NAME)
    await writeFile(file, `${await readFile(file, "utf8")}${USER_FILE}`)
    await dropFolderRule(tmp.path, NAME, true)
    expect(await readFile(file, "utf8")).toBe(USER_FILE)
  })
})
