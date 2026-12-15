import { $ } from "bun"
import { afterEach, expect, test } from "bun:test"
import { access, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { chatSlug } from "@/arena/domain"
import { refRoot } from "@/arena/git"
import { connectLocalStore } from "@/arena/local-store"
import type { TurnDocument } from "@/arena/records"
import { registry, setStoreForTest } from "@/arena/runtime"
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
    const { canonicalSessionID } = (await store.chat(chatID))!
    const archived = arenaRequest(inProject(`/arena/sessions/${canonicalSessionID}/archive`, root), {
      method: "POST",
      headers,
      body: "{}",
    })
    await Promise.race([reached, Bun.sleep(5_000).then(() => Promise.reject(new Error("archive never held")))])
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
 * adds `winner.txt`) half written, the developer's `notes.txt` only in the apply's snapshot. A
 * `recoverable` one has its winner's transcript archived, so recovery puts the checkout back itself.
 */
async function seedCutOffApply(store: Store, root: string, dataDir: string, recoverable = false) {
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
    ...(recoverable ? {} : { archiveComplete: false, transcriptArchiveID: undefined, worktreeRemovedAt: new Date() }),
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

/** Restart onto the chat `seedCutOffApply` left, open it (recovery fails), then archive it after `meanwhile`. */
async function archiveAfterFailedRecovery(meanwhile: (root: string, safetyRef: string) => Promise<void>) {
  const root = await repository()
  await writeFile(path.join(root, "app.txt"), "app\n")
  await $`git add app.txt`.cwd(root).quiet()
  await $`git commit -m "test: a tracked file"`.cwd(root).quiet()
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-data-"))
  let store = await connectLocalStore({ directory: dataDir })
  const router = installOpenRouterStub()
  process.env.OPENCODE_ARENA = "1"
  setStoreForTest(store)
  const cleanup = async () => {
    router.restore()
    await store.close()
    await rm(root, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
  try {
    const { chatID, safetyRef } = await seedCutOffApply(store, root, dataDir)
    await store.close()

    store = await connectLocalStore({ directory: dataDir })
    setStoreForTest(store)
    const opened = await arenaRequest(inProject(`/arena/chats/${chatID}`, root), { headers })
    expect(await opened.text()).toContain(`Arena startup recovery failed for chat ${chatID}`)
    expect(await exists(path.join(root, "winner.txt"))).toBe(true)
    await meanwhile(root, safetyRef)

    const { canonicalSessionID } = (await store.chat(chatID))!
    const archived = await arenaRequest(inProject(`/arena/sessions/${canonicalSessionID}/archive`, root), {
      method: "POST",
      headers,
      body: "{}",
    })
    const ref = await $`git show-ref --verify --quiet ${safetyRef}`.cwd(root).nothrow().quiet()
    const held = await $`git show-ref --verify --quiet ${safetyRef}-later-edits`.cwd(root).nothrow().quiet()
    return {
      root,
      archived,
      status: (await store.chat(chatID))?.status,
      safetyKept: ref.exitCode === 0,
      heldKept: held.exitCode === 0,
      cleanup,
    }
  } catch (cause) {
    await cleanup()
    throw cause
  }
}

// Recovery puts back what the developer had when a quit cut an apply off, from the snapshot the apply
// took first. Archive took a chat whose recovery failed as it was, so a half-applied winner stayed in
// the checkout and the developer's own changes stayed in the snapshot.
test("archive of a chat that cannot recover puts back a checkout an apply was cut off in", async () => {
  const { root, archived, status, safetyKept, cleanup } = await archiveAfterFailedRecovery(async () => {})
  try {
    expect(archived.ok).toBe(true)
    expect(status).toBe("archived")
    expect(await exists(path.join(root, "winner.txt"))).toBe(false)
    expect(await readFile(path.join(root, "notes.txt"), "utf8")).toBe("developer notes\n")
    expect(safetyKept).toBe(false)
  } finally {
    await cleanup()
  }
}, 60_000)

// Putting the snapshot back reset the checkout and cleaned it first, so what the developer changed
// after the apply was cut off (an edit, a new file) went too, and the archive still succeeded.
test("archive that puts back a cut-off apply keeps what the developer changed since", async () => {
  const { root, archived, status, safetyKept, heldKept, cleanup } = await archiveAfterFailedRecovery(async (root) => {
    await writeFile(path.join(root, "app.txt"), "app, edited after\n")
    await writeFile(path.join(root, "later.txt"), "new after\n")
  })
  try {
    expect(archived.ok).toBe(true)
    expect(status).toBe("archived")
    expect(await exists(path.join(root, "winner.txt"))).toBe(false)
    expect(await readFile(path.join(root, "notes.txt"), "utf8")).toBe("developer notes\n")
    expect(await readFile(path.join(root, "app.txt"), "utf8")).toBe("app, edited after\n")
    expect(await readFile(path.join(root, "later.txt"), "utf8")).toBe("new after\n")
    expect(safetyKept).toBe(false)
    expect(heldKept).toBe(false)
  } finally {
    await cleanup()
  }
}, 60_000)

// Keeping the developer's later version of a file they had also changed before the apply would lose
// the snapshot's, and putting the snapshot's back would lose theirs, so nothing is put back. The
// seed's checkout has lost `notes.txt`, which the apply never touched: a restore that stopped
// after its reset leaves that, and its marker.
test("archive of a cut-off apply fails and changes nothing when a file changed both before it and after", async () => {
  const { root, archived, status, safetyKept, cleanup } = await archiveAfterFailedRecovery(async (root, safetyRef) => {
    await $`git update-ref ${safetyRef}-restoring ${safetyRef}`.cwd(root).quiet()
    await writeFile(path.join(root, "notes.txt"), "notes written again after\n")
    await writeFile(path.join(root, "later.txt"), "new after\n")
  })
  try {
    expect(archived.ok).toBe(false)
    expect(await archived.text()).toContain("notes.txt")
    expect(status).not.toBe("archived")
    expect(await readFile(path.join(root, "notes.txt"), "utf8")).toBe("notes written again after\n")
    expect(await readFile(path.join(root, "winner.txt"), "utf8")).toBe("half applied\n")
    expect(await readFile(path.join(root, "later.txt"), "utf8")).toBe("new after\n")
    expect(safetyKept).toBe(true)
  } finally {
    await cleanup()
  }
}, 60_000)

/** What a try that stopped halfway held of the developer's later edits: `later.txt` with `content`. */
async function holdLaterEdit(root: string, safetyRef: string, content: string) {
  const blob = (await $`git hash-object -w --stdin < ${new Response(content)}`.cwd(root).text()).trim()
  const index = path.join(root, ".git", "held-index")
  const inHeld = { ...process.env, GIT_INDEX_FILE: index }
  await $`git update-index --add --cacheinfo 100644,${blob},later.txt`.cwd(root).env(inHeld).quiet()
  const tree = (await $`git write-tree`.cwd(root).env(inHeld).text()).trim()
  await rm(index)
  const commit = (await $`git commit-tree ${tree} -m held`.cwd(root).text()).trim()
  await $`git update-ref ${safetyRef}-later-edits ${commit}`.cwd(root).quiet()
}

// A try that held the developer's later edits and stopped once the checkout was reset left them only
// under its ref, and the next try put the snapshot back without them.
test("archive puts back the later edits a try held before it stopped halfway", async () => {
  const { root, archived, status, heldKept, cleanup } = await archiveAfterFailedRecovery((root, safetyRef) =>
    holdLaterEdit(root, safetyRef, "new after\n"),
  )
  try {
    expect(archived.ok).toBe(true)
    expect(status).toBe("archived")
    expect(await readFile(path.join(root, "later.txt"), "utf8")).toBe("new after\n")
    expect(await exists(path.join(root, "winner.txt"))).toBe(false)
    expect(await readFile(path.join(root, "notes.txt"), "utf8")).toBe("developer notes\n")
    expect(heldKept).toBe(false)
  } finally {
    await cleanup()
  }
}, 60_000)

// A try that held the edits and stopped before it reset the checkout leaves them there, and the
// developer can edit again before the next try, whose held copy is then the older one.
test("archive keeps edits made since a try held older ones", async () => {
  const { root, archived, status, heldKept, cleanup } = await archiveAfterFailedRecovery(async (root, safetyRef) => {
    await holdLaterEdit(root, safetyRef, "older\n")
    await writeFile(path.join(root, "later.txt"), "newer\n")
    await writeFile(path.join(root, "another.txt"), "another\n")
  })
  try {
    expect(archived.ok).toBe(true)
    expect(status).toBe("archived")
    expect(await readFile(path.join(root, "later.txt"), "utf8")).toBe("newer\n")
    expect(await readFile(path.join(root, "another.txt"), "utf8")).toBe("another\n")
    expect(await exists(path.join(root, "winner.txt"))).toBe(false)
    expect(heldKept).toBe(false)
  } finally {
    await cleanup()
  }
}, 60_000)

// Putting the snapshot back resets the branch to the commit the apply started from, so a commit the
// developer made after the cut-off left the branch. The archive has no retry to leave that to, so it
// takes the chat and leaves the checkout, with the snapshot still under its ref. The apply records its
// state only once the merge work is done, so a quit before that leaves none, and the commit is theirs
// all the same.
for (const recorded of [true, false]) {
  test(`archive leaves a cut-off apply's checkout as it is once the developer has committed in it (applied state ${recorded ? "recorded" : "not recorded"})`, async () => {
    let tip = ""
    const { root, archived, status, safetyKept, cleanup } = await archiveAfterFailedRecovery(
      async (root, safetyRef) => {
        if (recorded) {
          // What the apply records before it writes: the snapshot's files with the winner's, on the
          // commit it ends on.
          const inApplied = { ...process.env, GIT_INDEX_FILE: path.join(root, ".git", "applied-index") }
          await $`git read-tree ${safetyRef}`.cwd(root).env(inApplied).quiet()
          await $`git add winner.txt`.cwd(root).env(inApplied).quiet()
          const tree = (await $`git write-tree`.cwd(root).env(inApplied).text()).trim()
          const applied = (await $`git commit-tree ${tree} -p HEAD -m applied`.cwd(root).text()).trim()
          await $`git update-ref ${safetyRef}-applied ${applied}`.cwd(root).quiet()
        }
        await writeFile(path.join(root, "app.txt"), "app, committed after\n")
        await $`git commit -am "developer: after the cut-off"`.cwd(root).quiet()
        tip = (await $`git rev-parse HEAD`.cwd(root).text()).trim()
      },
    )
    try {
      expect(archived.ok).toBe(true)
      expect(status).toBe("archived")
      expect((await $`git rev-parse HEAD`.cwd(root).text()).trim()).toBe(tip)
      expect(await readFile(path.join(root, "app.txt"), "utf8")).toBe("app, committed after\n")
      expect(await readFile(path.join(root, "winner.txt"), "utf8")).toBe("half applied\n")
      expect(safetyKept).toBe(true)
    } finally {
      await cleanup()
    }
  }, 60_000)
}

// Recovery on open puts a cut-off apply's checkout back with the same restore before it applies the
// winner again, so what the developer changed while the app was closed went the same way.
test("recovery on open keeps what the developer changed after the apply was cut off", async () => {
  const root = await repository()
  await writeFile(path.join(root, "app.txt"), "app\n")
  await $`git add app.txt`.cwd(root).quiet()
  await $`git commit -m "test: a tracked file"`.cwd(root).quiet()
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-data-"))
  let store = await connectLocalStore({ directory: dataDir })
  const router = installOpenRouterStub()
  process.env.OPENCODE_ARENA = "1"
  setStoreForTest(store)
  try {
    const { chatID, turnID, safetyRef } = await seedCutOffApply(store, root, dataDir, true)
    await store.close()
    // The app is closed, and the developer goes on in the project.
    await writeFile(path.join(root, "app.txt"), "app, edited while closed\n")
    await writeFile(path.join(root, "later.txt"), "new while closed\n")

    store = await connectLocalStore({ directory: dataDir })
    setStoreForTest(store)
    const opened = await arenaRequest(inProject(`/arena/chats/${chatID}`, root), { headers })
    expect(opened.ok).toBe(true)
    await waitForTurn(store, turnID, "application_failed")
    expect(await readFile(path.join(root, "app.txt"), "utf8")).toBe("app, edited while closed\n")
    expect(await readFile(path.join(root, "later.txt"), "utf8")).toBe("new while closed\n")
    expect(await readFile(path.join(root, "notes.txt"), "utf8")).toBe("developer notes\n")
    const held = await $`git show-ref --verify --quiet ${safetyRef}-later-edits`.cwd(root).nothrow().quiet()
    expect(held.exitCode).toBe(1)
  } finally {
    router.restore()
    await store.close()
    await rm(root, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
}, 60_000)
