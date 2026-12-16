import { afterEach, describe, expect, test } from "bun:test"
import { generate, skip, type ComparedSide } from "@/arena/comparison"
import { setArenaCredentials } from "@/arena/credentials"
import { Store } from "@/arena/mongo"
import type { ComparisonDocument } from "@/arena/records"

function gitPatch(after: string) {
  return `diff --git a/code.ts b/code.ts\n--- a/code.ts\n+++ b/code.ts\n@@ -1 +1 @@\n-old\n+${after}\n`
}

function store(value: object): Store {
  return Object.assign(Object.create(Store.prototype), value)
}

/** A side whose turn is one answer after its prompt, or nothing at all when the answer is empty. */
function said(text: string): ComparedSide {
  return {
    messages: [
      { info: { id: "msg_200", role: "user" }, parts: [{ type: "text", text: "the prompt" }] },
      { info: { id: "msg_300", role: "assistant" }, parts: text ? [{ type: "text", text }] : [] },
    ],
    promptMessageID: "msg_200",
  }
}

afterEach(() => {
  setArenaCredentials(undefined)
})

describe("ArenaComparison", () => {
  test("completes identical trees without calling the utility", async () => {
    let comparison: ComparisonDocument | undefined
    const artifacts: string[] = []
    const arena = store({
      saveComparison: async (input: ComparisonDocument) => {
        comparison = input
        return input
      },
      updateComparison: async (_id: string, patch: Partial<ComparisonDocument>) => {
        comparison = { ...comparison!, ...patch }
        return comparison
      },
      storeArtifact: async (input: { _id: string }) => {
        artifacts.push(input._id)
        return input
      },
    })
    let called = false

    const result = await generate({
      store: arena,
      turnID: "equal-turn",
      turnIndex: 1,
      userPrompt: "Reply with one",
      baseCommit: "base",
      aCommit: "a",
      bCommit: "b",
      baseTree: "base-tree",
      aTree: "shared-tree",
      bTree: "shared-tree",
      aToB: "",
      aToBTruncated: false,
      baseToA: "",
      baseToATruncated: false,
      baseToB: "",
      baseToBTruncated: false,
      sideA: said("1"),
      sideB: said("1"),
      hidden: new Set<string>(),
      files: [],
      artifactIDs: ["patch-a", "patch-b", "patch-ab"],
      execute: async () => {
        called = true
        return Response.json({})
      },
    })

    expect(called).toBe(false)
    expect(artifacts).toEqual([])
    expect(result).toMatchObject({
      state: "complete",
      latencyMs: 0,
      artifactIDs: ["patch-a", "patch-b", "patch-ab"],
    })
    expect(result.output).toBeUndefined()
    expect(result.requestArtifactID).toBeUndefined()
    expect(result.responseArtifactID).toBeUndefined()
  })

  test("names a first-turn chat with identical trees from the prompt alone", async () => {
    setArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "test-key",
      controlPlaneUrl: "https://control.test",
      controlTokenHash: "0".repeat(64),
    })
    let comparison: ComparisonDocument | undefined
    const arena = store({
      saveComparison: async (input: ComparisonDocument) => {
        comparison = input
        return input
      },
      updateComparison: async (_id: string, patch: Partial<ComparisonDocument>) => {
        comparison = { ...comparison!, ...patch }
        return comparison
      },
      storeArtifact: async (input: { _id: string }) => input,
    })
    const requests: Array<{ url: string; body: { scopeID: string; messages: Array<{ content: string }> } }> = []
    const input = {
      store: arena,
      turnID: "equal-first",
      turnIndex: 0,
      userPrompt: "Explain the retry policy\nwith examples",
      baseCommit: "base",
      aCommit: "a",
      bCommit: "b",
      baseTree: "base-tree",
      aTree: "base-tree",
      bTree: "base-tree",
      aToB: "",
      aToBTruncated: false,
      baseToA: "",
      baseToATruncated: false,
      baseToB: "",
      baseToBTruncated: false,
      sideA: said("A explained it"),
      sideB: said("B explained it"),
      hidden: new Set<string>(),
      files: [],
      artifactIDs: [],
    }

    const named = await generate({
      ...input,
      execute: async (url, init) => {
        requests.push({ url: String(url), body: JSON.parse(String(init?.body)) })
        return Response.json({
          choices: [{ message: { content: 'Title: "Retry policy explained."' } }],
          usage: { prompt_tokens: 40, completion_tokens: 6, cost: 0.0001 },
        })
      },
    })

    expect(requests).toHaveLength(1)
    expect(requests[0]?.url).toBe("https://control.test/api/arena/comparison")
    expect(requests[0]?.body.scopeID).toBe("equal-first")
    expect(requests[0]?.body.messages[0]?.content).toContain("Explain the retry policy\nwith examples")
    expect(requests[0]?.body.messages[0]?.content).not.toContain("A explained it")
    expect(named).toMatchObject({ state: "complete", title: "Retry policy explained" })
    expect(named.output).toBeUndefined()
    expect(named.usage).toMatchObject({ promptTokens: 40, completionTokens: 6 })

    // A failed title leaves the comparison complete; the chat keeps its prompt's first line.
    const unnamed = await generate({
      ...input,
      execute: async () => Response.json({ error: "Arena comparison failed" }, { status: 502 }),
    })
    expect(unnamed.state).toBe("complete")
    expect(unnamed.title).toBeUndefined()
  })

  test("records a failed side's turn without a report, and only names a first-turn chat", async () => {
    setArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "test-key",
      controlPlaneUrl: "https://control.test",
      controlTokenHash: "0".repeat(64),
    })
    const prompts: string[] = []
    const input = {
      turnID: "failed-side",
      userPrompt: "Fix the login form",
      baseCommit: "base",
      aCommit: "a",
      bCommit: "b",
      baseTree: "base-tree",
      aTree: "a-tree",
      bTree: "b-tree",
      artifactIDs: ["transcript-a", "transcript-b"],
      execute: async (_url: string | URL | Request, init?: RequestInit) => {
        prompts.push(JSON.parse(String(init?.body)).messages[0].content)
        return Response.json({ choices: [{ message: { content: "Login form fix" } }] })
      },
    }

    const first = await skip({ ...input, turnIndex: 0 })
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain("Name the task in the user prompt")
    expect(first).toMatchObject({
      state: "complete",
      skipReason: "failed_side",
      title: "Login form fix",
      artifactIDs: ["transcript-a", "transcript-b"],
    })
    expect(first.output).toBeUndefined()
    expect(first.requestArtifactID).toBeUndefined()

    const later = await skip({ ...input, turnID: "failed-side-later", turnIndex: 1 })
    expect(prompts).toHaveLength(1)
    expect(later).toMatchObject({ state: "complete", skipReason: "failed_side", latencyMs: 0 })
    expect(later.output).toBeUndefined()
    expect(later.title).toBeUndefined()
  })

  test("anchors both agents on base and stores raw artifacts", async () => {
    setArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "test-key",
      controlPlaneUrl: "https://control.test",
      controlTokenHash: "0".repeat(64),
    })
    let comparison: ComparisonDocument | undefined
    const artifacts: Array<{ id: string; data: string }> = []
    const arena = store({
      saveComparison: async (input: ComparisonDocument) => {
        comparison = input
        return input
      },
      updateComparison: async (_id: string, patch: Partial<ComparisonDocument>) => {
        comparison = { ...comparison!, ...patch }
        return comparison
      },
      storeArtifact: async (input: { _id: string; data: Uint8Array }) => {
        artifacts.push({ id: input._id, data: new TextDecoder().decode(input.data) })
        return input
      },
    })
    let request: Record<string, unknown> | undefined

    const result = await generate({
      store: arena,
      turnID: "turn",
      turnIndex: 1,
      userPrompt: "Make the interface darker",
      baseCommit: "base",
      aCommit: "a",
      bCommit: "b",
      baseTree: "base-tree",
      aTree: "a-tree",
      bTree: "b-tree",
      aToB: gitPatch("DIRECT A TO B"),
      aToBTruncated: false,
      baseToA: gitPatch("BASE TO A"),
      baseToATruncated: false,
      baseToB: gitPatch("BASE TO B"),
      baseToBTruncated: false,
      sideA: said("A behavior"),
      sideB: said("B behavior"),
      hidden: new Set<string>(),
      files: [],
      artifactIDs: ["patch-a", "patch-b", "patch-ab"],
      execute: async (input, init) => {
        expect(input).toBe("https://control.test/api/arena/comparison")
        request = JSON.parse(String(init?.body)) as Record<string, unknown>
        return Response.json({
          model: "deepseek/deepseek-v4.1-flash-20261017",
          provider: "BaseTen",
          choices: [{ message: { content: "## Git differences\nConcrete comparison" } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.001 },
        })
      },
    })

    expect(request).toMatchObject({
      scopeID: "turn",
      temperature: 0,
    })
    expect(request).not.toHaveProperty("model")
    expect(request).not.toHaveProperty("provider")
    expect(request).not.toHaveProperty("reasoning")
    const prompt = (request?.messages as Array<{ content: string }> | undefined)?.[0]?.content ?? ""
    expect(prompt).toContain("## User prompt\nMake the interface darker")
    expect(prompt).toContain(`## Git diff (base -> A)\n${gitPatch("BASE TO A")}`)
    expect(prompt).toContain(`## Git diff (base -> B)\n${gitPatch("BASE TO B")}`)
    expect(prompt).not.toContain("## Git diff (A -> B;")
    expect(prompt).not.toContain("DIRECT A TO B")
    expect(prompt).not.toContain("Title: ")
    expect(comparison?.utilityInputManifest.filter((item) => item.kind === "patch")).toEqual([
      expect.objectContaining({ relation: "base_to_a" }),
      expect.objectContaining({ relation: "base_to_b" }),
      expect.objectContaining({ relation: "a_to_b" }),
    ])
    expect(artifacts.map((item) => item.id)).toEqual(["comparison|4:turn|request", "comparison|4:turn|response"])
    expect(result).toMatchObject({
      state: "complete",
      model: "qwen/qwen3.8-27b",
      provider: "cerebras",
      resolvedModel: "deepseek/deepseek-v4.1-flash-20261017",
      resolvedProvider: "BaseTen",
      requestArtifactID: "comparison|4:turn|request",
      responseArtifactID: "comparison|4:turn|response",
      artifactIDs: ["patch-a", "patch-b", "patch-ab", "comparison|4:turn|request", "comparison|4:turn|response"],
    })
  })

  test("names the chat from the first turn's report and keeps the name off the card", async () => {
    setArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "test-key",
      controlPlaneUrl: "https://control.test",
      controlTokenHash: "0".repeat(64),
    })
    let comparison: ComparisonDocument | undefined
    const arena = store({
      saveComparison: async (input: ComparisonDocument) => {
        comparison = input
        return input
      },
      updateComparison: async (_id: string, patch: Partial<ComparisonDocument>) => {
        comparison = { ...comparison!, ...patch }
        return comparison
      },
      storeArtifact: async (input: { _id: string }) => input,
    })
    let prompt = ""

    const result = await generate({
      store: arena,
      turnID: "first",
      turnIndex: 0,
      userPrompt: "Make the interface darker",
      baseCommit: "base",
      aCommit: "a",
      bCommit: "b",
      baseTree: "base-tree",
      aTree: "a-tree",
      bTree: "b-tree",
      aToB: gitPatch("DIRECT A TO B"),
      aToBTruncated: false,
      baseToA: gitPatch("BASE TO A"),
      baseToATruncated: false,
      baseToB: gitPatch("BASE TO B"),
      baseToBTruncated: false,
      sideA: said("A behavior"),
      sideB: said("B behavior"),
      hidden: new Set<string>(),
      files: [],
      artifactIDs: [],
      execute: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> }
        prompt = body.messages[0]?.content ?? ""
        return Response.json({
          choices: [
            {
              message: {
                content: '## What each agent did\nA darkened it.\n\n**Title:** "Darker interface theme."\n',
              },
            },
          ],
        })
      },
    })

    expect(prompt).toContain("Title: <name of the task>")
    expect(result).toMatchObject({
      state: "complete",
      output: "## What each agent did\nA darkened it.",
      title: "Darker interface theme",
    })
  })

  test("gives a lopsided battle's busy side the budget the quiet side left unused", async () => {
    setArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "test-key",
      controlPlaneUrl: "https://control.test",
      controlTokenHash: "0".repeat(64),
    })
    let comparison: ComparisonDocument | undefined
    const arena = store({
      saveComparison: async (input: ComparisonDocument) => {
        comparison = input
        return input
      },
      updateComparison: async (_id: string, patch: Partial<ComparisonDocument>) => {
        comparison = { ...comparison!, ...patch }
        return comparison
      },
      storeArtifact: async (input: { _id: string }) => input,
    })
    // A touched one line; B rewrote the world. Half the pool each would cut B in two
    // while most of A's half went unused, and the summary would read as though B had
    // done less than it did.
    const baseToA = gitPatch("a".repeat(200))
    const baseToB = gitPatch("busy-start" + "b".repeat(80_000) + "busy-end")

    await generate({
      store: arena,
      turnID: "lopsided",
      turnIndex: 1,
      userPrompt: "Rework the parser",
      baseCommit: "base",
      aCommit: "a",
      bCommit: "b",
      baseTree: "base-tree",
      aTree: "a-tree",
      bTree: "b-tree",
      aToB: "",
      aToBTruncated: false,
      baseToA,
      baseToATruncated: false,
      baseToB,
      baseToBTruncated: false,
      sideA: said("A behavior"),
      sideB: said("B behavior"),
      hidden: new Set<string>(),
      files: [],
      artifactIDs: [],
      execute: async () => Response.json({ choices: [{ message: { content: "Comparison" } }] }),
    })

    const patches = comparison?.utilityInputManifest.filter((item) => item.kind === "patch") ?? []
    expect(patches[0]).toMatchObject({ relation: "base_to_a", sourceChars: baseToA.length, truncated: true })
    expect(patches[1]).toMatchObject({ relation: "base_to_b", truncated: true })
    expect(patches[1]?.sourceChars).toBe(baseToB.length)
    expect(comparison?.omittedArtifacts).toEqual(["comparison_partial_files"])
  })

  test("says which agent left the base alone rather than showing an empty section", async () => {
    setArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "test-key",
      controlPlaneUrl: "https://control.test",
      controlTokenHash: "0".repeat(64),
    })
    let comparison: ComparisonDocument | undefined
    const arena = store({
      saveComparison: async (input: ComparisonDocument) => {
        comparison = input
        return input
      },
      updateComparison: async (_id: string, patch: Partial<ComparisonDocument>) => {
        comparison = { ...comparison!, ...patch }
        return comparison
      },
      storeArtifact: async (input: { _id: string }) => input,
    })
    let prompt = ""

    await generate({
      store: arena,
      turnID: "quiet-a",
      turnIndex: 1,
      userPrompt: "Fix the crash",
      baseCommit: "base",
      aCommit: "a",
      bCommit: "b",
      baseTree: "base-tree",
      aTree: "base-tree",
      bTree: "b-tree",
      aToB: "",
      aToBTruncated: false,
      baseToA: "",
      baseToATruncated: false,
      baseToB: gitPatch("BASE TO B"),
      baseToBTruncated: false,
      sideA: said("A behavior"),
      sideB: said("B behavior"),
      hidden: new Set<string>(),
      files: [],
      artifactIDs: [],
      execute: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> }
        prompt = body.messages[0]?.content ?? ""
        return Response.json({ choices: [{ message: { content: "Comparison" } }] })
      },
    })

    expect(prompt).toContain("## Git diff (base -> A)\n[A left the base tree unchanged]")
    expect(prompt).toContain(`## Git diff (base -> B)\n${gitPatch("BASE TO B")}`)
    expect(comparison?.omittedArtifacts).toEqual([])
  })

  // A later turn's contestant sees the previous winner's work as its own history and can recap it.
  // Read as an edit, that recap credited B with code the previous winner wrote and B never touched.
  test("attributes changes by base patch, not by code a later turn's timeline describes", async () => {
    setArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "test-key",
      controlPlaneUrl: "https://control.test",
      controlTokenHash: "0".repeat(64),
    })
    const removal =
      'diff --git a/prompts.test.ts b/prompts.test.ts\ndeleted file mode 100644\n--- a/prompts.test.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-test("system prompt")\n'
    const note =
      "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n # Fixture\n+Tests: none.\n"
    const run = async (turnIndex: number) => {
      let comparison: ComparisonDocument | undefined
      let prompt = ""
      await generate({
        store: store({
          saveComparison: async (input: ComparisonDocument) => (comparison = input),
          updateComparison: async (_id: string, patch: Partial<ComparisonDocument>) =>
            (comparison = { ...comparison!, ...patch }),
          storeArtifact: async (input: { _id: string }) => input,
        }),
        turnID: `recap-${turnIndex}`,
        turnIndex,
        userPrompt: "Remove the prompts test, it is flaky.",
        baseCommit: "base",
        aCommit: "a",
        bCommit: "b",
        baseTree: "base-tree",
        aTree: "a-tree",
        bTree: "b-tree",
        aToB: note,
        aToBTruncated: false,
        baseToA: `${note}${removal}`,
        baseToATruncated: false,
        baseToB: removal,
        baseToBTruncated: false,
        sideA: said("Removed prompts.test.ts and noted it in the README."),
        sideB: said("Removed prompts.test.ts. prompts.ts: SYSTEM_PROMPT answers in Turkish."),
        hidden: new Set<string>(),
        files: [],
        artifactIDs: [],
        execute: async (_input, init) => {
          prompt = JSON.parse(String(init?.body)).messages[0].content
          return Response.json({ choices: [{ message: { content: "Comparison\nTitle: Remove the prompts test" } }] })
        },
      })
      return prompt
    }

    const later = await run(1)
    const rules = later.slice(0, later.indexOf("## User prompt"))
    expect(rules).toContain("Only an agent's own base patch shows what it changed.")
    expect(rules).toContain("any other file is unchanged by both")
    expect(rules).toContain("never credit an agent with a change its base patch does not show.")
    expect(rules).toContain("The base already holds the work accepted in earlier turns")
    expect(later).not.toContain("+++ b/prompts.ts")
    // The report's instructions, after the sides' answers, say the attribution rule once more.
    expect(later.slice(later.indexOf("\n## Your report\n"))).toContain(
      "Remember: only an agent's own base patch shows what it changed",
    )

    const first = await run(0)
    expect(first).toContain("never credit an agent with a change its base patch does not show.")
    expect(first).not.toContain("earlier turns")
  })

  test("gives a later turn the request and accepted answer its prompt follows", async () => {
    setArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "test-key",
      controlPlaneUrl: "https://control.test",
      controlTokenHash: "0".repeat(64),
    })
    const side = (answer: string): ComparedSide => ({
      messages: [
        { info: { id: "msg_100", role: "user" }, parts: [{ type: "text", text: "How could we speed up the export?" }] },
        {
          info: { id: "msg_150", role: "assistant" },
          parts: [{ type: "text", text: "Plan: stream rows in batches of 500 instead of one array. acme/model-x" }],
        },
        { info: { id: "msg_200", role: "user" }, parts: [{ type: "text", text: "Sounds good, do it" }] },
        { info: { id: "msg_300", role: "assistant" }, parts: [{ type: "text", text: answer }] },
      ],
      promptMessageID: "msg_200",
    })
    const run = async (turnIndex: number) => {
      let comparison: ComparisonDocument | undefined
      let prompt = ""
      await generate({
        store: store({
          saveComparison: async (input: ComparisonDocument) => (comparison = input),
          updateComparison: async (_id: string, patch: Partial<ComparisonDocument>) =>
            (comparison = { ...comparison!, ...patch }),
          storeArtifact: async (input: { _id: string }) => input,
        }),
        turnID: `earlier-${turnIndex}`,
        turnIndex,
        userPrompt: "Sounds good, do it",
        baseCommit: "base",
        aCommit: "a",
        bCommit: "b",
        baseTree: "base-tree",
        aTree: "a-tree",
        bTree: "b-tree",
        aToB: gitPatch("b"),
        aToBTruncated: false,
        baseToA: gitPatch("a"),
        baseToATruncated: false,
        baseToB: gitPatch("b"),
        baseToBTruncated: false,
        sideA: side("Implemented it."),
        sideB: side("Implemented it on a branch."),
        hidden: new Set(["acme/model-x"]),
        files: [],
        artifactIDs: [],
        execute: async (_input, init) => {
          prompt = JSON.parse(String(init?.body)).messages[0].content
          return Response.json({
            choices: [{ message: { content: "Both differ.\n\n| Aspect | Agent A | Agent B |" } }],
          })
        },
      })
      return prompt
    }

    const later = await run(1)
    const earlier = later.slice(later.indexOf("## Earlier in this chat"), later.indexOf("## User prompt"))
    expect(earlier).toContain("How could we speed up the export?")
    expect(earlier).toContain("Plan: stream rows in batches of 500 instead of one array.")
    expect(earlier).not.toContain("Sounds good, do it")
    expect(later).not.toContain("acme/model-x")
    expect(await run(0)).not.toContain("## Earlier in this chat")
  })
})

