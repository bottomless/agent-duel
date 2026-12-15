import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { archivedPart, archivedThread } from "@/arena/archived-run"
import { connectLocalStore } from "@/arena/local-store"
import { readRecord } from "@/arena/live"
import { ArenaPrivacy } from "@/arena/privacy"
import type { RunDocument } from "@/arena/records"
import { ArenaTranscript } from "@/arena/transcript"
import { ArenaTranscriptArtifact } from "@/arena/transcript-artifact"

type Store = Awaited<ReturnType<typeof connectLocalStore>>
type Run = Pick<
  RunDocument,
  "_id" | "rootSessionID" | "promptMessageID" | "startedAt" | "transcriptArchiveID" | "archivedAt"
>

const rootSessionID = "ses_root"
const childSessionID = "ses_child"
// Past the preview limit, so a snapshot shortens it and the window fetches it whole.
const output = (seed: string) => seed.repeat(8 * 1024)

let clock = 1_700_000_000_000
let sequence = 0

function message(sessionID: string, role: "user" | "assistant", parts: readonly Record<string, unknown>[]) {
  clock += 1_000
  const id = `msg_${String(++sequence).padStart(4, "0")}`
  const info =
    role === "user"
      ? { id, sessionID, role, time: { created: clock }, agent: "build", model: { providerID: "arena", modelID: "a" } }
      : {
          id,
          sessionID,
          role,
          time: { created: clock, completed: clock + 500 },
          parentID: id,
          providerID: "arena",
          modelID: "a",
          mode: "build",
          agent: "build",
          path: { cwd: "/repo", root: "/repo" },
          cost: 0,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        }
  return {
    info,
    parts: parts.map((part, index) => ({ id: `prt_${id}_${index}`, sessionID, messageID: id, ...part })),
  }
}

const text = (value: string) => ({ type: "text", text: value })
const bash = (command: string, result: string) => ({
  type: "tool",
  callID: `call_${command}`,
  tool: "bash",
  state: {
    status: "completed",
    input: { command },
    output: result,
    title: command,
    metadata: {},
    time: { start: clock, end: clock + 100 },
  },
})

/** A run forked from a chat of `turns` earlier turns, each with a long tool output, as `Arena.archive` writes it. */
function archive(turns: number) {
  const root = []
  for (let turn = 0; turn < turns; turn++) {
    root.push(message(rootSessionID, "user", [text(`earlier question ${turn}`)]))
    root.push(message(rootSessionID, "assistant", [bash(`earlier-${turn}`, output(`e${turn}`)), text("done")]))
  }
  const prompt = message(rootSessionID, "user", [text("this turn's question")])
  const answer = message(rootSessionID, "assistant", [bash("build", output("b")), text("built it")])
  root.push(prompt, answer)
  const child = [
    message(childSessionID, "user", [text("look around")]),
    message(childSessionID, "assistant", [bash("ls", output("c"))]),
  ]
  const question = { id: "que_1", sessionID: rootSessionID, questions: [{ question: "Which one?", options: [] }] }
  const sessions = [
    {
      sessionID: rootSessionID,
      metadata: {},
      messages: root,
      runState: "complete",
      permissionState: [],
      questionState: [question],
    },
    {
      sessionID: childSessionID,
      parentSessionID: rootSessionID,
      metadata: {},
      messages: child,
      runState: "complete",
      permissionState: [],
      questionState: [],
    },
  ]
  return { sessions, prompt, answer }
}

/** The same run after a reply: its root keeps the prompt and gains the follow-up and its answer. */
function reply(archived: ReturnType<typeof archive>) {
  const followUp = [
    message(rootSessionID, "user", [text("and the tests")]),
    message(rootSessionID, "assistant", [bash("test", output("t")), text("tests pass")]),
  ]
  return archived.sessions.map((session) =>
    session.sessionID === rootSessionID ? { ...session, messages: [...session.messages, ...followUp] } : session,
  )
}

/** Writes the archive as `Arena.archive` does, first removing an earlier one as a reply's reset does. */
async function write(store: Store, runID: string, sessions: unknown) {
  const archiveID = `${runID}|archive`
  const previous = await store.sessionArchives.findOne({ _id: archiveID, runID })
  if (previous) {
    await store.artifacts.deleteMany({ _id: { $in: [...previous.artifactIDs] } })
    await store.sessionArchives.deleteOne({ _id: archiveID, runID })
  }
  const written = await ArenaTranscriptArtifact.write(store, { runID, turnID: "turn", archived: sessions })
  await store.saveSessionArchive({
    _id: archiveID,
    runID,
    rootSessionID,
    sessions: [],
    artifactIDs: written.artifactIDs,
    contentHash: runID,
    serializationVersion: "v1",
    originalSize: written.originalSize,
    storedSize: written.transcript.storedSize,
    truncated: false,
    createdAt: new Date(),
  })
  return archiveID
}

let archivedAt = 1_800_000_000_000

async function archivedRun(store: Store, runID: string, sessions: unknown, promptMessageID: string): Promise<Run> {
  return {
    _id: runID,
    rootSessionID,
    promptMessageID,
    startedAt: new Date(clock),
    transcriptArchiveID: await write(store, runID, sessions),
    archivedAt: new Date(++archivedAt),
  }
}

/** The thread as a snapshot built it from the whole archive before this cache. */
function wholeArchiveThread(sessions: readonly { readonly messages: readonly unknown[] }[], run: Run) {
  const boundary = ArenaTranscript.promptBoundary(run)
  const messages = JSON.parse(JSON.stringify(sessions.flatMap((session) => session.messages))) as unknown[]
  return ArenaTranscript.withinBudget(
    ArenaTranscript.fromPrompt(ArenaTranscript.project(messages), rootSessionID, boundary),
    rootSessionID,
    boundary,
  )
}

