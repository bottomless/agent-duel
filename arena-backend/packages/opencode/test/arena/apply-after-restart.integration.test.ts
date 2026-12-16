import { $ } from "bun"
import { afterEach, expect, test } from "bun:test"
import { Effect } from "effect"
import { chmod, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { promoteWinnerState, refRoot } from "@/arena/git"
import { connectLocalStore } from "@/arena/local-store"
import type { TurnDocument } from "@/arena/records"
import { registry, setStoreForTest } from "@/arena/runtime"
import { Git } from "@/git"
import { arenaRequest, installOpenRouterStub, json, type PublicSnapshot, waitForTurn } from "./harness"

afterEach(() => {
  delete process.env.OPENCODE_ARENA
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

// A chat that fails recovery fails the whole pass, and the next call runs recovery again. The apply
// the first pass left running owns its chat until it ends: it is not reset under itself, started a
// second time, or robbed of the warm pair it prepares once the turn is complete.
test("recovery run again leaves the apply an earlier pass started alone", async () => {
  const root = await repository()
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-data-"))
  let store = await connectLocalStore({ directory: dataDir })
  const router = installOpenRouterStub()
  process.env.OPENCODE_ARENA = "1"
  setStoreForTest(store)
  let release = () => {}
  try {
    await openChat(root, "First")
    await openChat(root, "Second")
    // Recovery takes chats in the store's order: the first is applying, the second cannot recover.
    const [applyingChat, brokenChat] = (await store.chats.find({}).toArray()).map((chat) => chat._id)
    const turnID = await seedTurn(store, root, applyingChat, "applying")
    // Its winner's run is gone, so recovery fails for this chat.
    await seedTurn(store, root, brokenChat, "cleanup_pending", {
      resultingCanonicalSHA: (await $`git rev-parse HEAD`.cwd(root).text()).trim(),
      canonicalUserMessageID: "message-gone",
    })
    await store.close()

    store = await connectLocalStore({ directory: dataDir })
    const resumed = holdTransition(store, "applying")
    release = resumed.release
    setStoreForTest(store)
    const open = () => arenaRequest(inProject(`/arena/chats/${applyingChat}`, root), { headers })
    expect((await open()).ok).toBe(false)
    await Promise.race([resumed.reached, Bun.sleep(5_000).then(() => Promise.reject(new Error("no apply started")))])
    const firstPass = [...resumed.moves]
    expect(firstPass).toEqual([`${turnID} application_failed`, `${turnID} applying`])

    // Recovery runs again while the apply is still held.
    expect((await open()).ok).toBe(false)
    await Bun.sleep(500)
    expect(resumed.moves.filter((move) => move.startsWith(turnID))).toEqual(firstPass)

    // As at the end of the apply. The turn is complete and the chat ready, and the apply prepares the
    // next warm pair. Recovery run again would take that pair for one a quit interrupted and clear it.
    await store.turns.updateOne(
      { _id: turnID },
      { $set: { state: "complete", warmPreparation: { generation: 1, state: "pending", worktrees: {} } } },
    )
    await store.updateChat({ _id: applyingChat }, { $set: { status: "ready" }, $unset: { activeTurnID: "" } })
    expect((await open()).ok).toBe(false)
    expect((await store.turn(turnID))?.warmPreparation?.state).toBe("pending")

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
    // The winner's run, its transcript already archived, as the apply left it.
    await store.sessionArchives.insertOne({ _id: "archive-a", runID: "run-a", artifactIDs: ["artifact-a"] } as never)
    await store.artifacts.insertOne({ _id: "artifact-a" } as never)
    await store.runs.insertOne({
      _id: "run-a",
      turnID,
      side: "a",
      worktree,
      rootSessionID: "ses_run_a",
      descendantSessionIDs: [],
      sourceCanonicalSessionID: "ses_canonical",
      assignment: contestant("a"),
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
      transcriptArchiveID: "archive-a",
    } as never)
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
 */
async function cutOffApply(store: Store, root: string, before?: (root: string) => Promise<unknown>) {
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
      finalIndexTree: headTree,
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
    subject: await git(root, ["log", "-1", "--format=%s"]),
    index: await git(root, ["ls-files", "-s"]),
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
// the quit went too: edits, new and staged files, modes, commits, a branch switch, and files only the
// winner's half-written ignore rules covered. It now puts back only what the apply wrote.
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
    name: "a switch to another branch",
    since: (root: string) => $`git switch -q other`.cwd(root).quiet(),
    kept: (state: Checkout) => {
      expect(state.branch).toBe("other")
      expect(state.subject).toBe("test: another branch")
      expect(state.files["other.txt"]).toBe("644 other\n")
    },
    // The winner was made on the other branch, so applying it here is the developer's call.
    ends: "application_failed" as const,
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
  async ({ since, kept, cut, ends }) => {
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
      if (ends) {
        await waitForTurn(store, turnID, ends)
        kept(await checkout(root))
        return
      }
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

// The developer's edit from before the vote and the winner's, merged in one file: the file is the
// apply's own, so it goes back to the developer's copy and the winner is applied again (an earlier
// try at this restore took the merge for a later edit and never recovered). An apply a build before
// this one cut off recorded nothing of what it wrote; recovery takes it as before, reset and clean.
test.each([
  { name: "a file the apply merged with the developer's earlier edit", recorded: true },
  { name: "an apply cut off by an earlier build", recorded: false },
])(
  "recovery of a cut-off apply still recovers $name",
  async ({ recorded }) => {
    const root = await repository()
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "arena-apply-restart-data-"))
    let store = await connectLocalStore({ directory: dataDir })
    const router = installOpenRouterStub()
    process.env.OPENCODE_ARENA = "1"
    setStoreForTest(store)
    let release = () => {}
    try {
      const { chatID, turnID, safetyRef } = await cutOffApply(store, root, (root) =>
        writeFile(path.join(root, "shared.txt"), tenLines("1", "10 developer")),
      )
      expect((await checkout(root)).files["shared.txt"]).toBe(`644 ${tenLines("1 winner", "10 developer")}`)
      if (!recorded) {
        for (const ref of [`${safetyRef}-applied`, `${safetyRef}-applied-index`]) {
          await $`git update-ref -d ${ref}`.cwd(root).quiet().nothrow()
        }
        await writeFile(path.join(root, "later.txt"), "new after\n")
      }
      await store.close()

      const reopened = await reopenAfterRestore(dataDir, root, chatID)
      store = reopened.store
      release = reopened.resumed.release
      expect(reopened.opened.ok).toBe(true)
      await reopened.resumed.reached
      const restored = await checkout(root)
      putBack(restored, tenLines("1", "10 developer"))
      // As before: what the developer did since goes with the reset and clean.
      if (!recorded) expect(restored.files["later.txt"]).toBeUndefined()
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
  },
  60_000,
)

// A file the developer changed before the vote, that the apply merged, and that they changed again
// after the quit: either copy put back loses the other. A commit that took the apply's half-written
// files along made them the developer's. Recovery then puts nothing back, keeps the snapshot, and
// settles the turn on the callout for an apply it could not undo, naming the files. The chat answers;
// an earlier try at this restore left it unrecovered with only a log line. Both of the callout's actions
// put the checkout back first, so both are refused the same way, and go through once the file is back
// as it was before the apply. A Retry then applies the winner over what was done since.
test.each([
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
      await since(root)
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