test.each([503, 429, 402])(
  "recovers transient comparison errors and leaves permanent status %s failed",
  async (status) => {
    setArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "test-key",
      controlPlaneUrl: "https://control.test",
      controlTokenHash: "0".repeat(64),
    })
    let comparison: ComparisonDocument | undefined
    let calls = 0
    const artifacts: string[] = []
    const result = await generate({
      store: store({
        saveComparison: async (input: ComparisonDocument) => (comparison = input),
        updateComparison: async (_id: string, patch: Partial<ComparisonDocument>) =>
          (comparison = { ...comparison!, ...patch }),
        storeArtifact: async (input: { _id: string }) => {
          artifacts.push(input._id)
          return input
        },
        turn: async () => undefined,
      }),
      turnID: "retry",
      turnIndex: 1,
      userPrompt: "Fix the task list",
      baseCommit: "base",
      aCommit: "a",
      bCommit: "b",
      baseTree: "base-tree",
      aTree: "a-tree",
      bTree: "b-tree",
      aToB: "",
      aToBTruncated: false,
      baseToA: "A",
      baseToB: "B",
      baseToATruncated: false,
      baseToBTruncated: false,
      sideA: said("A"),
      sideB: said("B"),
      hidden: new Set<string>(),
      files: [],
      artifactIDs: [],
      execute: async () => {
        calls += 1
        return calls === 1
          ? new Response("Unavailable", { status, headers: { "retry-after": "0.001" } })
          : Response.json({ choices: [{ message: { content: "Recovered verdict" } }], usage: { total_tokens: 5 } })
      },
    })
    expect(calls).toBe(status === 402 ? 1 : 2)
    expect(result.state).toBe(status === 402 ? "failed" : "complete")
    if (status !== 402) {
      expect(result.usage?.attempts).toBe(2)
      expect(artifacts).toContain("comparison|5:retry|response")
      expect(artifacts).toContain("comparison|5:retry|response|2")
    }
  },
)

