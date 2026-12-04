import { afterEach, describe, expect, test } from "bun:test"
import { generate, skip } from "@/arena/comparison"
import { setArenaCredentials } from "@/arena/credentials"
import { Store } from "@/arena/mongo"
import type { ComparisonDocument } from "@/arena/records"

function gitPatch(after: string) {
  return `diff --git a/code.ts b/code.ts\n--- a/code.ts\n+++ b/code.ts\n@@ -1 +1 @@\n-old\n+${after}\n`
}

function store(value: object): Store {
  return Object.assign(Object.create(Store.prototype), value)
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
      transcriptA: "1",
      transcriptB: "1",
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
      transcriptA: "A explained it",
      transcriptB: "B explained it",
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
      transcriptA: "A behavior",
      transcriptB: "B behavior",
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
      transcriptA: "A behavior",
      transcriptB: "B behavior",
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

    expect(prompt).toContain("'Title: '")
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
      transcriptA: "A behavior",
      transcriptB: "B behavior",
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
      transcriptA: "A behavior",
      transcriptB: "B behavior",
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
        transcriptA: "Removed prompts.test.ts and noted it in the README.",
        transcriptB: "Removed prompts.test.ts. prompts.ts: SYSTEM_PROMPT answers in Turkish.",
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
    expect(rules).toContain("Never credit an agent with a change its base patch does not show.")
    expect(rules).toContain("The base already holds the changes accepted in earlier turns")
    expect(rules.indexOf("Never credit an agent")).toBeLessThan(rules.indexOf("Report exactly two sections"))
    expect(later).not.toContain("+++ b/prompts.ts")

    const first = await run(0)
    expect(first).toContain("Never credit an agent with a change its base patch does not show.")
    expect(first).not.toContain("earlier turns")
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
      transcriptA: "A",
      transcriptB: "B",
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
    transcriptA: "A",
    transcriptB: "B",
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
    transcriptA: "A",
    transcriptB: "B",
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
    transcriptA: "A",
    transcriptB: "B",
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
    transcriptA: "",
    transcriptB: "",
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
  expect(prompt.length).toBeLessThan(67_000)
  for (const text of ["after-a-start", "after-a-end", "after-b-start", "after-b-end", "Before:", "After:"])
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
    transcriptA: "",
    transcriptB: "",
    files: [],
    artifactIDs: [],
    execute: async (_url, init) => {
      calls++
      prompt = JSON.parse(String(init?.body)).messages[0].content
      return Response.json({ choices: [{ message: { content: "A reordered the catalog; B also dropped id 73." } }] })
    },
  })
  expect(calls).toBe(1)
  expect(result.promptVersion).toBe("arena-comparison-v16")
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
  transcriptA: string
  transcriptB: string
  earlierFiles?: string[]
  olderStartA?: string[]
  olderStartB?: string[]
  files?: Parameters<typeof generate>[0]["files"]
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
    ...input,
    execute: async (_url, init) => {
      prompt = JSON.parse(String(init?.body)).messages[0].content
      return Response.json({ choices: [{ message: { content: "Compared" } }] })
    },
  })
  return { result, prompt }
}

test("sends a long timeline whole and cuts a runaway one in the middle, keeping its final answer", async () => {
  const long = `A-START${"a".repeat(25_000)}A-FINAL-ANSWER`
  const runaway = `B-START${"b".repeat(100_000)}B-FINAL-ANSWER`
  const { result, prompt } = await summarize({
    userPrompt: "Fix the bug",
    baseToA: gitPatch("after-a"),
    transcriptA: long,
    transcriptB: runaway,
  })
  expect(prompt).toContain(long)
  expect(prompt).toContain("B-START")
  expect(prompt).toContain("B-FINAL-ANSWER")
  expect(prompt).toContain(`[${runaway.length - 40_000} characters omitted by Arena utility-input limit]`)
  expect(result.omittedArtifacts).toEqual(["transcript_b_tail"])
  expect(result.utilityInputManifest).toContainEqual(
    expect.objectContaining({ kind: "transcript", side: "a", truncated: false }),
  )
  expect(result.utilityInputManifest).toContainEqual(
    expect.objectContaining({ kind: "transcript", side: "b", truncated: true }),
  )
})

