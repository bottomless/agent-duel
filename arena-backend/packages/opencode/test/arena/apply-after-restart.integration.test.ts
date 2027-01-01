import { $ } from "bun"
import { afterEach, expect, test } from "bun:test"
import { Effect } from "effect"
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { chatSlug } from "@/arena/domain"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { promoteWinnerState, refRoot } from "@/arena/git"
import { connectLocalStore } from "@/arena/local-store"
import type { TurnDocument } from "@/arena/records"
import { registry, setStoreForTest } from "@/arena/runtime"
import { Git } from "@/git"
import { Server } from "@/server/server"
import { arenaRequest, installOpenRouterStub, json, type PublicSnapshot, waitForTurn } from "./harness"

afterEach(() => {
  delete process.env.OPENCODE_ARENA
  delete process.env.OPENCODE_ARENA_RECOVERY_RETRY_MS
  setStoreForTest(undefined)
  registry.assignments.clear()
})

type Store = Awaited<ReturnType<typeof connectLocalStore>>

const headers = { "content-type": "application/json" }
/** The engine routes a request to the project its `directory` query names. */
const inProject = (route: string, root: string) =>
  `${route}${route.includes("?") ? "&" : "?"}directory=${encodeURIComponent(root)}`

async function repository() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-")))
  await $`git init`.cwd(root).quiet()
  await $`git config commit.gpgsign false`.cwd(root).quiet()
  await $`git config user.email "test@opencode.test"`.cwd(root).quiet()
  await $`git config user.name "Test"`.cwd(root).quiet()
  await writeFile(
    path.join(root, "opencode.json"),
    JSON.stringify({ formatter: false, lsp: false, watcher: { ignore: [".git"] } }),
  )
  await $`git add opencode.json`.cwd(root).quiet()
  await $`git commit -m "test: apply recovery fixture"`.cwd(root).quiet()
  return root
}

/** Holds the store's moves of a turn into `state` until `release`, and lists every move it is asked for. */
function holdTransition(store: Store, state: string) {
  const transition = store.transitionTurn.bind(store)
  const moves: string[] = []
  let release = () => {}
  const released = new Promise<void>((resolve) => (release = resolve))
  let reach = () => {}
  const reached = new Promise<void>((resolve) => (reach = resolve))
  store.transitionTurn = (async (...args: Parameters<Store["transitionTurn"]>) => {
    moves.push(`${args[0]} ${args[1]}`)
    if (args[1] === state) {
      reach()
      await released
    }
    return transition(...args)
  }) as Store["transitionTurn"]
  return { moves, reached, release }
}

const contestant = (side: string) => ({
  assignmentID: `replay-${side}`,
  model: `Model ${side.toUpperCase()}`,
  requestedReasoning: {},
  enforcedReasoning: {},
})

/** A battle of `chatID` voted for a, in `state`, as the app left it when it quit. */
async function seedTurn(store: Store, root: string, chatID: string, state: string, extra: object = {}) {
  const turnID = `${chatID}|turn-0`
  const at = new Date()
  await store.turns.insertOne({
    _id: turnID,
    chatID,
    turnIndex: 0,
    state,
    userPrompt: "Fix the bug.",
    frozenBaseSHA: (await $`git rev-parse HEAD`.cwd(root).text()).trim(),
    comparisonState: "skipped",
    placement: { a: contestant("a"), b: contestant("b") },
    runIDs: {},
    resolution: { kind: "vote", vote: "a", appliedSide: "a" },
    vote: "a",
    appliedSide: "a",
    voteAt: at,
    revealAt: at,
    createdAt: at,
    updatedAt: at,
    transitionTimestamps: { awaiting_vote: at, [state]: at },
    ...extra,
  } as unknown as TurnDocument)
  await store.updateChat({ _id: chatID }, { $set: { status: "battle_active", activeTurnID: turnID, turnCount: 1 } })
  return turnID
}

/** The winner's run of `turnID`, its transcript already archived, as the apply left it. */
const seedWinner = (store: Store, turnID: string, worktree: string, head: string) =>
  seedRun(store, turnID, "a", worktree, head)

/** The run of `turnID` on `side`, its transcript already archived, as the apply left it. */
async function seedRun(store: Store, turnID: string, side: "a" | "b", worktree: string, head: string, extra = {}) {
  await store.sessionArchives.insertOne({
    _id: `archive-${side}`,
    runID: `run-${side}`,
    artifactIDs: [`artifact-${side}`],
  } as never)
  await store.artifacts.insertOne({ _id: `artifact-${side}` } as never)
  await store.runs.insertOne({
    _id: `run-${side}`,
    turnID,
    side,
    worktree,
    rootSessionID: `ses_run_${side}`,
    descendantSessionIDs: [],
    sourceCanonicalSessionID: "ses_canonical",
    assignment: contestant(side),
    worktreeName: path.basename(worktree),
    portAliases: {},
    services: [],
    retention: "none",
    runState: "complete",
    durationMs: 1_000,
    selectable: true,
    retries: [],
    permissionOutcomes: [],
    questionOutcomes: [],
    toolCount: 0,
    testCommands: [],
    createdAt: new Date(),
    updatedAt: new Date(),
    finalCommit: head,
    archiveComplete: true,
    transcriptArchiveID: `archive-${side}`,
    ...extra,
  } as never)
}

const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  )

/** A chat's own worktree directory, where its runs' worktrees live (`slotPool`). */
const poolOf = (root: string, chatID: string) => path.join(root, ".agent-duel", "worktrees", chatSlug(chatID))

async function newSession(root: string, title: string) {
  const { data } = await json<{ data: { id: string } }>(
    await arenaRequest(inProject("/api/session", root), {
      method: "POST",
      headers,
      body: JSON.stringify({ title, location: { directory: root } }),
    }),
  )
  return data.id
}

async function openChat(root: string, title: string) {
  const { data: source } = await json<{ data: { id: string } }>(
    await arenaRequest(inProject("/api/session", root), {
      method: "POST",
      headers,
      body: JSON.stringify({ title, location: { directory: root } }),
    }),
  )
  const attached = await json<PublicSnapshot>(
    await arenaRequest(inProject(`/arena/sessions/${source.id}`, root), { headers }),
  )
  return attached.chat.id
}

test.each(["discarding", "discarded"])(
  "reopening a %s battle releases the chat despite a damaged HEAD",
  async (state) => {
    const root = await repository()
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "arena-discard-restart-"))
    let store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)
    try {
      const chatID = await openChat(root, "Discard after restart")
      const turnID = await seedTurn(store, root, chatID, state, {
        resolution: { kind: "aborted", reason: "arena_git_corruption" },
        vote: undefined,
        appliedSide: undefined,
        voteAt: undefined,
        revealAt: undefined,
      })
      const head = (await $`git rev-parse HEAD`.cwd(root).text()).trim()
      const file = path.join(root, ".git/objects", head.slice(0, 2), head.slice(2))
      const bytes = await readFile(file)
      await store.close()
      await chmod(file, 0o600)
      await writeFile(file, "")
      store = await connectLocalStore({ directory: dataDir })
      setStoreForTest(store)
      const blocked = await json<PublicSnapshot>(
        await arenaRequest(inProject(`/arena/chats/${chatID}`, root), { headers }),
      )
      expect(blocked.chat.status).toBe("blocked")
      expect(blocked.chat.blockedReason).toContain("git fsck")
      expect((await store.turn(turnID))?.state).toBe("discarded")
      expect((await store.chat(chatID))?.activeTurnID).toBeUndefined()
      await writeFile(file, bytes)
      const sessionID = (await store.chat(chatID))!.canonicalSessionID
      const resolved = await json<PublicSnapshot>(
        await arenaRequest(inProject(`/arena/sessions/${sessionID}`, root), { headers }),
      )
      expect(resolved.chat.status).toBe("ready")
    } finally {
      router.restore()
      await store.close()
      await rm(root, { recursive: true, force: true })
      await rm(dataDir, { recursive: true, force: true })
    }
  },
  180_000,
)

