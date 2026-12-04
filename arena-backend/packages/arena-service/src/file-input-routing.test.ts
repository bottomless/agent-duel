import { describe, expect, test } from "bun:test"
import type { ArenaDb } from "./collection"
import {
  fileInputRetry,
  hasFileInput,
  readFileInputStep,
  recordFileInputStep,
  withoutEncryptedReasoning,
} from "./file-input-routing"

const encrypted = { type: "reasoning.encrypted", data: "upstream-pin", format: "unknown", id: "rs_upstream" }
const text = { type: "reasoning.text", text: "Private thought", index: 0 }
const file = { type: "file", file: { filename: "paper.pdf", file_data: "data:application/pdf;base64,JVBERi0xLjQ=" } }
const inputFile = { type: "input_file", filename: "paper.pdf", file_data: "data:application/pdf;base64,JVBERi0xLjQ=" }
const image = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }
const reasoningItem = { type: "reasoning", id: "rs_upstream", encrypted_content: "upstream-pin" }

describe("hasFileInput", () => {
  test("finds file parts, also nested in tool results, and ignores images", () => {
    const bodies = [
      {
        messages: [
          { role: "assistant", reasoning_details: [encrypted, text] },
          { role: "user", content: "hi" },
        ],
      },
      { messages: [{ role: "user", content: [image] }] },
      {
        input: [
          reasoningItem,
          { role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,AAAA" }] },
        ],
      },
      { input: "plain string input" },
      {},
    ]
    for (const body of bodies) expect(hasFileInput(body)).toBe(false)
    expect(hasFileInput({ messages: [{ role: "user", content: [file] }] })).toBe(true)
    expect(hasFileInput({ messages: [{ role: "user", content: [{ type: "tool_result", content: [file] }] }] })).toBe(
      true,
    )
    expect(
      hasFileInput({
        messages: [{ role: "user", content: [{ type: "tool-result", output: { type: "json", value: [file] } }] }],
      }),
    ).toBe(true)
    expect(hasFileInput({ input: [{ type: "function_call_output", call_id: "call-1", output: [inputFile] }] })).toBe(
      true,
    )
  })
})

describe("withoutEncryptedReasoning", () => {
  test("returns undefined when there is nothing to drop", () => {
    expect(withoutEncryptedReasoning({ messages: [{ role: "assistant", reasoning_details: [text] }] })).toBeUndefined()
    expect(withoutEncryptedReasoning({ input: [{ type: "reasoning", id: "rs_plain", summary: [] }] })).toBeUndefined()
    expect(withoutEncryptedReasoning({})).toBeUndefined()
  })

  test("drops encrypted details from chat messages and keeps plaintext reasoning", () => {
    const assistant = { role: "assistant", content: "ok", reasoning_details: [encrypted, text] }
    const body = {
      messages: [assistant, { role: "assistant", reasoning_details: [encrypted] }, { role: "user", content: [file] }],
    }
    expect(withoutEncryptedReasoning(body)).toEqual({
      messages: [
        { role: "assistant", content: "ok", reasoning_details: [text] },
        { role: "assistant" },
        { role: "user", content: [file] },
      ],
    })
    // The input body is never rewritten.
    expect(assistant.reasoning_details).toEqual([encrypted, text])
  })

  test("drops the signature from a signed text detail and keeps its text", () => {
    const signed = { ...text, signature: "gemini-signature" }
    expect(
      withoutEncryptedReasoning({ messages: [{ role: "assistant", reasoning_details: [signed, encrypted] }] }),
    ).toEqual({
      messages: [{ role: "assistant", reasoning_details: [text] }],
    })
    expect(signed.signature).toBe("gemini-signature")
  })

  test("drops Responses reasoning items that carry encrypted content", () => {
    const body = {
      input: [
        reasoningItem,
        { type: "reasoning", id: "rs_plain", summary: [] },
        { role: "user", content: [inputFile] },
      ],
    }
    expect(withoutEncryptedReasoning(body)).toEqual({
      input: [
        { type: "reasoning", id: "rs_plain", summary: [] },
        { role: "user", content: [inputFile] },
      ],
    })
  })
})

const routingError = { error: { code: 404, message: "No endpoints found that support file input" } }
const refuse = () => Response.json(routingError, { status: 404 })
const pdfUrl = { type: "input_file", file_url: "https://example.test/paper.PDF?token=opaque" }
const responsesPdf = { input: [{ type: "function_call_output", call_id: "call-1", output: [pdfUrl] }] }

const unpinned = (request: Record<string, unknown>) => ({ ...request, provider: { sort: "throughput" } })

describe("fileInputRetry", () => {
  test("first drops encrypted reasoning and the provider pin, then asks for OCR", async () => {
    const pinned = {
      messages: [
        { role: "assistant", reasoning_details: [encrypted, text] },
        { role: "user", content: [file] },
      ],
      provider: { only: ["google-vertex"] },
    }
    const first = await fileInputRetry(pinned, "chat", refuse(), unpinned)
    expect(first?.step).toBe("without-reasoning")
    expect(first?.request).toEqual({
      messages: [
        { role: "assistant", reasoning_details: [text] },
        { role: "user", content: [file] },
      ],
      provider: { sort: "throughput" },
    })
    const second = await fileInputRetry(first!.request, "chat", refuse(), unpinned)
    expect(second).toEqual({
      request: { ...first!.request, plugins: [{ id: "file-parser", pdf: { engine: "mistral-ocr" } }] },
      refusal: JSON.stringify(routingError),
      step: "ocr",
    })
    expect(await fileInputRetry(second!.request, "chat", refuse(), unpinned)).toBeUndefined()
  })

  test("does not retry a request without file parts, or another 404", async () => {
    const plain = { messages: [{ role: "assistant", reasoning_details: [encrypted] }] }
    expect(await fileInputRetry(plain, "chat", refuse(), unpinned)).toBeUndefined()
    const other = Response.json({ error: { code: 404, message: "No endpoints found." } }, { status: 404 })
    expect(
      await fileInputRetry(
        { ...plain, messages: [...plain.messages, { role: "user", content: [file] }] },
        "chat",
        other,
        unpinned,
      ),
    ).toBeUndefined()
  })

  test("updates a configured parser in place without altering other plugin options or the file URL", async () => {
    const native = { id: "file-parser", enabled: true, pdf: { engine: "native", futureOption: "keep" } }
    const moderation = { id: "moderation", enabled: true }
    const healing = { id: "response-healing" }
    const request = { ...responsesPdf, plugins: [moderation, native, healing] }
    expect(await fileInputRetry(request, "responses", refuse(), unpinned)).toEqual({
      request: {
        ...responsesPdf,
        plugins: [moderation, { ...native, pdf: { ...native.pdf, engine: "mistral-ocr" } }, healing],
      },
      refusal: JSON.stringify(routingError),
      step: "ocr",
    })
    expect(native.pdf.engine).toBe("native")
  })

  test.each([
    { name: "already configured for OCR", plugins: [{ id: "file-parser", pdf: { engine: "mistral-ocr" } }] },
    { name: "explicitly disabled", plugins: [{ id: "file-parser", enabled: false }] },
    { name: "ambiguous", plugins: [{ id: "file-parser" }, { id: "file-parser", pdf: { engine: "native" } }] },
  ])("does not initiate OCR when the parser is $name", async ({ plugins }) => {
    expect(await fileInputRetry({ ...responsesPdf, plugins }, "responses", refuse(), unpinned)).toBeUndefined()
  })
})

describe("fileInputRetry for a model that keeps its reasoning", () => {
  test("asks for OCR with the reasoning and routing unchanged", async () => {
    const assistant = { role: "assistant", reasoning_details: [encrypted, text] }
    const request = { messages: [assistant, { role: "user", content: [file] }], provider: { only: ["anthropic"] } }
    const refusal = Response.json(
      { error: { code: 404, message: "No endpoints found that support file input." } },
      { status: 404 },
    )
    const retry = await fileInputRetry(request, "chat", refusal, (body) => ({ ...body, provider: {} }), true)
    expect(retry?.step).toBe("ocr")
    expect(retry?.request).toEqual({ ...request, plugins: [{ id: "file-parser", pdf: { engine: "mistral-ocr" } }] })
  })
})

describe("recordFileInputStep", () => {
  // Honors the filter shapes the record uses, and fails an upsert whose insert hits an existing _id,
  // as MongoDB and the local SQLite store both do.
  function stepDb() {
    const rows = new Map<string, Record<string, unknown>>()
    const matches = (row: Record<string, unknown>, filter: Record<string, any>): boolean =>
      Object.entries(filter).every(([key, value]) => {
        if (key === "$or") return (value as Record<string, any>[]).some((part) => matches(row, part))
        if (value && typeof value === "object" && "$ne" in value) return row[key] !== value.$ne
        if (value && typeof value === "object" && "$lte" in value) return (row[key] as Date) <= value.$lte
        return row[key] === value
      })
    const collection = {
      findOne: async (filter: Record<string, unknown>) =>
        [...rows.values()].find((row) => matches(row, filter)) ?? null,
      replaceOne: async (filter: Record<string, unknown>, document: Record<string, unknown>) => {
        const current = [...rows.values()].find((row) => matches(row, filter))
        if (!current && rows.has(document._id as string)) throw Object.assign(new Error("duplicate"), { code: 11000 })
        rows.set(document._id as string, document)
        return { acknowledged: true, matchedCount: current ? 1 : 0, modifiedCount: current ? 1 : 0 }
      },
    }
    return { collection: () => collection } as unknown as ArenaDb
  }
  const key = { userId: "user-1", scopeID: "turn-1", assignmentID: "opaque-id" }

  test("never goes back from a live OCR record, but replaces an expired one", async () => {
    const db = stepDb()
    const at = new Date("2026-12-04T00:00:00Z")
    await recordFileInputStep(db, key, "ocr", at)
    await recordFileInputStep(db, key, "without-reasoning", at)
    expect(await readFileInputStep(db, key, at)).toBe("ocr")
    const later = new Date(at.getTime() + 31 * 24 * 60 * 60 * 1000)
    await recordFileInputStep(db, key, "without-reasoning", later)
    expect(await readFileInputStep(db, key, later)).toBe("without-reasoning")
    await recordFileInputStep(db, key, "ocr", later)
    expect(await readFileInputStep(db, key, later)).toBe("ocr")
  })
})
