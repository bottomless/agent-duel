import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { $ } from "bun"
import { chatSlug, turnID as makeTurnID } from "@/arena/domain"
import type { TurnDocument } from "@/arena/records"

describe("Arena v2 battle integration", () => {
  let originalFetch: typeof globalThis.fetch | undefined
  let home: string | undefined
  let directory: string | undefined
  const previousArena = process.env.OPENCODE_ARENA
  const previousHome = process.env.PASEO_HOME

  afterEach(async () => {
    if (originalFetch) globalThis.fetch = originalFetch
    originalFetch = undefined
    const [{ ArenaRuntime }, credentials] = await Promise.all([
      import("@/arena/runtime"),
      import("@/arena/credentials"),
    ])
    await ArenaRuntime.closeStore()
    credentials.setArenaCredentials(undefined)
    if (previousArena === undefined) delete process.env.OPENCODE_ARENA
    else process.env.OPENCODE_ARENA = previousArena
    if (previousHome === undefined) delete process.env.PASEO_HOME
    else process.env.PASEO_HOME = previousHome
    if (home) await rm(home, { recursive: true, force: true })
    home = undefined
    directory = undefined
  })

  // The draw answers `decided`, or the control plane predates that answer and the replay probe does.
  async function runsVotesGraftsAndAdmits(answersDecided: boolean) {
    const [{ Server }, { ArenaRuntime }, credentials] = await Promise.all([
      import("@/server/server"),
      import("@/arena/runtime"),
      import("@/arena/credentials"),
    ])
    home = await mkdtemp(path.join(os.tmpdir(), "agent-duel-v2-battle-home-"))
    directory = await mkdtemp(path.join(home, "workspace-"))
    await $`git init`.cwd(directory).quiet()
    await $`git config user.email test@example.com`.cwd(directory).quiet()
    await $`git config user.name test`.cwd(directory).quiet()
    await writeFile(path.join(directory, "README.md"), "arena\n")
    await writeFile(path.join(directory, "opencode.json"), "{}\n")
    await $`git add README.md opencode.json`.cwd(directory).quiet()
    await $`git commit -m initial`.cwd(directory).quiet()

    let assignmentCount = 0
    const battleScopes: string[] = []
    // Scopes an earlier battle already decided on the control plane. The draw says so, or for an older
    // control plane only the replay route does, by refusing them.
    const decidedScopes = new Set<string>()
    const replayProbes: string[] = []
    const completionRequests: Array<{
      readonly sessionID: string
      readonly messages: readonly unknown[]
      readonly response: string
      readonly scopeID: string | null
      readonly pastedChars: string | null
    }> = []
    const responseBySession = new Map<string, string>()
    // The next turn receives one refusal of each kind. Keep the calls per assignment to catch retries.
    const blockedCalls: string[] = []
    let hardLimitScope: string | undefined
    let failedOpeningAssignment: string | undefined
    let retriedOpening = false
    let limitedCalls = 0
    // The follow-up target each refused call and each allowance check named.
    const followUpTargets: (string | null)[] = []
    const checkedTargets: (string | undefined)[] = []
    let blockNextTurn = false
    originalFetch = globalThis.fetch
    globalThis.fetch = (async (input, init) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url)
      if (url.origin === "https://control.test") {
        const request = new Request(input, init)
        if (url.pathname === "/api/research") {
          const batch = (await request.json()) as { records: unknown[] }
          return Response.json({ received: batch.records.length, stored: batch.records.length })
        }
        if (url.pathname === "/api/arena/assignments") {
          const body = (await request.json()) as {
            action: string
            kind: string
            scopeID: string
            decision?: string
            target?: string
          }
          if (body.action === "check_follow_up") {
            checkedTargets.push(body.target)
            return body.scopeID === hardLimitScope
              ? Response.json({ code: "battle_spend_limit" }, { status: 403 })
              : Response.json({ assignments: [] })
          }
          if (body.action === "create") {
            if (body.kind === "battle") battleScopes.push(body.scopeID)
            assignmentCount++
            return Response.json({
              assignments:
                body.kind === "battle"
                  ? [{ assignmentID: `a-${assignmentCount}` }, { assignmentID: `b-${assignmentCount}` }]
                  : [{ assignmentID: `s-${assignmentCount}` }],
              ...(answersDecided ? { decided: decidedScopes.has(body.scopeID) } : {}),
            })
          }
          return Response.json({
            decision: body.decision,
            assignments: [
              { assignmentID: `a-${assignmentCount}`, model: "model-a" },
              { assignmentID: `b-${assignmentCount}`, model: "model-b" },
            ],
          })
        }
        if (url.pathname === "/api/openrouter/api/v1/arena/replay") {
          const scopeID = request.headers.get("x-arena-scope-id") ?? ""
          replayProbes.push(scopeID)
          return decidedScopes.has(scopeID)
            ? Response.json({ error: { message: "Arena assignment is invalid" } }, { status: 403 })
            : Response.json(
                { error: { message: "Arena contestant response is not available", type: "arena_replay_unavailable" } },
                { status: 404 },
              )
        }
        if (url.pathname === "/api/arena/comparison")
          return Response.json({ provider: "test", choices: [{ message: { content: "comparison" } }] })
        if (url.pathname === "/api/openrouter/api/v1/chat/completions") {
          const completion = new Request(input, init)
          const arenaSessionID = completion.headers.get("x-arena-session-id") ?? completion.headers.get("x-session-id")
          const sessionID = arenaSessionID ?? `request-${completionRequests.length}`
          const body = (await completion.json()) as { messages?: readonly unknown[]; tools?: readonly unknown[] }
          // Native root sessions may also request a title. Keep each session's
          // response stable without assuming those auxiliary calls arrive last.
          const response = responseBySession.get(sessionID) ?? `response for ${sessionID}`
          responseBySession.set(sessionID, response)
          completionRequests.push({
            sessionID,
            messages: body.messages ?? [],
            response,
            scopeID: completion.headers.get("x-arena-scope-id"),
            pastedChars: completion.headers.get("x-arena-fully-pasted-chars"),
          })
          if (body.tools?.length && completion.headers.get("x-arena-follow-up") === "1") {
            limitedCalls++
            followUpTargets.push(completion.headers.get("x-arena-follow-up-target"))
            return Response.json({ code: "battle_follow_up_limit" }, { status: 403 })
          }
          if (!answersDecided && !blockNextTurn && body.tools?.length) {
            const assignment = completion.headers.get("x-arena-assignment-id")!
            if (!failedOpeningAssignment) {
              failedOpeningAssignment = assignment
              return Response.json({ error: { message: "Invalid request" } }, { status: 400 })
            }
            if (assignment === failedOpeningAssignment) retriedOpening = true
          }
          if (blockNextTurn && body.tools?.length) {
            const assignment = completion.headers.get("X-Arena-Assignment-ID")!
            blockedCalls.push(assignment)
            if (assignment !== blockedCalls[0]) {
              return Response.json(
                { error: { type: "content_filter", message: "private policy detail" } },
                { status: 400 },
              )
            }
            return new Response(
              ": OPENROUTER PROCESSING\n\n" +
                'data: {"id":"gen-1","choices":[{"index":0,"delta":{"content":"Saved partial reply"}}]}\n\n' +
                `data: ${JSON.stringify({
                  id: "gen-1",
                  object: "chat.completion.chunk",
                  model: "qwen/qwen4-max",
                  provider: "Alibaba",
                  choices: [],
                  error: {
                    code: 400,
                    message: "private policy detail",
                    metadata: { error_type: "invalid_request", provider_code: "data_inspection_failed" },
                  },
                })}\n\n`,
              { headers: { "content-type": "text/event-stream" } },
            )
          }
          return new Response(
            `data: {"id":"r","choices":[{"index":0,"delta":{"role":"assistant","content":"${response}"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n`,
            { headers: { "content-type": "text/event-stream" } },
          )
        }
      }
      return originalFetch!(input, init)
    }) as typeof globalThis.fetch
    const controlToken = "v2-battle-token"
    credentials.setArenaCredentials({
      mode: "hosted",
      token: "test-token",
      controlPlaneUrl: "https://control.test",
      researchAccountID: "test-account",
      researchPartition: "test-partition",
      controlTokenHash: credentials.hashArenaControlToken(controlToken),
    })
    process.env.PASEO_HOME = home
    process.env.OPENCODE_ARENA = "1"
    const app = Server.Default().app
    const request = (route: string, init?: RequestInit) =>
      app.request(route, {
        ...init,
        headers: {
          "content-type": "application/json",
          "x-paseo-control-token": controlToken,
          ...(init?.headers ?? {}),
        },
      })

    const created = await request("/api/session", {
      method: "POST",
      headers: { "x-opencode-directory": directory },
      body: JSON.stringify({
        location: { directory },
        model: { providerID: "arena", id: "medium" },
      }),
    })
    expect(created.status).toBe(200)
    const source = (await created.json()).data as { id: string }
    const attached = await request(`/arena/sessions/${source.id}`, {
      headers: { "x-opencode-directory": directory },
    })
    if (!attached.ok) throw new Error(await attached.text())
    expect(attached.status).toBe(200)
    const attachedBody = (await attached.json()) as { chat: { id: string } }
    // The chat counter was restored, but the checkout still holds the earlier turn 0's results.
    const legacyRoot = `refs/battles/${chatSlug(attachedBody.chat.id)}/turn-0`
    const older = (await $`git commit-tree HEAD^{tree} -m earlier-result`.cwd(directory).quiet().text()).trim()
    for (const name of ["a", "b", "selected"]) {
      await $`git update-ref ${`${legacyRoot}/${name}`} ${older}`.cwd(directory).quiet()
    }
    // An engine stopped between turn 1's insert and its activation left that record unactivated.
    const store = await ArenaRuntime.store()
    const orphanID = makeTurnID(attachedBody.chat.id, 1)
    const orphanRef = `refs/battles/${chatSlug(attachedBody.chat.id)}/turn-1-00000000-0000-4000-8000-000000000000/base`
    const head = (await $`git rev-parse HEAD`.cwd(directory).quiet().text()).trim()
    await $`git update-ref ${orphanRef} ${head}`.cwd(directory).quiet()
    await store.turns.insertOne({
      _id: orphanID,
      chatID: attachedBody.chat.id,
      turnIndex: 1,
      state: "creating",
      frozenBaseSHA: head,
      baseSnapshot: { canonicalHead: head, tree: "", indexTree: "", permanentRef: orphanRef },
    } as unknown as TurnDocument)
    // Index 2 left no record and no ref, but the control plane already decided its pair.
    const decidedID = makeTurnID(attachedBody.chat.id, 2)
    decidedScopes.add(decidedID)
    const started = await request(`/arena/chats/${attachedBody.chat.id}/turns`, {
      method: "POST",
      headers: { "x-opencode-directory": directory },
      body: JSON.stringify({ prompt: "Run both contestants.", pastedChars: 21 }),
    })
    expect(started.status).toBe(200)
    await started.text()

    const snapshot = async () => {
      const response = await request(`/arena/sessions/${source.id}`, {
        headers: { "x-opencode-directory": directory },
      })
      return (await response.json()) as {
        chat: { id: string; canonicalSessionID: string; activeTurnID?: string }
        runs?: readonly { side: "a" | "b"; sessionID: string; messages?: readonly unknown[] }[]
        turn?: {
          id: string
          state: string
          spendingLimit?: string
          selectableSides?: string[]
          decisionRevision?: number
        }
      }
    }
    let current = await snapshot()
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline && current.turn?.state !== "awaiting_vote" && current.turn?.state !== "discarded") {
      await Bun.sleep(100)
      current = await snapshot()
    }
    expect(current.turn?.state).toBe("awaiting_vote")
    // Reopen a battle saved by a client that counted opening answers toward its limit.
    const reopenedID = current.turn!.id
    if (!answersDecided) hardLimitScope = reopenedID
    await store.updateTurn(reopenedID, { spendingLimit: "battle_spend_limit" })
    current = await snapshot()
    for (let n = 0; n < 100; n++) {
      const saved = await store.turn(reopenedID)
      if (answersDecided ? !saved?.spendingLimit : saved?.followUpLimitChecked) break
      await Bun.sleep(50)
    }
    current = await snapshot()
    if (answersDecided) {
      expect((await store.turn(reopenedID))?.spendingLimit).toBeUndefined()
      expect(current.turn?.spendingLimit).toBeUndefined()
    } else {
      expect(current.turn).toMatchObject({ spendingLimit: "battle_spend_limit", canRetry: true })
      expect(retriedOpening).toBe(false)
      const retry = await request(`/arena/turns/${reopenedID}/retry`, {
        method: "POST",
        headers: { "x-opencode-directory": directory },
      })
      expect(retry.status).toBe(200)
      const retryDeadline = Date.now() + 20_000
      do {
        current = await snapshot()
        if (current.turn?.state === "awaiting_vote" && retriedOpening) break
        await Bun.sleep(100)
      } while (Date.now() < retryDeadline)
      expect(retriedOpening).toBe(true)
      expect(current.turn).toMatchObject({ spendingLimit: "battle_spend_limit", canRetry: false })
      const blocked = await request(`/arena/turns/${reopenedID}/reply`, {
        method: "POST",
        headers: { "x-opencode-directory": directory },
        body: JSON.stringify({ target: "both", prompt: "One more question." }),
      })
      expect(blocked.ok).toBe(false)
      // The code lets the app show its limit notice instead of a failed send.
      expect(await blocked.json()).toMatchObject({
        name: "ArenaApiError",
        data: { code: "battle_spend_limit", message: expect.stringContaining("Vote to continue") },
      })
    }
    // A first turn has no warm pair, so both sides are cold. Each must run its first step in its own
    // worktree: Core gives tools, the shell, and child agents the session's location at that step.
    const workingDirectories = completionRequests.flatMap((completion) =>
      [...JSON.stringify(completion.messages).matchAll(/Working directory: ([^\\"]+)/g)].map((match) => match[1]),
    )
    expect(workingDirectories.length).toBeGreaterThanOrEqual(2)
    for (const workingDirectory of workingDirectories)
      expect(workingDirectory).toContain(`${path.sep}.agent-duel${path.sep}worktrees${path.sep}`)
    const contestantRuns = current.runs ?? []
    expect(contestantRuns.length).toBe(2)
    const responseByRun = new Map<string, string>()
    for (const run of contestantRuns) {
      const info = await request(`/api/session/${run.sessionID}`, {
        headers: { "x-opencode-directory": directory },
      })
      expect(info.status).toBe(200)
      const session = (await info.json()) as { data?: { parentID?: string } }
      // Arena contestants are native roots. A synthetic canonical parent would
      // consume Core's default subagent depth before the contestant can delegate.
      expect(session.data?.parentID).toBeUndefined()
      const exported = await request(`/api/experimental/session/${run.sessionID}/export`, {
        headers: { "x-opencode-directory": directory },
      })
      expect(exported.status).toBe(200)
      const body = (await exported.json()) as { data?: { messages?: readonly unknown[] } }
      const text = [...responseBySession.values()].find((candidate) =>
        JSON.stringify(body.data?.messages ?? []).includes(candidate),
      )
      if (text) responseByRun.set(run.sessionID, text)
    }
    const turnID = current.turn?.id
    if (!turnID) throw new Error("Arena did not publish a turn ID")
    // The surviving turn-0 refs and the unactivated turn 1 claim their indexes locally; the decided
    // pair claims index 2, so the battle takes index 3: the logical turn ID also keys the hosted pair
    // draw, which must not hand back an old pair.
    expect(turnID).toBe(makeTurnID(attachedBody.chat.id, 3))
    expect(battleScopes).toEqual([decidedID, turnID])
    // Every model request of the turn carries its prompt's paste size, the retried opening included.
    const turnRequests = completionRequests.filter((completion) => completion.scopeID === turnID)
    expect(turnRequests.length).toBeGreaterThanOrEqual(2)
    expect(new Set(turnRequests.map((completion) => completion.pastedChars))).toEqual(new Set(["21"]))
    // A draw that answers `decided` leaves the start with no round trip of its own.
    if (answersDecided) expect(replayProbes).toEqual([])
    else expect(replayProbes.slice(0, 2)).toEqual([decidedID, turnID])
    expect(await store.turn(orphanID)).toBeNull()
    expect((await $`git rev-parse --verify --quiet ${orphanRef}`.cwd(directory).quiet().nothrow()).exitCode).toBe(1)
    if (answersDecided) {
      expect(limitedCalls).toBe(0)
      const reply = () =>
        request(`/arena/turns/${turnID}/reply`, {
          method: "POST",
          headers: { "x-opencode-directory": directory! },
          body: JSON.stringify({ target: "both", prompt: "Explain your answer.", replyID: "reply-460" }),
        })
      expect((await reply()).status).toBe(200)
      const limitDeadline = Date.now() + 15_000
      do {
        current = await snapshot()
        if (current.turn?.spendingLimit && current.turn.state === "awaiting_vote") break
        await Bun.sleep(50)
      } while (Date.now() < limitDeadline)
      expect(limitedCalls).toBe(2)
      // A reply to both is charged to the allowance for replies to both, and the reply checks it.
      expect(followUpTargets).toEqual(["both", "both"])
      expect(checkedTargets).toContain("both")
      // This control plane predates the split: its shared refusal of a reply to both refuses every reply.
      expect(current.turn).toMatchObject({ state: "awaiting_vote", spendingLimit: "battle_follow_up_limit" })
      const blocked = await reply()
      expect(blocked.ok).toBe(false)
      expect(await blocked.json()).toMatchObject({
        name: "ArenaApiError",
        data: { code: "battle_follow_up_limit", message: expect.stringContaining("Vote to continue") },
      })
    }
    // The reply or Retry above reopened the ballot, so the vote carries the revision the screen shows.
    const voted = await request(`/arena/turns/${turnID}/vote`, {
      method: "POST",
      headers: { "x-opencode-directory": directory },
      body: JSON.stringify({ vote: "a", context: { revision: current.turn?.decisionRevision ?? 0, early: false } }),
    })
    expect(voted.status).toBe(200)
    await voted.text()
    current = await snapshot()
    const graftDeadline = Date.now() + 30_000
    while (Date.now() < graftDeadline && current.chat.activeTurnID) {
      await Bun.sleep(100)
      current = await snapshot()
    }
    expect(current.chat.activeTurnID).toBeUndefined()
    for (const name of ["a", "b", "selected"]) {
      expect((await $`git rev-parse ${`${legacyRoot}/${name}`}`.cwd(directory).quiet().text()).trim()).toBe(older)
    }

    const winnerRun = current.runs?.find((run) => run.side === "a")
    const loserRun = current.runs?.find((run) => run.side === "b")
    if (!winnerRun || !loserRun) throw new Error("Arena run sessions were not published")
    const winnerText = responseByRun.get(winnerRun.sessionID)
    const loserText = responseByRun.get(loserRun.sessionID)
    if (!winnerText || !loserText) throw new Error("Contestant completion responses were not recorded")
    expect(winnerText).not.toBe(loserText)

    const exported = await request(`/api/experimental/session/${current.chat.canonicalSessionID}/export`, {
      headers: { "x-opencode-directory": directory },
    })
    expect(exported.status).toBe(200)
    const exportedBody = (await exported.json()) as { data?: { messages?: readonly unknown[] } }
    const canonicalHistory = JSON.stringify(exportedBody.data?.messages ?? [])
    expect(canonicalHistory).toContain(winnerText)
    expect(canonicalHistory).toContain("Run both contestants.")
    expect(canonicalHistory).not.toContain(loserText)

    if (answersDecided) {
      expect(current.turn).toMatchObject({
        state: "complete",
        unansweredReplies: [{ text: "Explain your answer.", replyID: "reply-460" }],
      })
      expect(canonicalHistory).not.toContain("Explain your answer.")
    }

    const requestsBeforeNextTurn = completionRequests.length
    blockNextTurn = true
    const next = await request(`/arena/chats/${current.chat.id}/turns`, {
      method: "POST",
      headers: { "x-opencode-directory": directory },
      body: JSON.stringify({ prompt: "Continue after the vote." }),
    })
    expect(next.status).toBe(200)
    await next.text()
    let afterNext = await snapshot()
    const nextDeadline = Date.now() + 20_000
    while (
      Date.now() < nextDeadline &&
      afterNext.turn?.state !== "awaiting_vote" &&
      afterNext.turn?.state !== "discarded"
    ) {
      await Bun.sleep(100)
      afterNext = await snapshot()
    }
    expect(afterNext.turn?.state).toBe("awaiting_vote")
    if (answersDecided) {
      expect(afterNext).toMatchObject({
        history: expect.arrayContaining([
          expect.objectContaining({
            id: reopenedID,
            unansweredReplies: [{ text: "Explain your answer.", replyID: "reply-460" }],
          }),
        ]),
      })
    }
    const nextRequests = completionRequests.slice(requestsBeforeNextTurn)
    expect(nextRequests.length).toBeGreaterThan(0)
    // The next prompt had no paste; the earlier prompt in its history belongs to the earlier turn.
    expect(nextRequests.map((completion) => completion.pastedChars)).toEqual(nextRequests.map(() => null))
    const nextPrompt = JSON.stringify(nextRequests.flatMap((request) => request.messages))
    expect(nextPrompt).toContain(winnerText)
    expect(nextPrompt).toContain("Continue after the vote.")

    const nextTurnID = afterNext.turn?.id
    if (!nextTurnID) throw new Error("Arena did not publish the replay turn ID")
    expect(blockedCalls).toHaveLength(2)
    expect(new Set(blockedCalls).size).toBe(2)
    // A content filter would block the same request again, so the battle offers no Retry.
    expect(afterNext.turn).toMatchObject({ canTie: false, canRetry: false })
    for (const run of afterNext.runs ?? []) {
      expect(run).toMatchObject({
        runState: "error",
        error: "A content filter blocked this response.",
        selectable: false,
        canAcceptFailed: true,
      })
    }
    expect(JSON.stringify(afterNext)).not.toContain("private policy detail")
    expect(JSON.stringify(afterNext)).not.toContain("Alibaba")
    expect(JSON.stringify(afterNext)).not.toContain("data_inspection_failed")
    const filteredSessions = await Promise.all(
      (afterNext.runs ?? []).map(async (run) => {
        const history = await request(`/api/experimental/session/${run.sessionID}/export`, {
          headers: { "x-opencode-directory": directory! },
        })
        expect(history.status).toBe(200)
        const text = await history.text()
        expect(text).not.toContain("private policy detail")
        expect(text).not.toContain("Alibaba")
        expect(text).not.toContain("data_inspection_failed")
        return { side: run.side, partial: text.includes("Saved partial reply") }
      }),
    )
    const partial = filteredSessions.find((session) => session.partial)
    if (!partial) throw new Error("Missing partial response from the filtered side")
    const accepted = await request(`/arena/turns/${nextTurnID}/vote`, {
      method: "POST",
      headers: { "x-opencode-directory": directory },
      body: JSON.stringify({ vote: partial.side, acceptFailed: true }),
    })
    expect(accepted.status).toBe(200)
    expect((await accepted.json()).turn).toMatchObject({
      acceptedFailedSide: partial.side,
      voteDiscardedReason: "contestant_failed",
    })
    const appliedDeadline = Date.now() + 20_000
    while (Date.now() < appliedDeadline && afterNext.chat.activeTurnID) {
      await Bun.sleep(100)
      afterNext = await snapshot()
    }
    expect(afterNext.chat.activeTurnID).toBeUndefined()
    const kept = await request(`/api/experimental/session/${afterNext.chat.canonicalSessionID}/export`, {
      headers: { "x-opencode-directory": directory },
    })
    expect(kept.status).toBe(200)
    expect(await kept.text()).toContain("Saved partial reply")
    if (answersDecided) expect(replayProbes).toEqual([])
  }

  test(
    "grafts a voted winner, then accepts a filtered partial reply without counting a vote",
    () => runsVotesGraftsAndAdmits(true),
    45_000,
  )

  test(
    "grafts a voted winner, then accepts a filtered partial reply without counting a vote on a control plane without the decided answer",
    () => runsVotesGraftsAndAdmits(false),
    45_000,
  )

  /**
   * Each contestant's first step waits until a steer is queued for side A, then fails with
   * `failure` and no retry. Side A must not run another step for the steer.
   */
  async function steerBehindFailure(name: string, failure: () => Response, error?: string) {
    const [{ Server }, credentials] = await Promise.all([import("@/server/server"), import("@/arena/credentials")])
    home = await mkdtemp(path.join(os.tmpdir(), `agent-duel-v2-${name}-steer-home-`))
    directory = await mkdtemp(path.join(home, "workspace-"))
    await $`git init`.cwd(directory).quiet()
    await $`git config user.email test@example.com`.cwd(directory).quiet()
    await $`git config user.name test`.cwd(directory).quiet()
    await writeFile(path.join(directory, "README.md"), "arena\n")
    await writeFile(path.join(directory, "opencode.json"), "{}\n")
    await $`git add README.md opencode.json`.cwd(directory).quiet()
    await $`git commit -m initial`.cwd(directory).quiet()

    const steerText = `Steer queued behind the ${name}.`
    let releaseFailure = () => {}
    const failureGate = new Promise<void>((resolve) => {
      releaseFailure = resolve
    })
    const failedCalls: string[] = []
    let steeredCalls = 0
    originalFetch = globalThis.fetch
    globalThis.fetch = (async (input, init) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url)
      if (url.origin === "https://control.test") {
        const request = new Request(input, init)
        if (url.pathname === "/api/research") {
          const batch = (await request.json()) as { records: unknown[] }
          return Response.json({ received: batch.records.length, stored: batch.records.length })
        }
        if (url.pathname === "/api/arena/assignments") {
          const body = (await request.json()) as { action: string; kind: string; decision?: string }
          if (body.action === "create")
            return Response.json({
              assignments: body.kind === "battle" ? [{ assignmentID: "a-1" }, { assignmentID: "b-1" }] : [],
            })
          return Response.json({
            decision: body.decision,
            assignments: [
              { assignmentID: "a-1", model: "model-a" },
              { assignmentID: "b-1", model: "model-b" },
            ],
          })
        }
        if (url.pathname === "/api/arena/comparison")
          return Response.json({ provider: "test", choices: [{ message: { content: "comparison" } }] })
        if (url.pathname === "/api/openrouter/api/v1/chat/completions") {
          const body = (await request.json()) as { messages?: readonly unknown[]; tools?: readonly unknown[] }
          const steered = JSON.stringify(body.messages ?? []).includes(steerText)
          if (body.tools?.length && !steered) {
            failedCalls.push(request.headers.get("X-Arena-Assignment-ID") ?? "")
            await failureGate
            return failure()
          }
          if (steered) steeredCalls++
          const content = steered ? "Steered reply." : "Filtered steer title"
          return new Response(
            `data: {"id":"r","choices":[{"index":0,"delta":{"role":"assistant","content":"${content}"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n`,
            { headers: { "content-type": "text/event-stream" } },
          )
        }
      }
      return originalFetch!(input, init)
    }) as typeof globalThis.fetch
    const controlToken = `v2-${name}-steer-token`
    credentials.setArenaCredentials({
      mode: "hosted",
      token: "test-token",
      controlPlaneUrl: "https://control.test",
      researchAccountID: "test-account",
      researchPartition: "test-partition",
      controlTokenHash: credentials.hashArenaControlToken(controlToken),
    })
    process.env.PASEO_HOME = home
    process.env.OPENCODE_ARENA = "1"
    const app = Server.Default().app
    const request = (route: string, init?: RequestInit) =>
      app.request(route, {
        ...init,
        headers: {
          "content-type": "application/json",
          "x-paseo-control-token": controlToken,
          "x-opencode-directory": directory!,
          ...(init?.headers ?? {}),
        },
      })

    try {
      const created = await request("/api/session", {
        method: "POST",
        body: JSON.stringify({ location: { directory }, model: { providerID: "arena", id: "medium" } }),
      })
      expect(created.status).toBe(200)
      const source = (await created.json()).data as { id: string }
      const attached = await request(`/arena/sessions/${source.id}`)
      if (!attached.ok) throw new Error(await attached.text())
      const chat = ((await attached.json()) as { chat: { id: string } }).chat
      const started = await request(`/arena/chats/${chat.id}/turns`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Answer after one step." }),
      })
      expect(started.status).toBe(200)
      await started.text()

      type Snapshot = {
        turn?: { id: string; state: string }
        runs?: readonly { side: "a" | "b"; sessionID: string; runState: string; error?: string }[]
      }
      const snapshot = async () => (await (await request(`/arena/sessions/${source.id}`)).json()) as Snapshot
      const deadline = Date.now() + 30_000
      while (Date.now() < deadline && failedCalls.length < 2) await Bun.sleep(20)
      expect(failedCalls).toHaveLength(2)
      const turnID = (await snapshot()).turn?.id
      if (!turnID) throw new Error("Arena did not publish the turn ID")

      // Admission is durable once the reply returns, so the steer waits in side A's inbox.
      const replied = await request(`/arena/turns/${turnID}/reply`, {
        method: "POST",
        body: JSON.stringify({ prompt: steerText, target: "a" }),
      })
      expect(replied.status).toBe(200)
      await replied.text()
      releaseFailure()

      let current = await snapshot()
      while (Date.now() < deadline && (current.runs ?? []).some((run) => run.runState === "pending")) {
        await Bun.sleep(100)
        current = await snapshot()
      }
      // Core starts a queued steer's step as soon as the failed call ends; give a late one time to show.
      await Bun.sleep(500)
      expect(steeredCalls).toBe(0)
      expect(failedCalls).toHaveLength(2)
      const sideA = current.runs?.find((run) => run.side === "a")
      expect(sideA).toMatchObject({ runState: "error", ...(error ? { error } : {}) })
      // The steer stays in side A's thread as an unanswered message, as Stop leaves one.
      const exported = await request(`/api/experimental/session/${sideA!.sessionID}/export`)
      expect(exported.status).toBe(200)
      const history = await exported.text()
      expect(history).toContain(steerText)
      expect(history).not.toContain("Steered reply.")
    } finally {
      releaseFailure()
    }
  }

  test("delivers a steer queued behind a content filter without starting another step", async () => {
    await steerBehindFailure(
      "filter",
      () =>
        new Response(
          'data: {"id":"f","choices":[{"index":0,"delta":{"role":"assistant","content":"Partial before the filter."},"finish_reason":null}]}\n\n' +
            'data: {"id":"f","choices":[{"index":0,"delta":{},"finish_reason":"content_filter"}]}\n\n' +
            "data: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } },
        ),
      "A content filter blocked this response.",
    )
  }, 45_000)

  test("delivers a steer queued behind a failure the retry policy refuses without starting another step", async () => {
    await steerBehindFailure("refused-retry", () =>
      Response.json({ error: { code: 400, message: "Provider returned error" } }, { status: 400 }),
    )
  }, 45_000)
})