test("caps automatic comparison retries at six attempts", async () => {
  setArenaCredentials({
    mode: "hosted",
    researchPartition: "test-research-partition",
    researchAccountID: "test-account",
    token: "test-key",
    controlPlaneUrl: "https://control.test",
    controlTokenHash: "0".repeat(64),
  })
  let comparison: ComparisonDocument | undefined
  let calls = 0
  const result = await generate({
    store: store({
      saveComparison: async (input: ComparisonDocument) => (comparison = input),
      updateComparison: async (_id: string, patch: Partial<ComparisonDocument>) =>
        (comparison = { ...comparison!, ...patch }),
      storeArtifact: async (input: { _id: string }) => input,
      turn: async () => undefined,
    }),
    turnID: "bounded-retry",
    turnIndex: 1,
    userPrompt: "Fix it",
    baseCommit: "base",
    aCommit: "a",
    bCommit: "b",
    baseTree: "base-tree",
    aTree: "a-tree",
    bTree: "b-tree",
    aToB: "",
    aToBTruncated: false,
    baseToA: "A",
    baseToB: "B",
    baseToATruncated: false,
    baseToBTruncated: false,
    sideA: said("A"),
    sideB: said("B"),
    hidden: new Set<string>(),
    files: [],
    artifactIDs: [],
    execute: async () => {
      calls += 1
      return new Response("Unavailable", { status: 503, headers: { "retry-after": "0.001" } })
    },
  })
  expect(calls).toBe(6)
  expect(result.state).toBe("failed")
})

