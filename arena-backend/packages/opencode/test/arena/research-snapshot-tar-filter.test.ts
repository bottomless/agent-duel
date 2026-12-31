import { $ } from "bun"
import { afterEach, expect, test } from "bun:test"
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { filterTar } from "../../src/arena/research-snapshot/tar-filter"

const folders: string[] = []
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true })
})

// Without the `._` metadata files macOS's tar adds: the images' tars write none.
const env = { ...process.env, COPYFILE_DISABLE: "1" }

async function fixture(length = 90) {
  const root = await mkdtemp(path.join(tmpdir(), "agent-duel-tar-filter-"))
  folders.push(root)
  const source = path.join(root, "source")
  const deep = path.join(source, "nested", "a".repeat(length), "b".repeat(length))
  await mkdir(deep, { recursive: true })
  await writeFile(path.join(source, "keep.txt"), "kept\n")
  await writeFile(path.join(source, "nested", ".env"), "DUMMY=secret-one\n")
  await writeFile(path.join(deep, ".env"), "DUMMY=secret-two\n")
  await writeFile(path.join(deep, "keep-é.txt"), "kept deep\n")
  // Tars store a file once and its other names as links to the first one.
  await link(path.join(source, "nested", ".env"), path.join(source, "nested", "copy"))
  await symlink("keep.txt", path.join(source, "link"))
  return { root, source }
}

async function rewrite(tar: string, excluded: (name: string) => boolean) {
  const result = await filterTar(tar, excluded)
  const bytes = await readFile(tar)
  const filtered = Buffer.concat(result.ranges.map(({ start, end }) => bytes.subarray(start, end)))
  expect(filtered.length).toBe(result.size)
  await writeFile(`${tar}.filtered`, filtered)
  return { ...result, filtered, names: (await $`tar -tf ${tar}.filtered`.text()).trim().split("\n") }
}

test.each(["ustar", "pax", "gnutar"])("leaves entries out of a %s tar and keeps the rest readable", async (format) => {
  // ustar has no way to name a longer path.
  const length = format === "ustar" ? 60 : 90
  const { root, source } = await fixture(length)
  const tar = path.join(root, "volume.tar")
  // macOS's bsdtar writes all three; other tars take their default.
  const made = await $`tar --format ${format} -C ${source} -cf ${tar} .`.env(env).quiet().nothrow()
  if (made.exitCode !== 0) await $`tar -C ${source} -cf ${tar} .`.env(env).quiet()
  const { names, filtered, excluded } = await rewrite(tar, (name) => name.split("/").at(-1) === ".env")
  expect(names.some((name) => name.endsWith(".env"))).toBe(false)
  expect(filtered.includes("secret-two")).toBe(false)
  expect(excluded).toBeGreaterThanOrEqual(2)
  const into = path.join(root, "into")
  await mkdir(into)
  await $`tar -xf ${tar}.filtered -C ${into}`.quiet()
  expect(await readFile(path.join(into, "keep.txt"), "utf8")).toBe("kept\n")
  expect(await readFile(path.join(into, "nested", "a".repeat(length), "b".repeat(length), "keep-é.txt"), "utf8")).toBe("kept deep\n")
})

test("keeps a tar with nothing to leave out byte for byte", async () => {
  const { root, source } = await fixture()
  const tar = path.join(root, "volume.tar")
  await $`tar -C ${source} -cf ${tar} .`.env(env).quiet()
  const { filtered, excluded } = await rewrite(tar, () => false)
  expect(excluded).toBe(0)
  expect(filtered.equals(await readFile(tar))).toBe(true)
})

test("refuses a tar it cannot read whole", async () => {
  const { root, source } = await fixture()
  const tar = path.join(root, "volume.tar")
  await $`tar -C ${source} -cf ${tar} .`.env(env).quiet()
  const bytes = await readFile(tar)
  await writeFile(tar, bytes.subarray(0, 700))
  await expect(filterTar(tar, () => false)).rejects.toThrow()
  const damaged = Buffer.from(bytes)
  damaged[10] = damaged[10]! ^ 0xff
  await writeFile(tar, damaged)
  await expect(filterTar(tar, () => false)).rejects.toThrow("invalid header")
})