// Quitting while the winner is applied leaves the apply to startup recovery, and every request waits
// for recovery. The chat answered nothing, not even the battle on screen, until the apply finished.
test("a chat reopened while its winner is applied answers before the apply finishes", async () => {
  const root = await repository()
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-data-"))
  let store = await connectLocalStore({ directory: dataDir })
  const router = installOpenRouterStub()
  process.env.OPENCODE_ARENA = "1"
  setStoreForTest(store)
  let release = () => {}
  try {
    const chatID = await openChat(root, "Apply after restart")
    // The app quit while the winner was being applied.
    const turnID = await seedTurn(store, root, chatID, "applying")
    await store.close()

    // Reopened. Recovery takes the apply up again, held as soon as it starts.
    store = await connectLocalStore({ directory: dataDir })
    const resumed = holdTransition(store, "applying")
    release = resumed.release
    setStoreForTest(store)
    const opened = arenaRequest(inProject(`/arena/chats/${chatID}`, root), { headers }).then((response) =>
      json<PublicSnapshot>(response),
    )
    const answer = await Promise.race([
      opened.then((snapshot) => snapshot.turn?.state),
      resumed.reached.then(() => Bun.sleep(3_000)).then(() => "no answer while the winner was applied"),
    ])
    expect(answer).toBe("applying")

    // The apply goes on after the answer. This winner holds no result, so it ends asking what to do.
    resumed.release()
    expect((await waitForTurn(store, turnID, "application_failed")).gitApplication?.state).toBe("blocked")
  } finally {
    release()
    router.restore()
    await store.close()
    await rm(root, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
}, 60_000)

// One chat that could not recover failed all of startup recovery, and every call waits for it, so
// every chat lost its battles for as long as that chat failed. The broken chat is now tried again
// alone when read, which leaves the others' work alone. The apply the pass left running is not
// reset, started a second time, or robbed of the warm pair it prepares once the turn is complete.
test("a chat that cannot recover leaves every other chat answering", async () => {
  const root = await repository()
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-data-"))
  let store = await connectLocalStore({ directory: dataDir })
  const router = installOpenRouterStub()
  process.env.OPENCODE_ARENA = "1"
  setStoreForTest(store)
  let release = () => {}
  try {
    process.env.OPENCODE_ARENA_RECOVERY_RETRY_MS = "300"
    await openChat(root, "First")
    await openChat(root, "Second")
    // Recovery takes chats in the store's order: the first is applying, the second cannot recover.
    const [applyingChat, brokenChat] = (await store.chats.find({}).toArray()).map((chat) => chat._id)
    const turnID = await seedTurn(store, root, applyingChat, "applying")
    // Its winner's run is gone, so recovery fails for this chat.
    const brokenTurnID = await seedTurn(store, root, brokenChat, "cleanup_pending", {
      resultingCanonicalSHA: (await $`git rev-parse HEAD`.cwd(root).text()).trim(),
      canonicalUserMessageID: "message-gone",
    })
    await store.close()

    store = await connectLocalStore({ directory: dataDir })
    const resumed = holdTransition(store, "applying")
    release = resumed.release
    setStoreForTest(store)
    const open = (chatID: string) => arenaRequest(inProject(`/arena/chats/${chatID}`, root), { headers })
    expect((await open(applyingChat)).ok).toBe(true)
    await Promise.race([resumed.reached, Bun.sleep(5_000).then(() => Promise.reject(new Error("no apply started")))])
    const firstPass = [...resumed.moves]
    expect(firstPass).toEqual([`${turnID} application_failed`, `${turnID} applying`])

    // A try reads the broken turn's runs once.
    let tries = 0
    const runsForTurn = store.runsForTurn.bind(store)
    store.runsForTurn = (id: string) => {
      if (id === brokenTurnID) tries++
      return runsForTurn(id)
    }
    // The broken chat answers nothing. The calls the app sends together share one try, and the calls
    // soon after take its outcome rather than trying again.
    await Bun.sleep(300)
    const broken = await Promise.all([open(brokenChat), open(brokenChat), open(brokenChat)])
    expect(broken.map((response) => response.ok)).toEqual([false, false, false])
    expect(await broken[0].text()).toContain(`Arena startup recovery failed for chat ${brokenChat}`)
    expect(tries).toBe(1)
    expect((await open(brokenChat)).ok).toBe(false)
    expect(tries).toBe(1)
    await Bun.sleep(300)
    expect((await open(brokenChat)).ok).toBe(false)
    expect(tries).toBe(2)
    expect((await open(applyingChat)).ok).toBe(true)
    // Nothing starts in it meanwhile, so a later try cannot find a live battle and take it for one a
    // quit interrupted.
    const started = await arenaRequest(inProject(`/arena/chats/${brokenChat}/turns`, root), {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "Fix the bug." }),
    })
    expect(started.ok).toBe(false)
    expect(await started.text()).toContain(`Arena startup recovery failed for chat ${brokenChat}`)
    // Nor does a command, which does not go through the prompt's check.
    const { canonicalSessionID } = (await store.chat(brokenChat))!
    const command = await arenaRequest(inProject(`/api/session/${canonicalSessionID}/command`, root), {
      method: "POST",
      headers,
      body: JSON.stringify({ command: "init", arguments: "" }),
    })
    expect(command.status).toBe(400)
    expect(await command.text()).toContain(`Arena startup recovery failed for chat ${brokenChat}`)
    // The agent the app sets again as it opens the chat starts nothing. It gets the answer it got before,
    // which the app sets aside, not the recovery's refusal, which would fail the chat's opening.
    const agent = await arenaRequest(inProject(`/api/session/${canonicalSessionID}/agent`, root), {
      method: "POST",
      headers,
      body: JSON.stringify({ agent: "build" }),
    })
    expect(agent.status).toBe(400)
    expect(await agent.text()).toContain("This chat has an unresolved battle.")
    await Bun.sleep(500)
    expect(resumed.moves.filter((move) => move.startsWith(turnID))).toEqual(firstPass)

    // As at the end of the apply. The turn is complete and the chat ready, and the apply prepares the
    // next warm pair. Recovery run again would take that pair for one a quit interrupted and clear it.
    await store.turns.updateOne(
      { _id: turnID },
      { $set: { state: "complete", warmPreparation: { generation: 1, state: "pending", worktrees: {} } } },
    )
    await store.updateChat({ _id: applyingChat }, { $set: { status: "ready" }, $unset: { activeTurnID: "" } })
    expect((await open(brokenChat)).ok).toBe(false)
    expect((await store.turn(turnID))?.warmPreparation?.state).toBe("pending")

    // Once nothing is left to recover, its next try recovers it.
    await store.turns.updateOne({ _id: brokenTurnID }, { $set: { state: "complete" } })
    await store.updateChat({ _id: brokenChat }, { $set: { status: "ready" }, $unset: { activeTurnID: "" } })
    await Bun.sleep(300)
    expect((await open(brokenChat)).ok).toBe(true)

    // Back as the held apply left them, so it goes on once released.
    await store.turns.updateOne({ _id: turnID }, { $set: { state: "applying" }, $unset: { warmPreparation: "" } })
    await store.updateChat({ _id: applyingChat }, { $set: { status: "battle_active", activeTurnID: turnID } })
    resumed.release()
    expect((await waitForTurn(store, turnID, "application_failed")).gitApplication?.state).toBe("blocked")
  } finally {
    release()
    router.restore()
    await store.close()
    await rm(root, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
}, 60_000)

/** Reopens the app over `dataDir` with the turn's move into `held` paused, and opens the chat. */
async function reopenHeld(dataDir: string, root: string, chatID: string, held: string) {
  const store = await connectLocalStore({ directory: dataDir })
  const resumed = holdTransition(store, held)
  setStoreForTest(store)
  const opened = arenaRequest(inProject(`/arena/chats/${chatID}`, root), { headers }).then((response) =>
    json<PublicSnapshot>(response),
  )
  const answer = await Promise.race([
    opened.then((snapshot) => snapshot.turn?.state),
    resumed.reached.then(() => Bun.sleep(3_000)).then(() => "no answer while recovery held the chat"),
  ])
  return { store, resumed, answer }
}

// Recovery also finished these by applying the winner inline: a Keep the quit interrupted, a conflict
// the developer resolved while the app was closed, and a winner applied but not yet recorded. Each held
// every chat until it ended, as the apply #404 moved did.
test.each([
  {
    name: "a Keep",
    state: "awaiting_stop_resolution",
    extra: { resolution: { kind: "stopped", resolution: "apply_a", appliedSide: "a" }, vote: undefined },
    shown: "awaiting_stop_resolution",
    ends: "application_failed",
  },
  {
    name: "a resolved conflict",
    state: "application_failed",
    extra: { gitApplication: { state: "conflicted", conflicts: [] } },
    shown: "applying",
    ends: "application_failed",
  },
  {
    name: "a winner applied but not recorded",
    state: "applying",
    extra: (head: string) => ({
      gitApplication: { state: "applied", resultCommit: head },
      resultingCanonicalSHA: head,
    }),
    // Claimed as a Retry claims it, so the chat offers no second Retry while it runs.
    shown: "canonicalizing",
    // This fixture's winner holds no result, so the retry fails and the turn waits for one.
    ends: "canonicalization_failed",
  },
])(
  "a chat reopened during $name answers before recovery applies its winner",
  async ({ state, extra, shown, ends }) => {
    const root = await repository()
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-data-"))
    let store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)
    let release = () => {}
    try {
      const chatID = await openChat(root, "Recovery in the background")
      const head = (await $`git rev-parse HEAD`.cwd(root).text()).trim()
      const turnID = await seedTurn(store, root, chatID, state, typeof extra === "function" ? extra(head) : extra)
      await store.close()

      const reopened = await reopenHeld(dataDir, root, chatID, "applying")
      store = reopened.store
      release = reopened.resumed.release
      expect(reopened.answer).toBe(shown)
      // The chat answers while the winner is applied, so nothing on it may start a second apply.
      const retried = await arenaRequest(
        inProject(`/arena/turns/${encodeURIComponent(turnID)}/retry-resolution`, root),
        { method: "POST", headers, body: JSON.stringify({}) },
      )
      expect(retried.ok).toBe(false)

      reopened.resumed.release()
      await Bun.sleep(500)
      expect((await store.turn(turnID))?.state).toBe(ends)
    } finally {
      release()
      router.restore()
      await store.close()
      await rm(root, { recursive: true, force: true })
      await rm(dataDir, { recursive: true, force: true })
    }
  },
  60_000,
)

// Quitting during the later part of "Applying selected result", once the winner is written, leaves the
// cleanup to recovery: stop the loser, record the transcript, then prepare the next warm pair. Recovery
// ran all of it inline, so every chat waited for it.
test("a chat reopened during the cleanup after its winner is applied answers before the cleanup finishes", async () => {
  const root = await repository()
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-data-"))
  const worktree = await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-side-"))
  let store = await connectLocalStore({ directory: dataDir })
  const router = installOpenRouterStub()
  process.env.OPENCODE_ARENA = "1"
  setStoreForTest(store)
  let release = () => {}
  try {
    const chatID = await openChat(root, "Cleanup after restart")
    const head = (await $`git rev-parse HEAD`.cwd(root).text()).trim()
    const turnID = await seedTurn(store, root, chatID, "cleanup_pending", {
      resultingCanonicalSHA: head,
      canonicalUserMessageID: "message-a",
      gitApplication: { state: "applied", resultCommit: head },
    })
    await seedWinner(store, turnID, worktree, head)
    await store.close()

    const reopened = await reopenHeld(dataDir, root, chatID, "complete")
    store = reopened.store
    release = reopened.resumed.release
    expect(reopened.answer).toBe("cleanup_pending")

    // The cleanup goes on after the answer, through the next warm pair.
    reopened.resumed.release()
    await waitForTurn(store, turnID, "complete", (turn) => turn.warmPreparation?.state !== "pending")
  } finally {
    release()
    router.restore()
    await store.close()
    await rm(root, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
    await rm(worktree, { recursive: true, force: true })
  }
}, 60_000)

// A quit after the cleanup's last step and before its turn was marked complete leaves a ready chat whose last
// turn is still `cleanup_pending`. Recovery completes that turn at the restart, which is no new work in the chat.
test("a cleanup a quit cut off at its last step completes after a restart and leaves the chat's time alone", async () => {
  const root = await repository()
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-data-"))
  const worktree = await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-side-"))
  let store = await connectLocalStore({ directory: dataDir })
  const router = installOpenRouterStub()
  process.env.OPENCODE_ARENA = "1"
  setStoreForTest(store)
  try {
    const chatID = await openChat(root, "Cleanup cut off at its last step")
    const head = (await $`git rev-parse HEAD`.cwd(root).text()).trim()
    const turnID = await seedTurn(store, root, chatID, "cleanup_pending", {
      resultingCanonicalSHA: head,
      canonicalUserMessageID: "message-a",
      gitApplication: { state: "applied", resultCommit: head },
      cleanup: { state: "complete" },
    })
    await seedWinner(store, turnID, worktree, head)
    // The transcript hash starts stale, so recovery records one the chat has not seen yet.
    await store.updateChat(
      { _id: chatID },
      {
        $set: { status: "ready", currentCanonicalSHA: head, canonicalTranscriptHash: "before the winner" },
        $unset: { activeTurnID: "" },
      },
    )
    const touched = (await store.chat(chatID))!.updatedAt.getTime()
    await store.close()

    store = await connectLocalStore({ directory: dataDir })
    setStoreForTest(store)
    expect((await arenaRequest(inProject(`/arena/chats/${chatID}`, root), { headers })).ok).toBe(true)
    await waitForTurn(store, turnID, "complete")
    expect((await store.chat(chatID))!.updatedAt.getTime()).toBe(touched)
  } finally {
    router.restore()
    await store.close()
    await rm(root, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
    await rm(worktree, { recursive: true, force: true })
  }
}, 60_000)

// The cleanup recovery resumes in the background failed while the project folder was away, and nothing
// tried it again, so the chat stayed on "Applying selected result" until the next restart, even once
// the folder was back.
test("a cleanup that fails after a restart is tried again until it finishes", async () => {
  const root = await repository()
  const elsewhere = await repository()
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-data-"))
  const worktree = await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-side-"))
  let store = await connectLocalStore({ directory: dataDir })
  const router = installOpenRouterStub()
  process.env.OPENCODE_ARENA = "1"
  process.env.OPENCODE_ARENA_CLEANUP_RETRY_MS = "100"
  setStoreForTest(store)
  try {
    const chatID = await openChat(root, "Cleanup while the folder is away")
    const otherChat = await openChat(elsewhere, "Another project")
    const head = (await $`git rev-parse HEAD`.cwd(root).text()).trim()
    const turnID = await seedTurn(store, root, chatID, "cleanup_pending", {
      resultingCanonicalSHA: head,
      canonicalUserMessageID: "message-a",
      gitApplication: { state: "applied", resultCommit: head },
    })
    await seedWinner(store, turnID, worktree, head)
    await store.close()

    // Reopened with the project folder moved away, so the cleanup cannot read its checkout.
    await rename(root, `${root}-moved`)
    store = await connectLocalStore({ directory: dataDir })
    setStoreForTest(store)
    expect((await arenaRequest(inProject(`/arena/chats/${otherChat}`, elsewhere), { headers })).ok).toBe(true)
    await Bun.sleep(500)
    expect((await store.turn(turnID))?.state).toBe("cleanup_pending")

    // Back where it was, the cleanup finishes without another restart.
    await rename(`${root}-moved`, root)
    await waitForTurn(store, turnID, "complete")
    expect((await store.chat(chatID))?.status).toBe("ready")
  } finally {
    delete process.env.OPENCODE_ARENA_CLEANUP_RETRY_MS
    router.restore()
    await store.close()
    await rm(`${root}-moved`, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
    await rm(elsewhere, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
    await rm(worktree, { recursive: true, force: true })
  }
}, 60_000)

// A cleanup whose project folder never came back was tried again forever, every try moved the chat
// to the top of the list, and archive waited for it to settle, then failed. Archive now ends it.
test("archive ends a cleanup that keeps failing, and the tries leave the chat's time alone", async () => {
  const root = await repository()
  const elsewhere = await repository()
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-data-"))
  const worktree = await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-side-"))
  let store = await connectLocalStore({ directory: dataDir })
  const router = installOpenRouterStub()
  process.env.OPENCODE_ARENA = "1"
  process.env.OPENCODE_ARENA_CLEANUP_RETRY_MS = "100"
  setStoreForTest(store)
  let release = () => {}
  try {
    const chatID = await openChat(root, "Cleanup whose folder is gone")
    const otherChat = await openChat(elsewhere, "Another project")
    const head = (await $`git rev-parse HEAD`.cwd(root).text()).trim()
    const turnID = await seedTurn(store, root, chatID, "cleanup_pending", {
      resultingCanonicalSHA: head,
      canonicalUserMessageID: "message-a",
      gitApplication: { state: "applied", resultCommit: head },
    })
    await seedWinner(store, turnID, worktree, head)
    // The winner's turn was copied into the chat before the quit, so the first try records a transcript
    // the chat has not seen yet.
    await store.updateChat({ _id: chatID }, { $set: { canonicalTranscriptHash: "before the winner" } })
    const touched = (await store.chat(chatID))!.updatedAt.getTime()
    await store.close()

    await rename(root, `${root}-moved`)
    store = await connectLocalStore({ directory: dataDir })
    setStoreForTest(store)
    expect((await arenaRequest(inProject(`/arena/chats/${otherChat}`, elsewhere), { headers })).ok).toBe(true)
    // The try at the restart and those after it, at 100 ms, 300 ms, 700 ms and 1.5 s.
    await Bun.sleep(1_700)
    expect((await store.chat(chatID))!.updatedAt.getTime()).toBe(touched)

    // The archive holds once it has taken the turn, and the folder comes back meanwhile.
    const held = new Promise<void>((resolve) => (release = resolve))
    let reach = () => {}
    const reached = new Promise<void>((resolve) => (reach = resolve))
    const turnsForChat = store.turnsForChat.bind(store)
    store.turnsForChat = async (id: string) => {
      if (id === chatID) {
        reach()
        await held
      }
      return turnsForChat(id)
    }
    const { canonicalSessionID } = (await store.chat(chatID))!
    const started = Date.now()
    // From the chat's own folder, gone, as the app asks.
    const archived = arenaRequest(inProject(`/arena/sessions/${canonicalSessionID}/archive`, root), {
      method: "POST",
      headers,
      body: "{}",
    })
    await Promise.race([reached, Bun.sleep(10_000).then(() => Promise.reject(new Error("archive never held")))])
    const took = Date.now() - started
    await rename(`${root}-moved`, root)
    // Past the next try, which waits for the archive instead of finishing the cleanup under it.
    await Bun.sleep(4_000)
    expect((await store.turn(turnID))?.state).toBe("cleanup_pending")
    release()
    expect((await archived).ok).toBe(true)
    expect(took).toBeLessThan(10_000)
    expect((await store.chat(chatID))?.status).toBe("archived")

    // The tries ended with it: the archived chat's turn stays as it was.
    await Bun.sleep(1_000)
    expect((await store.turn(turnID))?.state).toBe("cleanup_pending")
  } finally {
    release()
    delete process.env.OPENCODE_ARENA_CLEANUP_RETRY_MS
    router.restore()
    await store.close()
    await rm(`${root}-moved`, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
    await rm(elsewhere, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
    await rm(worktree, { recursive: true, force: true })
  }
}, 60_000)

// A chat recovery could not recover runs nothing, so archive waited for its turn to settle, then
// failed. On main it failed at once, with the recovery. Archive now takes the turn as it is.
test("a chat that cannot recover can be archived", async () => {
  const root = await repository()
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-data-"))
  let store = await connectLocalStore({ directory: dataDir })
  const router = installOpenRouterStub()
  process.env.OPENCODE_ARENA = "1"
  setStoreForTest(store)
  try {
    const chatID = await openChat(root, "Cannot recover")
    // Its winner's run is gone, so recovery fails for this chat.
    const turnID = await seedTurn(store, root, chatID, "cleanup_pending", {
      resultingCanonicalSHA: (await $`git rev-parse HEAD`.cwd(root).text()).trim(),
      canonicalUserMessageID: "message-gone",
    })
    await store.close()

    store = await connectLocalStore({ directory: dataDir })
    setStoreForTest(store)
    const opened = await arenaRequest(inProject(`/arena/chats/${chatID}`, root), { headers })
    expect(await opened.text()).toContain(`Arena startup recovery failed for chat ${chatID}`)
    const { canonicalSessionID } = (await store.chat(chatID))!
    const started = Date.now()
    const archived = await arenaRequest(inProject(`/arena/sessions/${canonicalSessionID}/archive`, root), {
      method: "POST",
      headers,
      body: "{}",
    })
    expect(archived.ok).toBe(true)
    expect(Date.now() - started).toBeLessThan(10_000)
    expect((await store.chat(chatID))?.status).toBe("archived")
    expect((await store.turn(turnID))?.state).toBe("cleanup_pending")
  } finally {
    router.restore()
    await store.close()
    await rm(root, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
}, 60_000)

// Archive takes a chat recovery could not recover as it is, and removes its runs and worktrees. The
// app still reads the chat meanwhile, and a read tried its recovery again, which could apply or discard
// under the archive. No try starts while it runs, and none after: the archived chat has nothing left.
test("no recovery try starts in a chat while it is archived", async () => {
  const root = await repository()
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-data-"))
  let store = await connectLocalStore({ directory: dataDir })
  const router = installOpenRouterStub()
  process.env.OPENCODE_ARENA = "1"
  process.env.OPENCODE_ARENA_RECOVERY_RETRY_MS = "0"
  setStoreForTest(store)
  let release = () => {}
  try {
    const chatID = await openChat(root, "Cannot recover")
    // Its winner's run is gone, so recovery fails for this chat.
    const turnID = await seedTurn(store, root, chatID, "cleanup_pending", {
      resultingCanonicalSHA: (await $`git rev-parse HEAD`.cwd(root).text()).trim(),
      canonicalUserMessageID: "message-gone",
    })
    await store.close()

    store = await connectLocalStore({ directory: dataDir })
    setStoreForTest(store)
    const open = () => arenaRequest(inProject(`/arena/chats/${chatID}`, root), { headers })
    expect((await open()).ok).toBe(false)
    // A try reads the turn's runs.
    let tries = 0
    const runsForTurn = store.runsForTurn.bind(store)
    store.runsForTurn = (id: string) => {
      if (id === turnID) tries++
      return runsForTurn(id)
    }
    expect((await open()).ok).toBe(false)
    expect(tries).toBe(1)
    // Reconnect while archive is still reading the active turn. Waiting until it starts
    // removing runs misses a retry that can restore the checkout underneath the archive.
    const { canonicalSessionID } = (await store.chat(chatID))!
    const turn = store.turn.bind(store)
    let streamStatus: number | undefined
    store.turn = async (id) => {
      if (id === turnID) {
        store.turn = turn
        const stream = await arenaRequest(inProject(`/arena/sessions/${canonicalSessionID}/stream`, root), { headers })
        streamStatus = stream.status
        await stream.body?.cancel()
      }
      return turn(id)
    }
    // The archive holds once it has taken the turn, before it removes anything.
    const held = new Promise<void>((resolve) => (release = resolve))
    let reach = () => {}
    const reached = new Promise<void>((resolve) => (reach = resolve))
    const turnsForChat = store.turnsForChat.bind(store)
    store.turnsForChat = async (id: string) => {
      if (id === chatID) {
        reach()
        await held
      }
      return turnsForChat(id)
    }
    const archived = arenaRequest(inProject(`/arena/sessions/${canonicalSessionID}/archive`, root), {
      method: "POST",
      headers,
      body: "{}",
    })
    await Promise.race([reached, Bun.sleep(5_000).then(() => Promise.reject(new Error("archive never held")))])
    expect(streamStatus).toBe(400)
    expect(tries).toBe(1)
    const during = await Promise.all([open(), open()])
    expect(during.map((response) => response.ok)).toEqual([false, false])
    expect(await during[0].text()).toContain(`Arena startup recovery failed for chat ${chatID}`)
    expect(tries).toBe(1)
    release()
    expect((await archived).ok).toBe(true)
    expect((await store.chat(chatID))?.status).toBe("archived")
    // The archive read the runs itself. A read of the archived chat runs no try.
    const afterArchive = tries
    expect((await open()).ok).toBe(true)
    expect(tries).toBe(afterArchive)
  } finally {
    release()
    router.restore()
    await store.close()
    await rm(root, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
}, 60_000)

// Every chat's try waited in one queue, so a broken chat whose try hung kept every other broken chat
// from answering. Each chat is now tried on its own.
test("a chat whose recovery try hangs keeps no other chat waiting", async () => {
  const root = await repository()
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-data-"))
  let store = await connectLocalStore({ directory: dataDir })
  const router = installOpenRouterStub()
  process.env.OPENCODE_ARENA = "1"
  process.env.OPENCODE_ARENA_RECOVERY_RETRY_MS = "0"
  setStoreForTest(store)
  let release = () => {}
  try {
    const head = (await $`git rev-parse HEAD`.cwd(root).text()).trim()
    const hung = await openChat(root, "Hung")
    const other = await openChat(root, "Other")
    // Their winners' runs are gone, so recovery fails for both.
    const hungTurnID = await seedTurn(store, root, hung, "cleanup_pending", {
      resultingCanonicalSHA: head,
      canonicalUserMessageID: "message-gone",
    })
    await seedTurn(store, root, other, "cleanup_pending", {
      resultingCanonicalSHA: head,
      canonicalUserMessageID: "message-gone",
    })
    await store.close()

    store = await connectLocalStore({ directory: dataDir })
    setStoreForTest(store)
    const open = (chatID: string) => arenaRequest(inProject(`/arena/chats/${chatID}`, root), { headers })
    expect((await open(other)).ok).toBe(false)
    // The next try of the first chat hangs on its runs.
    const held = new Promise<void>((resolve) => (release = resolve))
    const runsForTurn = store.runsForTurn.bind(store)
    store.runsForTurn = async (id: string) => {
      if (id === hungTurnID) await held
      return runsForTurn(id)
    }
    const hanging = open(hung)
    await Bun.sleep(200)
    const answered = await Promise.race([open(other).then(() => true), Bun.sleep(3_000).then(() => false)])
    expect(answered).toBe(true)
    release()
    expect((await hanging).ok).toBe(false)
  } finally {
    release()
    router.restore()
    await store.close()
    await rm(root, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
}, 60_000)

// With the project folder there but its Git broken, archive removed the worktrees with Git and failed
// ("Worktrees are only supported for git projects"). Git cannot run there, as in a folder that is gone,
// so the worktrees go with the rest of the chat's directory.
test("archive takes a chat whose checkout's Git is broken, and deletes its worktrees", async () => {
  const root = await repository()
  const elsewhere = await repository()
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-data-"))
  let store = await connectLocalStore({ directory: dataDir })
  const router = installOpenRouterStub()
  process.env.OPENCODE_ARENA = "1"
  process.env.OPENCODE_ARENA_CLEANUP_RETRY_MS = "100"
  setStoreForTest(store)
  try {
    const chatID = await openChat(root, "Cleanup whose Git is broken")
    const otherChat = await openChat(elsewhere, "Another project")
    const head = (await $`git rev-parse HEAD`.cwd(root).text()).trim()
    const turnID = await seedTurn(store, root, chatID, "cleanup_pending", {
      resultingCanonicalSHA: head,
      canonicalUserMessageID: "message-a",
      gitApplication: { state: "applied", resultCommit: head },
    })
    const worktree = path.join(poolOf(root, chatID), "a")
    await mkdir(worktree, { recursive: true })
    await writeFile(path.join(worktree, "winner.txt"), "winner\n")
    await seedWinner(store, turnID, worktree, head)
    await store.close()

    await rename(path.join(root, ".git"), path.join(root, ".git-broken"))
    store = await connectLocalStore({ directory: dataDir })
    setStoreForTest(store)
    expect((await arenaRequest(inProject(`/arena/chats/${otherChat}`, elsewhere), { headers })).ok).toBe(true)
    await Bun.sleep(500)
    expect((await store.turn(turnID))?.state).toBe("cleanup_pending")

    const { canonicalSessionID } = (await store.chat(chatID))!
    const archived = await arenaRequest(inProject(`/arena/sessions/${canonicalSessionID}/archive`, root), {
      method: "POST",
      headers,
      body: "{}",
    })
    expect(await archived.text()).not.toContain("only supported for git projects")
    expect(archived.ok).toBe(true)
    expect((await store.chat(chatID))?.status).toBe("archived")
    expect(await exists(poolOf(root, chatID))).toBe(false)
  } finally {
    delete process.env.OPENCODE_ARENA_CLEANUP_RETRY_MS
    router.restore()
    await store.close()
    await rm(root, { recursive: true, force: true })
    await rm(elsewhere, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
}, 60_000)

// An archive that failed after it took the turn had deleted the winner's session and ended the cleanup's
// tries already, so with Git back the chat stayed on "Applying selected result" until a restart, and
// then could not finish. The winner goes last now, and the tries go on until the chat is archived.
test("an archive that fails keeps the winner and the cleanup's tries", async () => {
  const root = await repository()
  const elsewhere = await repository()
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-data-"))
  let store = await connectLocalStore({ directory: dataDir })
  const router = installOpenRouterStub()
  process.env.OPENCODE_ARENA = "1"
  process.env.OPENCODE_ARENA_CLEANUP_RETRY_MS = "100"
  setStoreForTest(store)
  const updateRun = store.updateRun.bind(store)
  try {
    const chatID = await openChat(root, "Archive that fails")
    const otherChat = await openChat(elsewhere, "Another project")
    const winnerSession = await newSession(root, "Winner")
    const head = (await $`git rev-parse HEAD`.cwd(root).text()).trim()
    const turnID = await seedTurn(store, root, chatID, "cleanup_pending", {
      resultingCanonicalSHA: head,
      canonicalUserMessageID: "message-a",
      gitApplication: { state: "applied", resultCommit: head },
    })
    for (const side of ["a", "b"] as const) {
      const worktree = path.join(poolOf(root, chatID), side)
      await mkdir(worktree, { recursive: true })
      await seedRun(store, turnID, side, worktree, head, side === "a" ? { rootSessionID: winnerSession } : {})
    }
    await store.close()

    await rename(path.join(root, ".git"), path.join(root, ".git-broken"))
    store = await connectLocalStore({ directory: dataDir })
    setStoreForTest(store)
    expect((await arenaRequest(inProject(`/arena/chats/${otherChat}`, elsewhere), { headers })).ok).toBe(true)
    await Bun.sleep(500)
    expect((await store.turn(turnID))?.state).toBe("cleanup_pending")

    // The archive fails at the winner, once the loser is removed.
    const failing = store.updateRun.bind(store)
    store.updateRun = async (id, patch) => {
      if (patch.worktreeRemovedAt && id === "run-a") throw new Error("Disk full")
      return failing(id, patch)
    }
    const { canonicalSessionID } = (await store.chat(chatID))!
    const archived = await arenaRequest(inProject(`/arena/sessions/${canonicalSessionID}/archive`, root), {
      method: "POST",
      headers,
      body: "{}",
    })
    expect(archived.ok).toBe(false)
    store.updateRun = failing
    expect((await store.chat(chatID))?.status).not.toBe("archived")
    expect((await store.run("run-b"))?.worktreeRemovedAt).toBeDefined()
    // The winner keeps its sessions, which a Retry copies its transcript from.
    expect((await store.run("run-a"))?.worktreeRemovedAt).toBeUndefined()
    expect((await arenaRequest(inProject(`/api/session/${winnerSession}`, root), { headers })).ok).toBe(true)

    // With Git back, the tries finish the cleanup without a restart.
    await rename(path.join(root, ".git-broken"), path.join(root, ".git"))
    await waitForTurn(store, turnID, "complete")
  } finally {
    delete process.env.OPENCODE_ARENA_CLEANUP_RETRY_MS
    store.updateRun = updateRun
    router.restore()
    await store.close()
    await rm(root, { recursive: true, force: true })
    await rm(elsewhere, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
}, 60_000)

/**
 * A chat of `root` whose apply a quit cut off and whose recovery fails: the winner (a commit that
 * adds `winner.txt`) half written, the developer's `notes.txt` only in the apply's snapshot.
 */
async function seedCutOffApply(store: Store, root: string, dataDir: string) {
  const chatID = await openChat(root, "Cut off mid-apply")
  const head = (await $`git rev-parse HEAD`.cwd(root).text()).trim()
  const turnID = await seedTurn(store, root, chatID, "applying")
  const blob = path.join(dataDir, "winner-blob")
  await writeFile(blob, "half applied\n")
  const winnerIndex = path.join(dataDir, "winner-index")
  const inWinner = { ...process.env, GIT_INDEX_FILE: winnerIndex }
  await $`git read-tree HEAD`.cwd(root).env(inWinner).quiet()
  const winnerBlob = (await $`git hash-object -w ${blob}`.cwd(root).text()).trim()
  await $`git update-index --add --cacheinfo 100644,${winnerBlob},winner.txt`.cwd(root).env(inWinner).quiet()
  const winnerTree = (await $`git write-tree`.cwd(root).env(inWinner).text()).trim()
  const winnerCommit = (await $`git commit-tree ${winnerTree} -p ${head} -m winner`.cwd(root).text()).trim()
  // Its winner's transcript was never archived and its session is gone, so recovery fails.
  await seedRun(store, turnID, "a", path.join(poolOf(root, chatID), "a"), head, {
    finalCommit: winnerCommit,
    archiveComplete: false,
    transcriptArchiveID: undefined,
    worktreeRemovedAt: new Date(),
  })
  // The apply's snapshot of the developer's changes, then the checkout as the quit left it.
  await writeFile(path.join(root, "notes.txt"), "developer notes\n")
  const index = path.join(dataDir, "snapshot-index")
  await $`git read-tree HEAD`
    .cwd(root)
    .env({ ...process.env, GIT_INDEX_FILE: index })
    .quiet()
  await $`git add -A`
    .cwd(root)
    .env({ ...process.env, GIT_INDEX_FILE: index })
    .quiet()
  const working = (
    await $`git write-tree`
      .cwd(root)
      .env({ ...process.env, GIT_INDEX_FILE: index })
      .text()
  ).trim()
  const indexTree = (await $`git write-tree`.cwd(root).text()).trim()
  const safetyRef = `${refRoot((await store.turn(turnID))!)}/public-safety`
  const safety = (await $`git commit-tree ${working} -p ${head} -m safety`.cwd(root).text()).trim()
  const indexSnapshot = (await $`git commit-tree ${indexTree} -p ${head} -m index`.cwd(root).text()).trim()
  await $`git update-ref ${safetyRef} ${safety}`.cwd(root).quiet()
  await $`git update-ref ${safetyRef}-index ${indexSnapshot}`.cwd(root).quiet()
  await rm(path.join(root, "notes.txt"))
  await writeFile(path.join(root, "winner.txt"), "half applied\n")
  return { chatID, turnID, safetyRef }
}

/** What an archive must leave as it found it: the branch, the index, the status, the files and the turn's safety refs. */
async function checkoutState(root: string) {
  const git = (args: string[]) => $`git ${args}`.cwd(root).nothrow().quiet().text()
  const files: Record<string, string | undefined> = {}
  for (const name of [".gitignore", "app.txt", "later.log", "later.txt", "notes.txt", "opencode.json", "winner.txt"]) {
    const file = path.join(root, name)
    files[name] = (await exists(file))
      ? `${((await stat(file)).mode & 0o777).toString(8)} ${await readFile(file, "utf8")}`
      : undefined
  }
  return {
    head: await git(["rev-parse", "HEAD"]),
    branch: await git(["symbolic-ref", "-q", "HEAD"]),
    index: await git(["ls-files", "-s"]),
    // Archive deletes the chat's own worktrees, which live under `.agent-duel`.
    status: (await git(["status", "--porcelain", "--untracked-files=all"]))
      .split("\n")
      .filter((line) => !line.includes(".agent-duel"))
      .join("\n"),
    files,
    safetyRefs: (await git(["for-each-ref", "--format=%(refname) %(objectname)", "refs/battles"]))
      .split("\n")
      .filter((line) => line.includes("public-safety")),
  }
}

/** What the developer did after the cut-off: a staged edit edited again, new files, a mode, one ignored by the winner's rules only. */
async function editedSince(root: string) {
  await writeFile(path.join(root, "app.txt"), "app, staged after\n")
  await $`git add app.txt`.cwd(root).quiet()
  await writeFile(path.join(root, "app.txt"), "app, edited after\n")
  await writeFile(path.join(root, "later.txt"), "new after\n")
  await chmod(path.join(root, "later.txt"), 0o755)
  await chmod(path.join(root, "opencode.json"), 0o755)
  await writeFile(path.join(root, "later.log"), "ignored by the winner's rules\n")
}

// Archive put a cut-off apply's checkout back from the snapshot. That reset and cleaned the whole
// checkout, so what the developer did since (a staged edit, a new file, a mode, a file only the
// winner's rules ignore, a branch) could go. Archive now leaves the checkout and the snapshot's refs
// as they are, and so do a restart and an unarchive after it: the turn archive leaves unfinished is
// no chat's active turn, and recovery reads no other.
test.each([
  { name: "edited, staged and added files", since: editedSince, after: "nothing" },
  {
    name: "a commit on another branch",
    since: async (root: string) => {
      await $`git switch -q -c after-cut-off`.cwd(root).quiet()
      await writeFile(path.join(root, "app.txt"), "app, committed after\n")
      await $`git commit -q -am "developer: after the cut-off"`.cwd(root).quiet()
    },
    after: "nothing",
  },
  { name: "then a restart", since: editedSince, after: "restart" },
  { name: "then unarchive, a restart and opening the chat", since: editedSince, after: "unarchive" },
])(
  "archive of a chat that cannot recover leaves a cut-off apply's checkout and safety refs as they are ($name)",
  async ({ since, after }) => {
    const root = await repository()
    await writeFile(path.join(root, "app.txt"), "app\n")
    await writeFile(path.join(root, ".gitignore"), "")
    await $`git add app.txt .gitignore`.cwd(root).quiet()
    await $`git commit -m "test: a tracked file"`.cwd(root).quiet()
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-data-"))
    let store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)
    try {
      const { chatID, turnID } = await seedCutOffApply(store, root, dataDir)
      // The winner's ignore rules, half applied with the rest.
      await writeFile(path.join(root, ".gitignore"), "*.log\n")
      await store.close()

      store = await connectLocalStore({ directory: dataDir })
      setStoreForTest(store)
      const opened = await arenaRequest(inProject(`/arena/chats/${chatID}`, root), { headers })
      expect(await opened.text()).toContain(`Arena startup recovery failed for chat ${chatID}`)
      await since(root)
      const before = await checkoutState(root)
      expect(before.safetyRefs).toHaveLength(2)
      expect(before.files["winner.txt"]).toBe("644 half applied\n")

      const { canonicalSessionID } = (await store.chat(chatID))!
      const archived = await arenaRequest(inProject(`/arena/sessions/${canonicalSessionID}/archive`, root), {
        method: "POST",
        headers,
        body: "{}",
      })
      expect(archived.ok).toBe(true)
      expect((await store.chat(chatID))?.status).toBe("archived")
      expect(await checkoutState(root)).toEqual(before)
      if (after === "nothing") return

      if (after === "unarchive") {
        const unarchived = await arenaRequest(inProject(`/arena/sessions/${canonicalSessionID}/unarchive`, root), {
          method: "POST",
          headers,
          body: "{}",
        })
        expect(unarchived.ok).toBe(true)
        expect((await store.chat(chatID))?.status).toBe("ready")
      }
      await store.close()
      store = await connectLocalStore({ directory: dataDir })
      setStoreForTest(store)
      const reopened = await arenaRequest(inProject(`/arena/chats/${chatID}`, root), { headers })
      expect(reopened.ok).toBe(true)
      // Recovery clears an archived chat's worktrees in the background.
      await Bun.sleep(1_000)
      expect((await store.turn(turnID))?.state).toBe("applying")
      expect(await checkoutState(root)).toEqual(before)
    } finally {
      router.restore()
      await store.close()
      await rm(root, { recursive: true, force: true })
      await rm(dataDir, { recursive: true, force: true })
    }
  },
  60_000,
)

const tenLines = (first: string, last: string) =>
  [first, "2", "3", "4", "5", "6", "7", "8", "9", last].join("\n") + "\n"
const git = (root: string, args: string[]) =>
  $`git ${args}`
    .cwd(root)
    .quiet()
    .nothrow()
    .text()
    .then((text) => text.trim())

/**
 * A chat whose apply a quit cut off once the checkout was written, left by the real apply: the winner
 * rewrites the first line of `shared.txt`, adds `winner.txt` and ignores `*.log`. The developer's
 * `notes.txt` was in the checkout before the vote. The winner's run is saved, so recovery can apply it.
 * With `commits` the apply moves the branch to the winner's commit; with `staged` it stages the
 * winner's changes; otherwise they land as edits in the files.
 */
async function cutOffApply(
  store: Store,
  root: string,
  before?: (root: string) => Promise<unknown>,
  { commits = false, staged = false } = {},
) {
  await writeFile(path.join(root, "app.txt"), "app\n")
  await writeFile(path.join(root, "shared.txt"), tenLines("1", "10"))
  await writeFile(path.join(root, ".gitignore"), "")
  await $`git add app.txt shared.txt .gitignore`.cwd(root).quiet()
  await $`git commit -q -m "test: project files"`.cwd(root).quiet()
  // A branch the developer can switch to, one commit away from this one.
  const branch = await git(root, ["branch", "--show-current"])
  await $`git switch -q -c other`.cwd(root).quiet()
  await writeFile(path.join(root, "other.txt"), "other\n")
  await $`git add other.txt`.cwd(root).quiet()
  await $`git commit -q -m "test: another branch"`.cwd(root).quiet()
  await $`git switch -q ${branch}`.cwd(root).quiet()
  const head = await git(root, ["rev-parse", "HEAD"])
  const headTree = await git(root, ["rev-parse", "HEAD^{tree}"])

  const chatID = await openChat(root, "Cut off mid-apply")
  const turnID = await seedTurn(store, root, chatID, "applying")
  // The winner's result, built beside the checkout.
  const winner = await realpath(await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-winner-")))
  await $`git worktree add -q --detach ${winner} ${head}`.cwd(root).quiet()
  await writeFile(path.join(winner, "shared.txt"), tenLines("1 winner", "10"))
  await writeFile(path.join(winner, "winner.txt"), "winner\n")
  await writeFile(path.join(winner, ".gitignore"), "*.log\n")
  await $`git add -A`.cwd(winner).quiet()
  await $`git commit -q -m winner`.cwd(winner).quiet()
  const resultCommit = await git(winner, ["rev-parse", "HEAD"])
  await $`git worktree remove --force ${winner}`.cwd(root).quiet()
  await store.sessionArchives.insertOne({ _id: "archive-a", runID: "run-a", artifactIDs: ["artifact-a"] } as never)
  await store.artifacts.insertOne({ _id: "artifact-a" } as never)
  await store.runs.insertOne({
    _id: "run-a",
    turnID,
    side: "a",
    worktree: winner,
    rootSessionID: "ses_run_a",
    descendantSessionIDs: [],
    sourceCanonicalSessionID: "ses_canonical",
    assignment: contestant("a"),
    worktreeName: path.basename(winner),
    portAliases: {},
    services: [],
    retention: "none",
    runState: "complete",
    durationMs: 1_000,
    selectable: true,
    retries: [],
    permissionOutcomes: [],
    questionOutcomes: [],
    toolCount: 0,
    testCommands: [],
    createdAt: new Date(),
    updatedAt: new Date(),
    finalCommit: resultCommit,
    finalIndexTree: headTree,
    branchAtRun: branch,
    archiveComplete: true,
    transcriptArchiveID: "archive-a",
  } as never)
  await store.updateTurn(turnID, { gitApplication: { state: "pending", resultCommit, branch } })

  // What the developer had in the checkout at the vote, then the apply itself, kept from finishing.
  await writeFile(path.join(root, "notes.txt"), "developer notes\n")
  await before?.(root)
  const safetyRef = `${refRoot((await store.turn(turnID))!)}/public-safety`
  await Effect.runPromise(
    promoteWinnerState({
      canonical: root,
      expectedBranch: branch,
      frozenHead: head,
      baseWorkingTree: head,
      baseIndexTree: head,
      resultCommit,
      finalIndexTree: commits || staged ? await git(root, ["rev-parse", `${resultCommit}^{tree}`]) : headTree,
      ...(commits ? { checkoutAction: { action: "agent" as const, agent: resultCommit } } : {}),
      safetyRef,
      retainSafetyRef: true,
    }).pipe(Effect.provide(LayerNode.compile(LayerNode.group([Git.node])))),
  )
  return { chatID, turnID, safetyRef, branch, head }
}

type Checkout = Awaited<ReturnType<typeof checkout>>

/** The branch, the index, the status and the files, as the developer sees the checkout. */
async function checkout(root: string) {
  const files: Record<string, string | undefined> = {}
  for (const name of [
    ".gitignore",
    "app.txt",
    "later.log",
    "later.txt",
    "notes.txt",
    "other.txt",
    "shared.txt",
    "winner.txt",
  ]) {
    const file = path.join(root, name)
    files[name] = await stat(file).then(
      async (found) => `${(found.mode & 0o777).toString(8)} ${await readFile(file, "utf8")}`,
      () => undefined,
    )
  }
  return {
    branch: await git(root, ["symbolic-ref", "-q", "--short", "HEAD"]),
    head: await git(root, ["rev-parse", "HEAD"]),
    branches: await git(root, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"]),
    subject: await git(root, ["log", "-1", "--format=%s"]),
    index: await git(root, ["ls-files", "-v", "-s"]),
    status: (await git(root, ["status", "--porcelain", "--untracked-files=all"]))
      .split("\n")
      .filter((line) => !line.includes(".agent-duel"))
      .join("\n"),
    files,
  }
}

/** Reopens the app over `dataDir`, opens the chat, and holds the apply recovery starts again once the restore is done. */
async function reopenAfterRestore(dataDir: string, root: string, chatID: string) {
  const store = await connectLocalStore({ directory: dataDir })
  const resumed = holdTransition(store, "applying")
  setStoreForTest(store)
  const opened = await arenaRequest(inProject(`/arena/chats/${chatID}`, root), { headers })
  return { store, resumed, opened }
}

const safetyRefs = (root: string) =>
  git(root, ["for-each-ref", "--format=%(refname)", "refs/battles/*/*/public-safety*"])

/** The checkout before the vote, with the developer's work done since: the apply's own writes are gone. */
function putBack(state: Checkout, shared = tenLines("1", "10")) {
  expect(state.files["shared.txt"]).toBe(`644 ${shared}`)
  expect(state.files["winner.txt"]).toBeUndefined()
  expect(state.files[".gitignore"]).toBe("644 ")
  expect(state.files["notes.txt"]).toBe("644 developer notes\n")
}

/** The winner applied over the developer's work. */
function applied(state: Checkout, shared = tenLines("1 winner", "10")) {
  expect(state.files["shared.txt"]).toBe(`644 ${shared}`)
  expect(state.files["winner.txt"]).toBe("644 winner\n")
  expect(state.files[".gitignore"]).toBe("644 *.log\n")
  expect(state.files["notes.txt"]).toBe("644 developer notes\n")
}

const onBranch = (state: Checkout) => {
  expect(state.branch).toBe("main")
  expect(state.subject).toBe("test: project files")
}

// Recovery puts a cut-off apply's checkout back before it applies the winner again. It reset the
// checkout to the commit the apply started from and cleaned it, so what was done in the project after
// the quit went too: edits, new and staged files, modes, commits, and files only the winner's
// half-written ignore rules covered. It now puts back only what the apply wrote.
test.each([
  {
    name: "an edit to a file the apply did not touch",
    since: (root: string) => writeFile(path.join(root, "app.txt"), "app, edited after\n"),
    kept: (state: Checkout) => {
      onBranch(state)
      expect(state.files["app.txt"]).toBe("644 app, edited after\n")
    },
  },
  {
    name: "a local edit hidden by skip-worktree on an unrelated file",
    since: async (root: string) => {
      await $`git update-index --skip-worktree -- app.txt`.cwd(root).quiet()
      await writeFile(path.join(root, "app.txt"), "local settings\n")
    },
    kept: (state: Checkout) => {
      expect(state.files["app.txt"]).toBe("644 local settings\n")
      expect(state.index).toMatch(/^S .*\tapp\.txt$/m)
    },
  },
  {
    name: "a new file",
    since: (root: string) => writeFile(path.join(root, "later.txt"), "new after\n"),
    kept: (state: Checkout) => expect(state.files["later.txt"]).toBe("644 new after\n"),
  },
  {
    name: "a staged change",
    since: async (root: string) => {
      await writeFile(path.join(root, "app.txt"), "app, staged after\n")
      await $`git add app.txt`.cwd(root).quiet()
    },
    kept: (state: Checkout) => {
      expect(state.files["app.txt"]).toBe("644 app, staged after\n")
      expect(state.status.split("\n")).toContain("M  app.txt")
    },
  },
  {
    name: "a mode change",
    since: (root: string) => chmod(path.join(root, "app.txt"), 0o755),
    kept: (state: Checkout) => expect(state.files["app.txt"]).toBe("755 app\n"),
  },
  {
    name: "a commit on the branch",
    since: async (root: string) => {
      await writeFile(path.join(root, "app.txt"), "app, committed after\n")
      await $`git commit -q -m ${"developer: after the cut-off"} -- app.txt`.cwd(root).quiet()
    },
    kept: (state: Checkout) => {
      expect(state.branch).toBe("main")
      expect(state.subject).toBe("developer: after the cut-off")
      expect(state.files["app.txt"]).toBe("644 app, committed after\n")
    },
  },
  {
    name: "a file only the winner's ignore rules cover",
    since: (root: string) => writeFile(path.join(root, "later.log"), "ignored by the winner's rules\n"),
    kept: (state: Checkout) => expect(state.files["later.log"]).toBe("644 ignored by the winner's rules\n"),
  },
  {
    name: "an edit, when the quit came before the apply wrote some of its files",
    cut: async (root: string) => {
      await writeFile(path.join(root, "shared.txt"), tenLines("1", "10"))
      await rm(path.join(root, "winner.txt"))
    },
    since: (root: string) => writeFile(path.join(root, "app.txt"), "app, edited after\n"),
    kept: (state: Checkout) => expect(state.files["app.txt"]).toBe("644 app, edited after\n"),
  },
])(
  "recovery of a cut-off apply undoes only what the apply wrote, and keeps $name",
  async ({ since, kept, cut }) => {
    const root = await repository()
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-data-"))
    let store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)
    let release = () => {}
    try {
      const { chatID, turnID } = await cutOffApply(store, root)
      await cut?.(root)
      await store.close()
      // With the app closed, the developer goes on in the project.
      await since(root)

      const reopened = await reopenAfterRestore(dataDir, root, chatID)
      store = reopened.store
      release = reopened.resumed.release
      expect(reopened.opened.ok).toBe(true)
      await reopened.resumed.reached
      // Put back, and the apply not started again yet.
      const restored = await checkout(root)
      putBack(restored)
      kept(restored)
      expect(await safetyRefs(root)).toBe("")

      reopened.resumed.release()
      await waitForTurn(store, turnID, "complete")
      const after = await checkout(root)
      applied(after)
      kept(after)
    } finally {
      release()
      router.restore()
      await store.close()
      await rm(root, { recursive: true, force: true })
      await rm(dataDir, { recursive: true, force: true })
    }
  },
  60_000,
)

test("recovery reapplies a winner merged with the developer's earlier edit", async () => {
  const root = await repository()
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-data-"))
  let store = await connectLocalStore({ directory: dataDir })
  const router = installOpenRouterStub()
  process.env.OPENCODE_ARENA = "1"
  setStoreForTest(store)
  let release = () => {}
  try {
    const { chatID, turnID } = await cutOffApply(store, root, (root) =>
      writeFile(path.join(root, "shared.txt"), tenLines("1", "10 developer")),
    )
    expect((await checkout(root)).files["shared.txt"]).toBe(`644 ${tenLines("1 winner", "10 developer")}`)
    await store.close()

    const reopened = await reopenAfterRestore(dataDir, root, chatID)
    store = reopened.store
    release = reopened.resumed.release
    expect(reopened.opened.ok).toBe(true)
    await reopened.resumed.reached
    const restored = await checkout(root)
    putBack(restored, tenLines("1", "10 developer"))
    expect(await safetyRefs(root)).toBe("")

    reopened.resumed.release()
    await waitForTurn(store, turnID, "complete")
    applied(await checkout(root), tenLines("1 winner", "10 developer"))
  } finally {
    release()
    router.restore()
    await store.close()
    await rm(root, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
}, 60_000)

// A file the developer changed before the vote, that the apply merged, and that they changed again
// after the quit: either copy put back loses the other. A commit that took the apply's half-written
// files along made them the developer's. Recovery then puts nothing back, keeps the snapshot, and
// settles the turn on the callout for an apply it could not undo, naming the files. The chat answers;
// an earlier try at this restore left it unrecovered with only a log line. Both of the callout's actions
// put the checkout back first, so both are refused the same way, and go through once the file is back
// as it was before the apply. A Retry then applies the winner over what was done since.
test.each([
  {
    name: "an older apply without a record",
    since: async (root: string, safetyRef: string) => {
      await $`git update-ref -d ${safetyRef}-applied`.cwd(root).quiet()
      await $`git update-ref -d ${safetyRef}-applied-index`.cwd(root).quiet()
      await writeFile(path.join(root, "app.txt"), "staged after")
      await $`git add app.txt`.cwd(root).quiet()
      await writeFile(path.join(root, "app.txt"), "unstaged after")
    },
    named: ["apply record is incomplete"],
  },
  {
    name: "a file changed before, by and after it",
    before: (root: string) => writeFile(path.join(root, "shared.txt"), tenLines("1", "10 developer")),
    since: (root: string) => writeFile(path.join(root, "shared.txt"), tenLines("1 winner", "10 developer, again")),
    named: ["shared.txt"],
  },
  {
    name: "a commit that took its half-written files along",
    since: (root: string) => $`git commit -q -am ${"developer: everything"}`.cwd(root).quiet(),
    named: [".gitignore", "shared.txt"],
  },
])(
  "recovery of a cut-off apply over $name keeps the checkout and says which files",
  async ({ before, since, named }) => {
    const root = await repository()
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-data-"))
    let store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)
    let release = () => {}
    try {
      const { chatID, turnID, safetyRef } = await cutOffApply(store, root, before)
      await store.close()
      await since(root, safetyRef)
      await writeFile(path.join(root, "later.txt"), "new after\n")
      const left = await checkout(root)
      const refs = await safetyRefs(root)

      const reopened = await reopenAfterRestore(dataDir, root, chatID)
      store = reopened.store
      release = reopened.resumed.release
      expect(reopened.opened.ok).toBe(true)
      const turn = await waitForTurn(store, turnID, "application_failed")
      expect(reopened.resumed.moves).toEqual([`${turnID} application_failed`])
      expect(turn.gitApplication?.state).toBe("manual")
      expect(turn.gitApplication?.partial).toEqual({ expectedBranch: "main" })
      for (const file of named) expect(turn.gitApplication?.reason).toContain(file)
      expect(turn.gitApplication?.reason).toContain(safetyRef)
      expect(await checkout(root)).toEqual(left)
      expect(await safetyRefs(root)).toBe(refs)

      const resolve = (mode?: string) =>
        arenaRequest(inProject(`/arena/turns/${encodeURIComponent(turnID)}/retry-resolution`, root), {
          method: "POST",
          headers,
          body: JSON.stringify(mode ? { mode } : {}),
        })
      for (const mode of ["restore_workspace", "discard_winner"]) {
        const refused = await resolve(mode)
        expect(refused.ok).toBe(false)
        expect(await refused.text()).toContain(named[0]!)
      }
      expect(await checkout(root)).toEqual(left)
      expect((await store.turn(turnID))?.state).toBe("application_failed")
      if (!before) return

      // Back as it was before the apply, the restore goes through and keeps the rest.
      await $`git restore --source=${safetyRef} -- shared.txt`.cwd(root).quiet()
      expect((await resolve("restore_workspace")).ok).toBe(true)
      const restored = await checkout(root)
      putBack(restored, tenLines("1", "10 developer"))
      expect(restored.files["later.txt"]).toBe("644 new after\n")
      expect(await safetyRefs(root)).toBe("")

      release()
      expect((await resolve()).ok).toBe(true)
      await waitForTurn(store, turnID, "complete")
      const after = await checkout(root)
      applied(after, tenLines("1 winner", "10 developer"))
      expect(after.files["later.txt"]).toBe("644 new after\n")
    } finally {
      release()
      router.restore()
      await store.close()
      await rm(root, { recursive: true, force: true })
      await rm(dataDir, { recursive: true, force: true })
    }
  },
  60_000,
)

test("Retry after a failed apply never rewinds a branch created since the failure", async () => {
  const root = await repository()
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "arena-apply-retry-data-"))
  const store = await connectLocalStore({ directory: dataDir })
  const router = installOpenRouterStub()
  process.env.OPENCODE_ARENA = "1"
  setStoreForTest(store)
  try {
    const { turnID, branch, head } = await cutOffApply(store, root, undefined, { commits: true })
    const turn = await store.turn(turnID)
    await store.updateTurn(turnID, { gitApplication: { ...turn?.gitApplication, state: "failed" } })
    await store.transitionTurn(turnID, "application_failed")
    await $`git switch -q -c later`.cwd(root).quiet()
    const left = await checkout(root)
    const refs = await safetyRefs(root)
    const retry = (mode?: string) =>
      arenaRequest(inProject(`/arena/turns/${encodeURIComponent(turnID)}/retry-resolution`, root), {
        method: "POST",
        headers,
        body: JSON.stringify(mode ? { mode } : {}),
      })

    expect((await retry()).ok).toBe(true)
    const failed = await waitForTurn(store, turnID, "application_failed")
    expect(await checkout(root)).toEqual(left)
    expect(await safetyRefs(root)).toBe(refs)
    expect(failed.gitApplication?.partial).toEqual({ expectedBranch: branch })
    expect(failed.gitApplication?.reason).toContain("switched to later")
    expect((await retry("restore_workspace")).ok).toBe(false)
    expect((await retry("discard_winner")).ok).toBe(false)
    expect(await checkout(root)).toEqual(left)
    expect(await safetyRefs(root)).toBe(refs)

    await $`git switch -q ${branch}`.cwd(root).quiet()
    expect((await retry("restore_workspace")).ok).toBe(true)
    expect(await git(root, ["rev-parse", "later"])).toBe(left.head)
    expect(await git(root, ["rev-parse", "HEAD"])).toBe(head)
    putBack(await checkout(root))
    expect(await safetyRefs(root)).toBe("")
  } finally {
    router.restore()
    await store.close()
    await rm(root, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
}, 60_000)

test("Retry in a project with a damaged new worktree leaves the developer's cherry-pick alone", async () => {
  const root = await repository()
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "arena-apply-retry-data-"))
  const store = await connectLocalStore({ directory: dataDir })
  const router = installOpenRouterStub()
  process.env.OPENCODE_ARENA = "1"
  setStoreForTest(store)
  try {
    const { turnID } = await cutOffApply(store, root)
    await store.updateTurn(turnID, { gitApplication: { state: "conflicted", conflicts: [] } })
    await store.transitionTurn(turnID, "application_failed")
    await $`git update-ref CHERRY_PICK_HEAD other`.cwd(root).quiet()
    await $`git worktree add -q --detach copy`.cwd(root).quiet()
    await writeFile(path.join(root, ".git/worktrees/copy/commondir"), "")

    const retried = await arenaRequest(inProject(`/arena/turns/${encodeURIComponent(turnID)}/retry-resolution`, root), {
      method: "POST",
      headers,
      body: "{}",
    })
    expect(retried.ok).toBe(true)
    await waitForTurn(store, turnID, "application_failed")
    // Refused before the retry settles what the last attempt left, which ends a cherry-pick too.
    expect(await git(root, ["rev-parse", "CHERRY_PICK_HEAD"])).toBe(await git(root, ["rev-parse", "other"]))
  } finally {
    router.restore()
    await store.close()
    await rm(root, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
}, 60_000)

// Recovery writes only to a checkout that is where the apply left it: on the branch it started on or
// switched to, with no merge, rebase, cherry-pick or revert part way through, the index unlocked, and
// no commit since over the paths it writes. Otherwise it cannot be sure what it would undo. It moved
// the original branch back and staged the winner's changes reversed on the branch checked out since,
// wrote under a merge or a rebase before the apply stopped on it, and wrote files before it failed on
// the lock. Now it changes nothing and the turn waits on the partial apply callout with the reason.
// Once the checkout is back where the apply left it, Restore goes through.
test.each([
  {
    name: "the checkout was switched to another branch",
    since: (root: string) => $`git switch -q other`.cwd(root).quiet(),
    reason: "switched to other",
    back: (root: string) => $`git switch -q main`.cwd(root).quiet(),
  },
  {
    name: "a new branch was made from the winner's commit",
    commits: true,
    since: (root: string) => $`git switch -q -c later`.cwd(root).quiet(),
    reason: "switched to later",
    back: (root: string) => $`git switch -q main`.cwd(root).quiet(),
  },
  {
    name: "HEAD was detached at the winner's commit",
    commits: true,
    since: (root: string) => $`git switch -q --detach`.cwd(root).quiet(),
    reason: "switched to a detached HEAD",
  },
  {
    name: "a merge was started",
    since: (root: string) => $`git merge -q --no-ff --no-commit other`.cwd(root).quiet(),
    reason: "a merge was started",
    back: (root: string) => $`git merge --abort`.cwd(root).quiet(),
  },
  {
    name: "a rebase was started",
    commits: true,
    since: (root: string) => $`git rebase --exec false HEAD~1`.cwd(root).quiet().nothrow(),
    reason: "a rebase was started",
  },
  ...["index.lock", "HEAD.lock", "refs/heads/main.lock", "packed-refs.lock"].map((lock) => ({
    name: `Git holds ${lock}`,
    commits: lock !== "index.lock",
    since: (root: string) => writeFile(path.join(root, ".git", lock), ""),
    reason: lock,
    back: (root: string) => rm(path.join(root, ".git", lock)),
  })),
  ...["skip-worktree", "assume-unchanged"].map((flag) => ({
    name: `${flag} hides a local edit`,
    commits: true,
    since: async (root: string) => {
      await $`git update-index ${"--" + flag} -- shared.txt`.cwd(root).quiet()
      await writeFile(path.join(root, "shared.txt"), "private local edits\n")
    },
    reason: "shared.txt",
  })),
  {
    name: "a cherry-pick was started",
    since: (root: string) =>
      $`git cherry-pick -e other`
        .cwd(root)
        .env({ ...process.env, GIT_EDITOR: "false" })
        .quiet()
        .nothrow(),
    reason: "a cherry-pick was started",
  },
  {
    name: "a revert was started",
    since: async (root: string) => {
      await writeFile(path.join(root, "reverted.txt"), "one\n")
      await $`git add reverted.txt`.cwd(root).quiet()
      await $`git commit -q -m one -- reverted.txt`.cwd(root).quiet()
      await writeFile(path.join(root, "reverted.txt"), "two\n")
      await $`git commit -q -m two -- reverted.txt`.cwd(root).quiet()
      // It stops on a conflict, resolved and not committed yet.
      await $`git revert --no-edit HEAD~1`.cwd(root).quiet().nothrow()
      await $`git add reverted.txt`.cwd(root).quiet()
    },
    reason: "a revert was started",
  },
  {
    name: "a commit took in the apply's staged changes",
    staged: true,
    since: (root: string) => $`git commit -q -m ${"developer: the staged files"}`.cwd(root).quiet(),
    reason: ".gitignore, shared.txt, winner.txt changed",
  },
])(
  "recovery of a cut-off apply leaves the checkout as it is when $name",
  async ({ commits, staged, since, reason, back }) => {
    const root = await repository()
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-data-"))
    let store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)
    let release = () => {}
    try {
      const { chatID, turnID, safetyRef } = await cutOffApply(store, root, undefined, { commits, staged })
      await store.close()
      await since(root)
      const left = await checkout(root)
      const refs = await safetyRefs(root)
      expect(refs).toContain(`${safetyRef}-applied`)

      const reopened = await reopenAfterRestore(dataDir, root, chatID)
      store = reopened.store
      release = reopened.resumed.release
      const settled = (turn: TurnDocument) => turn.gitApplication?.state === "manual"
      // Recovery either settles the turn or, having put the checkout back, starts the apply again.
      await Promise.race([reopened.resumed.reached, waitForTurn(store, turnID, "application_failed", settled)]).catch(
        () => undefined,
      )
      expect(await checkout(root)).toEqual(left)
      expect(await safetyRefs(root)).toBe(refs)
      expect(reopened.opened.ok).toBe(true)
      const turn = await waitForTurn(store, turnID, "application_failed", settled)
      expect(reopened.resumed.moves).toEqual([`${turnID} application_failed`])
      expect(turn.gitApplication?.partial).toEqual({ expectedBranch: "main" })
      expect(turn.gitApplication?.reason).toContain(reason)
      expect(turn.gitApplication?.reason).toContain(safetyRef)
      if (!back) return

      await back(root)
      const restored = await arenaRequest(
        inProject(`/arena/turns/${encodeURIComponent(turnID)}/retry-resolution`, root),
        { method: "POST", headers, body: JSON.stringify({ mode: "restore_workspace" }) },
      )
      expect(restored.ok).toBe(true)
      const after = await checkout(root)
      putBack(after)
      onBranch(after)
      expect(await safetyRefs(root)).toBe("")
    } finally {
      release()
      router.restore()
      await store.close()
      await rm(root, { recursive: true, force: true })
      await rm(dataDir, { recursive: true, force: true })
    }
  },
  60_000,
)

// The winner of a chat opened in `web` deletes that folder. The chat couldn't load after a restart once
// the apply removed the empty folder. `late` gets its chat while the vote finishes. `old` has none and goes.
// `db` has none either, but the winner left an ignored `.env.local` there, which the vote brings along.
test("a chat takes the next message after a restart when its winner deleted the folder it is open in", async () => {
  const root = await repository()
  const folder = path.join(root, "web")
  await writeFile(path.join(root, ".gitignore"), ".env*\n")
  for (const name of ["web", "late", "old", "db"]) {
    await mkdir(path.join(root, name))
    await writeFile(path.join(root, name, "file.txt"), "text\n")
  }
  await $`git add -A && git commit -qm folders`.cwd(root).quiet()
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-data-"))
  let store = await connectLocalStore({ directory: dataDir })
  const router = installOpenRouterStub({
    promptCommands: () =>
      'cd "$(git rev-parse --show-toplevel)" && rm -rf web late old db/file.txt && echo KEY=1 > db/.env.local',
  })
  process.env.OPENCODE_ARENA = "1"
  setStoreForTest(store)
  // The engine's own database is in memory in tests, and this one has to outlive it.
  const start = () =>
    Server.listen({ hostname: "127.0.0.1", port: 0, database: { path: path.join(dataDir, "engine.db") } })
  let engine = await start()
  const send = async (chatID: string, prompt: string) => {
    const body = JSON.stringify({ prompt })
    const sent = await arenaRequest(inProject(`/arena/chats/${chatID}/turns`, folder), {
      method: "POST",
      headers,
      body,
    })
    const { turn } = await json<PublicSnapshot>(sent)
    await waitForTurn(store, turn!.id, "awaiting_vote")
    return turn!.id
  }
  try {
    const chatID = await openChat(folder, "Subfolder")
    const turnID = await send(chatID, "Delete the folders.")
    const [move, update] = [store.transitionTurn.bind(store), store.updateTurn.bind(store)]
    let finishing = false
    store.transitionTurn = (async (...args: Parameters<Store["transitionTurn"]>) => {
      const moved = await move(...args)
      finishing = args[1] === "canonicalizing"
      return moved
    }) as Store["transitionTurn"]
    store.updateTurn = (async (...args: Parameters<Store["updateTurn"]>) => {
      if (finishing) {
        finishing = false
        await openChat(path.join(root, "late"), "Late")
      }
      return update(...args)
    }) as Store["updateTurn"]
    const body = JSON.stringify({ vote: "a" })
    await json(await arenaRequest(inProject(`/arena/turns/${turnID}/vote`, folder), { method: "POST", headers, body }))
    await waitForTurn(store, turnID, "complete")
    expect(await exists(path.join(folder, "file.txt"))).toBe(false)
    expect(await exists(path.join(root, "late"))).toBe(true)
    expect(await readFile(path.join(root, "db", ".env.local"), "utf8")).toBe("KEY=1\n")
    expect(await exists(path.join(root, "old"))).toBe(false)

    await engine.stop(true)
    await store.close()
    store = await connectLocalStore({ directory: dataDir })
    setStoreForTest(store)
    engine = await start()
    await send(chatID, "And the next message.")
  } finally {
    await engine.stop(true)
    router.restore()
    await store.close()
    await rm(root, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
}, 60_000)