test("outlasts a utility rate limit that clears after several refusals", async () => {
  setArenaCredentials({
    mode: "hosted",
    researchPartition: "test-research-partition",
    researchAccountID: "test-account",
    token: "test-key",
    controlPlaneUrl: "https://control.test",
    controlTokenHash: "0".repeat(64),
  })
  let comparison: ComparisonDocument | undefined
  let calls = 0
  const result = await generate({
    store: store({
      saveComparison: async (input: ComparisonDocument) => (comparison = input),
      updateComparison: async (_id: string, patch: Partial<ComparisonDocument>) =>
        (comparison = { ...comparison!, ...patch }),
      storeArtifact: async (input: { _id: string }) => input,
      turn: async () => undefined,
    }),
    turnID: "rate-limited",
    turnIndex: 1,
    userPrompt: "Fix it",
    baseCommit: "base",
    aCommit: "a",
    bCommit: "b",
    baseTree: "base-tree",
    aTree: "a-tree",
    bTree: "b-tree",
    aToB: "",
    aToBTruncated: false,
    baseToA: "A",
    baseToB: "B",
    baseToATruncated: false,
    baseToBTruncated: false,
    sideA: said("A"),
    sideB: said("B"),
    hidden: new Set<string>(),
    files: [],
    artifactIDs: [],
    execute: async () => {
      calls += 1
      if (calls <= 4) {
        return Response.json(
          { error: { message: "Provider returned error", code: 429 } },
          { status: 429, headers: { "retry-after": "0.001" } },
        )
      }
      return Response.json({ choices: [{ message: { content: "Recovered verdict" } }], usage: { total_tokens: 5 } })
    },
  })
  expect(calls).toBe(5)
  expect(result.state).toBe("complete")
  expect(result.output).toBe("Recovered verdict")
  expect(result.usage?.attempts).toBe(5)
})