/** Which message a privacy pass over a transcript row was for. */
function blindedMessageID(input: unknown) {
  const properties = readRecord(readRecord(input)?.properties)
  return readRecord(properties?.info)?.id ?? readRecord(properties?.part)?.messageID
}

let directory: string
let store: Store
const previousArena = process.env.OPENCODE_ARENA

beforeAll(async () => {
  // Snapshots blind what they read only in an Arena engine.
  process.env.OPENCODE_ARENA = "1"
  directory = await mkdtemp(path.join(os.tmpdir(), "arena-archived-run-"))
  store = await connectLocalStore({ directory })
})

afterAll(async () => {
  await store.close()
  await rm(directory, { recursive: true, force: true })
  if (previousArena === undefined) delete process.env.OPENCODE_ARENA
  else process.env.OPENCODE_ARENA = previousArena
})

describe("an archived run's reads", () => {
  test("decode its archive once for every snapshot and part fetch, and blind only its turn", async () => {
    const { sessions, prompt, answer } = archive(25)
    const run = await archivedRun(store, "run-shared", sessions, prompt.info.id)
    const expected = wholeArchiveThread(sessions, run)
    const decode = spyOn(ArenaTranscriptArtifact, "decode")
    const blind = spyOn(ArenaPrivacy, "event")
    try {
      const first = await archivedThread(store, run)
      const firstBlinded = blind.mock.calls.map(([input]) => blindedMessageID(input))
      blind.mockClear()
      const second = await archivedThread(store, run)
      const secondBlinded = blind.mock.calls.length
      const toolPart = answer.parts[0]
      const fetched = await archivedPart(store, run, toolPart.id)
      const unknown = await archivedPart(store, run, "prt_missing")
      const decodes = decode.mock.calls.length

      expect({ decodes, secondBlinded }).toEqual({ decodes: 1, secondBlinded: 0 })
      // The earlier turns are never blinded, only dropped.
      expect(firstBlinded.filter((id) => typeof id === "string" && id < prompt.info.id)).toEqual([])
      expect(first.thread).toEqual(expected)
      expect(second.thread).toEqual(expected)
      expect(first.questionState).toEqual([sessions[0].questionState[0]])
      expect(first.permissionState).toEqual([])
      expect(readRecord(readRecord(fetched)?.state)?.output).toBe(output("b"))
      expect(unknown).toBeUndefined()
    } finally {
      decode.mockRestore()
      blind.mockRestore()
    }
  })

  test("read a reply's archive again once it is rewritten under the same run", async () => {
    const first = archive(3)
    const run = await archivedRun(store, "run-reply", first.sessions, first.prompt.info.id)
    expect((await archivedThread(store, run)).thread.messages).toHaveLength(4)

    // A reply or Retry keeps the run's prompt and writes its archive again under the same IDs, so
    // only when it was archived tells the two apart.
    const replied = reply(first)
    const rewritten = await archivedRun(store, "run-reply", replied, first.prompt.info.id)
    expect([rewritten.transcriptArchiveID, rewritten.promptMessageID]).toEqual([
      run.transcriptArchiveID,
      run.promptMessageID,
    ])
    const decode = spyOn(ArenaTranscriptArtifact, "decode")
    try {
      const thread = (await archivedThread(store, rewritten)).thread
      const followUp = replied[0].messages.at(-1)!
      const part = await archivedPart(store, rewritten, followUp.parts[0].id)

      expect(decode.mock.calls.length).toBe(1)
      expect(thread).toEqual(wholeArchiveThread(replied, rewritten))
      expect(thread.messages).toHaveLength(6)
      expect(readRecord(readRecord(part)?.state)?.output).toBe(output("t"))
    } finally {
      decode.mockRestore()
    }
  })

  test("read each store's own archive of a run with the same IDs", async () => {
    // Run IDs and archive times are unique within a store only; every engine test numbers its runs
    // and dates its archives alike, each in a store of its own.
    const otherDirectory = await mkdtemp(path.join(os.tmpdir(), "arena-archived-run-other-"))
    const other = await connectLocalStore({ directory: otherDirectory })
    try {
      const first = archive(1)
      const replied = reply(first)
      const run = await archivedRun(store, "run-stores", first.sessions, first.prompt.info.id)
      const elsewhere = { ...run, transcriptArchiveID: await write(other, "run-stores", replied) }
      expect(elsewhere.transcriptArchiveID).toBe(run.transcriptArchiveID)

      expect((await archivedThread(store, run)).thread).toEqual(wholeArchiveThread(first.sessions, run))
      expect((await archivedThread(other, elsewhere)).thread).toEqual(wholeArchiveThread(replied, elsewhere))
    } finally {
      await other.close()
      await rm(otherDirectory, { recursive: true, force: true })
    }
  })

  test("keep at most four archives decoded", async () => {
    const runs = []
    for (let index = 0; index < 5; index++) {
      const { sessions, prompt } = archive(1)
      runs.push(await archivedRun(store, `run-bound-${index}`, sessions, prompt.info.id))
    }
    for (const run of runs) await archivedThread(store, run)
    const decode = spyOn(ArenaTranscriptArtifact, "decode")
    try {
      for (const run of runs.slice(1)) await archivedThread(store, run)
      expect(decode.mock.calls.length).toBe(0)
      await archivedThread(store, runs[0])
      expect(decode.mock.calls.length).toBe(1)
    } finally {
      decode.mockRestore()
    }
  })
})
