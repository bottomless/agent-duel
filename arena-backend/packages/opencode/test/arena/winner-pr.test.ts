import { expect, test } from "bun:test"
import { getOrCreatePublishedPr } from "@/arena/winner-push"

const winner = { owner: "example", repo: "notes", branch: "docs/tips", commit: "abc", title: "Document search" }

function github(head = winner.commit) {
  const calls: string[][] = []
  let pr = ""
  return {
    calls,
    api: async (...args: string[]) => {
      calls.push(args)
      switch (args[0]) {
        case "repos/example/notes":
          return "main"
        case "repos/example/notes/branches/docs%2Ftips":
          return head
        case "repos/example/notes/pulls":
          if (args.includes("POST")) {
            expect(args).toContain("head=docs/tips")
            expect(args).toContain("base=main")
            expect(args).toContain("title=Document search")
            pr = "7"
          } else {
            expect(args).toContain("head=example:docs/tips")
            expect(args).toContain("base=main")
          }
          return pr
        default:
          throw new Error("Unexpected endpoint")
      }
    },
  }
}

test("creates a PR from the published winner and reuses it on retry", async () => {
  const gh = github()
  const url = "https://github.com/example/notes/pull/7"
  expect(await getOrCreatePublishedPr(winner, gh.api)).toBe(url)
  expect(await getOrCreatePublishedPr(winner, gh.api)).toBe(url)
  expect(gh.calls.filter((call) => call.includes("POST"))).toHaveLength(1)
})

test("refuses a moved head and a PR from the default branch into itself", async () => {
  const gh = github("another-commit")
  await expect(getOrCreatePublishedPr(winner, gh.api)).rejects.toThrow("changed")
  await expect(getOrCreatePublishedPr({ ...winner, branch: "main" }, gh.api)).rejects.toThrow("default branch")
  expect(gh.calls.some((call) => call.includes("POST"))).toBe(false)
})

test("uses the requested base, body and draft status", async () => {
  const calls: string[][] = []
  const url = await getOrCreatePublishedPr({ ...winner, base: "staging", draft: true, body: "Release notes" }, async (...args) => {
    calls.push(args)
    if (args.includes(".commit.sha")) return winner.commit
    return args.includes("POST") ? "9" : ""
  })
  expect(url).toBe("https://github.com/example/notes/pull/9")
  const created = calls.find(args => args.includes("POST"))
  expect(created).toContain("base=staging")
  expect(created).toContain("body=Release notes")
  expect(created).toContain("draft=true")
})

test("retries a failed creation against the same published head", async () => {
  const gh = github()
  let first = true
  const api = async (...args: string[]) => {
    if (first && args.includes("POST")) {
      first = false
      throw new Error("temporarily unavailable")
    }
    return gh.api(...args)
  }
  await expect(getOrCreatePublishedPr(winner, api)).rejects.toThrow("temporarily unavailable")
  expect(await getOrCreatePublishedPr(winner, api)).toBe("https://github.com/example/notes/pull/7")
})