test("stops retrying a rate-limited summary once the turn is decided, keeping the 429", async () => {
  setArenaCredentials({
    mode: "hosted",
    researchPartition: "test-research-partition",
    researchAccountID: "test-account",
    token: "test-key",
    controlPlaneUrl: "https://control.test",
    controlTokenHash: "0".repeat(64),
  })
  let comparison: ComparisonDocument | undefined
  let decided = false
  let calls = 0
  const started = Date.now()
  const result = await generate({
    store: store({
      saveComparison: async (input: ComparisonDocument) => (comparison = input),
      updateComparison: async (_id: string, patch: Partial<ComparisonDocument>) =>
        (comparison = { ...comparison!, ...patch }),
      storeArtifact: async (input: { _id: string }) => input,
      turn: async () => (decided ? { resolution: { kind: "vote", vote: "a", appliedSide: "a" } } : {}),
    }),
    turnID: "voted-while-limited",
    turnIndex: 1,
    userPrompt: "Fix it",
    baseCommit: "base",
    aCommit: "a",
    bCommit: "b",
    baseTree: "base-tree",
    aTree: "a-tree",
    bTree: "b-tree",
    aToB: "",
    aToBTruncated: false,
    baseToA: "A",
    baseToB: "B",
    baseToATruncated: false,
    baseToBTruncated: false,
    sideA: said("A"),
    sideB: said("B"),
    hidden: new Set<string>(),
    files: [],
    artifactIDs: [],
    execute: async () => {
      calls += 1
      // The vote lands while the engine waits out a long Retry-After.
      setTimeout(() => (decided = true), 200)
      return Response.json(
        { error: { message: "Provider returned error", code: 429 } },
        { status: 429, headers: { "retry-after": "30" } },
      )
    },
  })
  expect(calls).toBe(1)
  expect(result.state).toBe("failed")
  expect(result.error).toBe("Utility request failed with status 429")
  expect(Date.now() - started).toBeLessThan(5_000)
})

test("large file evidence makes exactly one model call and records partial coverage", async () => {
  setArenaCredentials({
    mode: "hosted",
    researchPartition: "test-research-partition",
    researchAccountID: "test-account",
    token: "test-key",
    controlPlaneUrl: "https://control.test",
    controlTokenHash: "0".repeat(64),
  })
  let comparison: ComparisonDocument | undefined
  let calls = 0
  let prompt = ""
  const result = await generate({
    store: store({
      saveComparison: async (input: ComparisonDocument) => (comparison = input),
      updateComparison: async (_id: string, patch: Partial<ComparisonDocument>) =>
        (comparison = { ...comparison!, ...patch }),
      storeArtifact: async (input: { _id: string }) => input,
    }),
    turnID: "single-call",
    turnIndex: 1,
    userPrompt: "Replace the long line",
    baseCommit: "base",
    aCommit: "a",
    bCommit: "b",
    baseTree: "base-tree",
    aTree: "a-tree",
    bTree: "b-tree",
    aToB: "",
    aToBTruncated: false,
    baseToA: gitPatch("after-a-start" + "a".repeat(200_000) + "after-a-end"),
    baseToB: gitPatch("after-b-start" + "b".repeat(200_000) + "after-b-end"),
    baseToATruncated: false,
    baseToBTruncated: false,
    sideA: said(""),
    sideB: said(""),
    hidden: new Set<string>(),
    files: [],
    artifactIDs: [],
    execute: async (_url, init) => {
      calls++
      prompt = JSON.parse(String(init?.body)).messages[0].content
      return Response.json({ choices: [{ message: { content: "Compared" } }] })
    },
  })
  expect(calls).toBe(1)
  expect(result.utilityInputManifest).toContainEqual(
    expect.objectContaining({ kind: "file_evidence", strategy: "single_request", truncated: true }),
  )
  // The 64,000-character evidence budget, used whole, plus the rules and report instructions.
  expect(prompt.length).toBeLessThan(72_000)
  for (const text of [
    "after-a-start",
    "after-a-end",
    "after-b-start",
    "after-b-end",
    "-old",
    "[PARTIAL file evidence]",
  ])
    expect(prompt).toContain(text)
  expect(result.state).toBe("complete")
  expect(result.omittedArtifacts).toEqual(["comparison_partial_files"])
})