test("keeps the whole input inside one budget when every part is oversized", async () => {
  const { prompt } = await summarize({
    userPrompt: `PROMPT-START${"p".repeat(200_000)}`,
    baseToA: gitPatch("a".repeat(200_000)),
    baseToB: gitPatch("b".repeat(200_000)),
    transcriptA: "a".repeat(100_000),
    transcriptB: "b".repeat(100_000),
  })
  expect(prompt).toContain("PROMPT-START")
  expect(prompt).not.toContain("p".repeat(12_001))
  expect(prompt.length).toBeLessThan(160_000)
})

test("keeps the ask that follows a long paste in an oversized prompt", async () => {
  const userPrompt = `PASTE-START${"x".repeat(18_000)}ASK-AT-END: why does the build fail?`
  const { prompt } = await summarize({
    userPrompt,
    baseToA: gitPatch("after-a"),
    transcriptA: "Done",
    transcriptB: "Done",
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
  return start === -1 ? "" : prompt.slice(start, prompt.indexOf("## Visible current-turn timeline A"))
}

test("names the files the chat changed before the turn, apart from the ones this turn changed", async () => {
  const { prompt } = await summarize({
    userPrompt: "Keep the rule, drop its test",
    baseToA: gitPatch("after-a"),
    transcriptA: "Removed the test.",
    transcriptB: "Removed the test. The rule added in prompts/system.md stays.",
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
    transcriptA: "Done",
    transcriptB: "Done",
  }
  expect(earlierSection((await summarize(input)).prompt)).toBe("")
  const sameFiles = await summarize({ ...input, earlierFiles: ["code.ts"], files: [changedBoth("code.ts")] })
  expect(earlierSection(sameFiles.prompt)).toBe("")
})

test("stops a long chat's earlier-files list and says how many more there are", async () => {
  const { prompt } = await summarize({
    userPrompt: "Fix the bug",
    baseToA: gitPatch("after-a"),
    transcriptA: "Done",
    transcriptB: "Done",
    earlierFiles: Array.from({ length: 100 }, (_, index) => `src/file-${index}.ts`),
  })
  const section = earlierSection(prompt)
  expect(section).toContain('"src/file-39.ts", and 60 more')
  expect(section).not.toContain("src/file-40.ts")
  const long = await summarize({
    userPrompt: "Fix the bug",
    baseToA: gitPatch("after-a"),
    transcriptA: "Done",
    transcriptB: "Done",
    earlierFiles: Array.from({ length: 30 }, (_, index) => `${"deep/".repeat(40)}file-${index}.ts`),
  })
  expect(earlierSection(long.prompt).length).toBeLessThan(2_400)
  expect(earlierSection(long.prompt)).toMatch(/, and \d+ more\n/)
})

test("says the attribution rule once more after the timelines", async () => {
  const { prompt } = await summarize({
    userPrompt: "Fix the bug",
    baseToA: gitPatch("after-a"),
    transcriptA: "A-FINAL-ANSWER",
    transcriptB: "B-FINAL-ANSWER",
  })
  const reminder = prompt.slice(prompt.indexOf("B-FINAL-ANSWER"))
  expect(reminder).toContain("## Reminder")
  expect(reminder).toContain("never credit an agent with a change its base patch does not show.")
  expect(prompt.endsWith("does not show.")).toBe(true)
})

test("tells the report which side started from an older commit and what the base gained since", async () => {
  const input = {
    userPrompt: "Build on the open PR",
    baseToA: gitPatch("after-a"),
    transcriptA: "Merged the PR and did the task.",
    transcriptB: "Branched from the PR and did the task.",
  }
  const { prompt } = await summarize({ ...input, olderStartB: ["other/lib.ts", "other/added-on-main.ts"] })
  const start = prompt.indexOf("## Agent B started from an older commit")
  expect(start).toBeGreaterThan(prompt.indexOf("## File evidence"))
  expect(start).toBeLessThan(prompt.indexOf("## Visible current-turn timeline A"))
  const section = prompt.slice(start, prompt.indexOf("## Visible current-turn timeline A"))
  expect(section).toContain("never credit Agent B with removing or rewriting those changes")
  expect(section).toContain('"other/lib.ts", "other/added-on-main.ts"')
  expect(prompt).not.toContain("## Agent A started from an older commit")
  // A side measured from the base gets no section.
  expect((await summarize(input)).prompt).not.toContain("started from an older commit")
})