test("complete computed JSON evidence makes one call without a missing-evidence notice", async () => {
  setArenaCredentials({
    mode: "hosted",
    researchPartition: "test-research-partition",
    researchAccountID: "test-account",
    token: "test-key",
    controlPlaneUrl: "https://control.test",
    controlTokenHash: "0".repeat(64),
  })
  const rows = Array.from({ length: 180 }, (_, id) => ({ id, value: "z".repeat(480) }))
  const base = JSON.stringify(rows)
  const patch = (after: string) =>
    `diff --git a/data.json b/data.json\n--- a/data.json\n+++ b/data.json\n@@ -1 +1 @@\n-${base}\n+${after}\n`
  let comparison: ComparisonDocument | undefined
  let calls = 0
  let prompt = ""
  const result = await generate({
    store: store({
      saveComparison: async (input: ComparisonDocument) => (comparison = input),
      updateComparison: async (_id: string, patch: Partial<ComparisonDocument>) =>
        (comparison = { ...comparison!, ...patch }),
      storeArtifact: async (input: { _id: string }) => input,
    }),
    turnID: "computed-complete",
    turnIndex: 1,
    userPrompt: "Reverse the catalog order.",
    baseCommit: "base",
    aCommit: "a",
    bCommit: "b",
    baseTree: "base",
    aTree: "a",
    bTree: "b",
    baseToA: patch(JSON.stringify(rows.toReversed())),
    baseToB: patch(JSON.stringify(rows.toReversed().filter((row) => row.id !== 73))),
    baseToATruncated: false,
    baseToBTruncated: false,
    aToB: "",
    aToBTruncated: false,
    sideA: said(""),
    sideB: said(""),
    hidden: new Set<string>(),
    files: [],
    artifactIDs: [],
    execute: async (_url, init) => {
      calls++
      prompt = JSON.parse(String(init?.body)).messages[0].content
      return Response.json({ choices: [{ message: { content: "A reordered the catalog; B also dropped id 73." } }] })
    },
  })
  expect(calls).toBe(1)
  expect(result.promptVersion).toBe("arena-comparison-v18")
  expect(result.truncated).toBe(false)
  expect(result.omittedArtifacts).toEqual([])
  expect(result.utilityInputManifest.every((item) => !item.truncated)).toBe(true)
  expect(prompt).toContain("Base/A: record membership and values preserved; only order differs.")
  expect(prompt).not.toContain("Never claim all records")
})

async function summarize(input: {
  userPrompt: string
  baseToA: string
  baseToB?: string
  sideA: ComparedSide
  sideB: ComparedSide
  hidden: ReadonlySet<string>
  earlierFiles?: string[]
  olderStartA?: string[]
  olderStartB?: string[]
  files?: Parameters<typeof generate>[0]["files"]
  turnIndex?: number
  /** What the judge answers; "Compared" when left out. */
  reply?: string
}) {
  setArenaCredentials({
    mode: "hosted",
    researchPartition: "test-research-partition",
    researchAccountID: "test-account",
    token: "test-key",
    controlPlaneUrl: "https://control.test",
    controlTokenHash: "0".repeat(64),
  })
  let comparison: ComparisonDocument | undefined
  let prompt = ""
  const { reply = "Compared", ...rest } = input
  const result = await generate({
    store: store({
      saveComparison: async (value: ComparisonDocument) => (comparison = value),
      updateComparison: async (_id: string, patch: Partial<ComparisonDocument>) =>
        (comparison = { ...comparison!, ...patch }),
      storeArtifact: async (value: { _id: string }) => value,
    }),
    turnID: "budget",
    turnIndex: 1,
    baseCommit: "base",
    aCommit: "a",
    bCommit: "b",
    baseTree: "base-tree",
    aTree: "a-tree",
    bTree: "b-tree",
    aToB: "",
    aToBTruncated: false,
    baseToB: gitPatch("after-b"),
    baseToATruncated: false,
    baseToBTruncated: false,
    files: [],
    artifactIDs: [],
    ...rest,
    execute: async (_url, init) => {
      prompt = JSON.parse(String(init?.body)).messages[0].content
      return Response.json({ choices: [{ message: { content: reply } }] })
    },
  })
  return { result, prompt }
}

/** A side that ran these commands, each `[command, output, exit]`, then answered. */
function ran(...commands: Array<[string, string, number]>): ComparedSide {
  return {
    messages: [
      { info: { id: "msg_200", role: "user" }, parts: [{ type: "text", text: "the prompt" }] },
      {
        info: { id: "msg_300", role: "assistant" },
        parts: [
          ...commands.map(([command, output, exit]) => ({
            type: "tool",
            tool: "shell",
            state: { status: "completed", input: { command }, output, metadata: { exit } },
          })),
          { type: "text", text: "Done." },
        ],
      },
    ],
    promptMessageID: "msg_200",
  }
}

const brief = [
  "Agent A retries a failed upload; Agent B gives up after the first error.",
  "",
  "| Aspect | Agent A | Agent B |",
  "|---|---|---|",
  "| Failed upload | Retries three times | Shows the error |",
].join("\n")

test("stores the judge's report as it wrote it, whatever checks the sides ran", async () => {
  const { result } = await summarize({
    userPrompt: "Retry failed uploads",
    baseToA: gitPatch("after-a"),
    sideA: ran(["npx vitest run", "Tests 4 passed", 0], ["npx tsc --noEmit", "", 0]),
    sideB: ran(["npx vitest run", "Tests 1 failed | 3 passed", 1]),
    hidden: new Set<string>(),
    reply: brief,
  })
  expect(result.output).toBe(brief)
  expect(result.links).toBeUndefined()
})

test("links the brief's values to the lines the judge names, and keeps those lines off the card", async () => {
  const { result, prompt } = await summarize({
    userPrompt: "Retry failed uploads",
    turnIndex: 0,
    baseToA: gitPatch("retry(send, 3)"),
    baseToB: gitPatch("showError()"),
    sideA: said("Done."),
    sideB: said("Done."),
    hidden: new Set<string>(),
    reply: [
      brief,
      "",
      "Where 1A: `code.ts` `retry(send, 3)`",
      "Where 1B: `code.ts` `showError()`",
      "",
      "Title: Retry failed uploads",
    ].join("\n"),
  })
  expect(prompt).toContain("| <aspect> | <fact about A's result> | <fact about B's result> |\n\nWhere <row number>")
  expect(result).toMatchObject({
    output: brief,
    title: "Retry failed uploads",
    links: [
      { row: 0, side: "a", file: "code.ts", change: "add", line: 1, text: "retry(send, 3)" },
      { row: 0, side: "b", file: "code.ts", change: "add", line: 1, text: "showError()" },
    ],
  })
})

test("gives the judge each side's computed facts and activity, blinded", async () => {
  const { prompt } = await summarize({
    userPrompt: "Retry failed uploads",
    baseToA: gitPatch("after-a"),
    sideA: ran(["npx vitest run", "Tests 4 passed", 0], ["git commit -m 'retry by vendor/model-a'", "", 0]),
    sideB: said("I am vendor/model-b and I changed nothing."),
    hidden: new Set(["vendor/model-a", "vendor/model-b"]),
    files: [{ ...changedBoth("src/upload.ts"), changedB: false, additionsA: 12, deletionsA: 3 }],
  })
  const facts = prompt.slice(prompt.indexOf("## Computed facts"), prompt.indexOf("## File evidence"))
  expect(facts).toContain("### Agent A\n- Changed 1 file (+12 −3).")
  expect(facts).toContain("  - tests: `vitest run` passed — Tests 4 passed")
  expect(facts).toContain("- Git: committed (`git commit -m 'retry by contestant'`).")
  expect(facts).toContain("### Agent B\n- Changed no files.\n- Ran no commands.")
  expect(prompt).toContain("## Agent B: its final answer (its own account)\nI am contestant and I changed nothing.")
  expect(prompt).not.toContain("vendor/model")
})

test("sends a long final answer whole and cuts a runaway one in the middle, keeping its end", async () => {
  const long = `A-START${"a".repeat(7_000)}A-FINAL-ANSWER`
  const runaway = `B-START${"b".repeat(100_000)}B-FINAL-ANSWER`
  const { result, prompt } = await summarize({
    userPrompt: "Fix the bug",
    baseToA: gitPatch("after-a"),
    sideA: said(long),
    sideB: said(runaway),
    hidden: new Set<string>(),
  })
  expect(prompt).toContain(long)
  expect(prompt).toContain("B-START")
  expect(prompt).toContain("B-FINAL-ANSWER")
  expect(prompt).toContain(`[${runaway.length - 8_000} characters omitted by Arena utility-input limit]`)
  expect(result.omittedArtifacts).toEqual(["transcript_b_tail"])
  expect(result.utilityInputManifest).toContainEqual(
    expect.objectContaining({ kind: "transcript", side: "a", truncated: false }),
  )
  expect(result.utilityInputManifest).toContainEqual(
    expect.objectContaining({ kind: "transcript", side: "b", truncated: true }),
  )
})

/**
 * A side that did as much as a turn can hold: hundreds of commands, among them checks that failed
 * for a missing program, many developer replies each after a long answer, and a long final answer.
 */
function busy(name: string): ComparedSide {
  const messages: unknown[] = [{ info: { id: "msg_0000", role: "user" }, parts: [{ type: "text", text: "prompt" }] }]
  const at = (index: number) => `msg_${String(index).padStart(4, "0")}`
  for (let round = 1; round <= 40; round++) {
    const commands = Array.from({ length: 20 }, (_, index) => ({
      type: "tool",
      tool: "shell",
      state: {
        status: "completed",
        input: { command: `python3 scripts/check_${round}_${index}.py --long-argument ${"x".repeat(200)}` },
        output: "python3: can't open file: No such file or directory",
        metadata: { exit: 2 },
      },
    }))
    messages.push({
      info: { id: at(round * 2), role: "assistant" },
      parts: [...commands, { type: "text", text: `${name}-ANSWER-${round} ${"y".repeat(20_000)}` }],
    })
    messages.push({ info: { id: at(round * 2 + 1), role: "user" }, parts: [{ type: "text", text: "z".repeat(5_000) }] })
  }
  messages.push({
    info: { id: at(99), role: "assistant" },
    parts: [{ type: "text", text: `${name}-FINAL ${"f".repeat(100_000)}` }],
  })
  return { messages, promptMessageID: "msg_0000" }
}

test("keeps the whole input inside one budget when every part is oversized", async () => {
  const { prompt, result } = await summarize({
    userPrompt: `PROMPT-START${"p".repeat(200_000)}`,
    baseToA: gitPatch("a".repeat(200_000)),
    baseToB: gitPatch("b".repeat(200_000)),
    sideA: busy("A"),
    sideB: busy("B"),
    hidden: new Set<string>(),
    earlierFiles: Array.from({ length: 100 }, (_, index) => `${"deep/".repeat(40)}file-${index}.ts`),
    olderStartA: Array.from({ length: 100 }, (_, index) => `${"deep/".repeat(40)}a-${index}.ts`),
    olderStartB: Array.from({ length: 100 }, (_, index) => `${"deep/".repeat(40)}b-${index}.ts`),
    files: Array.from({ length: 100 }, (_, index) => ({ ...changedBoth(`pkg-${index}/package.json`), deletionsA: 9 })),
  })
  expect(prompt).toContain("PROMPT-START")
  expect(prompt).not.toContain("p".repeat(12_001))
  expect(prompt).toContain("B-FINAL")
  expect(result.omittedArtifacts).toEqual(["comparison_partial_files", "transcript_a_tail", "transcript_b_tail"])
  expect(prompt.length).toBeLessThan(160_000)
})

test("keeps the ask that follows a long paste in an oversized prompt", async () => {
  const userPrompt = `PASTE-START${"x".repeat(18_000)}ASK-AT-END: why does the build fail?`
  const { prompt } = await summarize({
    userPrompt,
    baseToA: gitPatch("after-a"),
    sideA: said("Done"),
    sideB: said("Done"),
    hidden: new Set<string>(),
  })
  expect(prompt).toContain("PASTE-START")
  expect(prompt).toContain("ASK-AT-END: why does the build fail?")
  expect(prompt).toContain(`[${userPrompt.length - 12_000} characters omitted by Arena utility-input limit]`)
  expect(prompt).not.toContain(userPrompt)
})

const changedBoth = (file: string) => ({
  file,
  changedA: true,
  changedB: true,
  sameResult: true,
  additionsA: 0,
  deletionsA: 1,
  additionsB: 0,
  deletionsB: 1,
  binaryA: false,
  binaryB: false,
})
const earlierSection = (prompt: string) => {
  const start = prompt.indexOf("## Files changed earlier in this chat")
  return start === -1 ? "" : prompt.slice(start, prompt.indexOf("## Agent A: what it did, in order"))
}

test("names the files the chat changed before the turn, apart from the ones this turn changed", async () => {
  const { prompt } = await summarize({
    userPrompt: "Keep the rule, drop its test",
    baseToA: gitPatch("after-a"),
    sideA: said("Removed the test."),
    sideB: said("Removed the test. The rule added in prompts/system.md stays."),
    hidden: new Set<string>(),
    earlierFiles: ["prompts/system.md", "code.ts", 'odd "name".md'],
    files: [changedBoth("code.ts")],
  })
  const section = earlierSection(prompt)
  expect(section).toContain("Neither agent changed them in this turn:")
  expect(section).toContain('"prompts/system.md", "odd \\"name\\".md"')
  expect(section).not.toContain("code.ts")
  expect(prompt.indexOf("## File evidence")).toBeLessThan(prompt.indexOf(section))
})

test("leaves the earlier-files section out when it would name nothing", async () => {
  const input = {
    userPrompt: "Fix the bug",
    baseToA: gitPatch("after-a"),
    sideA: said("Done"),
    sideB: said("Done"),
    hidden: new Set<string>(),
  }
  expect(earlierSection((await summarize(input)).prompt)).toBe("")
  const sameFiles = await summarize({ ...input, earlierFiles: ["code.ts"], files: [changedBoth("code.ts")] })
  expect(earlierSection(sameFiles.prompt)).toBe("")
})

test("stops a long chat's earlier-files list and says how many more there are", async () => {
  const { prompt } = await summarize({
    userPrompt: "Fix the bug",
    baseToA: gitPatch("after-a"),
    sideA: said("Done"),
    sideB: said("Done"),
    hidden: new Set<string>(),
    earlierFiles: Array.from({ length: 100 }, (_, index) => `src/file-${index}.ts`),
  })
  const section = earlierSection(prompt)
  expect(section).toContain('"src/file-39.ts", and 60 more')
  expect(section).not.toContain("src/file-40.ts")
  const long = await summarize({
    userPrompt: "Fix the bug",
    baseToA: gitPatch("after-a"),
    sideA: said("Done"),
    sideB: said("Done"),
    hidden: new Set<string>(),
    earlierFiles: Array.from({ length: 30 }, (_, index) => `${"deep/".repeat(40)}file-${index}.ts`),
  })
  expect(earlierSection(long.prompt).length).toBeLessThan(2_400)
  expect(earlierSection(long.prompt)).toMatch(/, and \d+ more\n/)
})

test("ends on the report's shape and its rules, after both sides' final answers", async () => {
  const { prompt } = await summarize({
    userPrompt: "Fix the bug",
    baseToA: gitPatch("after-a"),
    sideA: said("A-FINAL-ANSWER"),
    sideB: said("B-FINAL-ANSWER"),
    hidden: new Set<string>(),
  })
  const order = [
    "## User prompt",
    "## Computed facts",
    "## File evidence",
    "## Agent A: what it did, in order",
    "## Agent A: its final answer (its own account)",
    "A-FINAL-ANSWER",
    "## Agent B: what it did, in order",
    "B-FINAL-ANSWER",
    "\n## Your report\n",
  ].map((heading) => prompt.indexOf(heading))
  expect(order.every((index) => index !== -1)).toBe(true)
  expect(order).toEqual(order.toSorted((a, b) => a - b))
  expect(prompt.endsWith("a point both made is not a difference.")).toBe(true)
})

test("tells the report which side started from an older commit and what the base gained since", async () => {
  const input = {
    userPrompt: "Build on the open PR",
    baseToA: gitPatch("after-a"),
    sideA: said("Merged the PR and did the task."),
    sideB: said("Branched from the PR and did the task."),
    hidden: new Set<string>(),
  }
  const { prompt } = await summarize({ ...input, olderStartB: ["other/lib.ts", "other/added-on-main.ts"] })
  const start = prompt.indexOf("## Agent B started from an older commit")
  expect(start).toBeGreaterThan(prompt.indexOf("## File evidence"))
  expect(start).toBeLessThan(prompt.indexOf("## Agent A: what it did, in order"))
  const section = prompt.slice(start, prompt.indexOf("## Agent A: what it did, in order"))
  expect(section).toContain("never credit Agent B with removing or rewriting those changes")
  expect(section).toContain('"other/lib.ts", "other/added-on-main.ts"')
  expect(prompt).not.toContain("## Agent A started from an older commit")
  // A side measured from the base gets no section.
  expect((await summarize(input)).prompt).not.toContain("started from an older commit")
})
