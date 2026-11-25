import { describe, expect, test } from "bun:test"
import { fileInputRouting, pdfOcrRetry } from "./file-input-routing"

const encrypted = { type: "reasoning.encrypted", data: "upstream-pin", format: "unknown", id: "rs_upstream" }
const text = { type: "reasoning.text", text: "Private thought", index: 0 }
const file = { type: "file", file: { filename: "paper.pdf", file_data: "data:application/pdf;base64,JVBERi0xLjQ=" } }
const inputFile = { type: "input_file", filename: "paper.pdf", file_data: "data:application/pdf;base64,JVBERi0xLjQ=" }
const image = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }
const reasoningItem = { type: "reasoning", id: "rs_upstream", encrypted_content: "upstream-pin" }

describe("fileInputRouting", () => {
  test("keeps the body untouched without file parts", () => {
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
    for (const body of bodies) expect(fileInputRouting(body)).toBe(body)
  })

  test("drops encrypted details from chat messages and keeps plaintext reasoning", () => {
    const assistant = { role: "assistant", content: "ok", reasoning_details: [encrypted, text] }
    const body = {
      messages: [assistant, { role: "assistant", reasoning_details: [encrypted] }, { role: "user", content: [file] }],
    }
    expect(fileInputRouting(body)).toEqual({
      messages: [
        { role: "assistant", content: "ok", reasoning_details: [text] },
        { role: "assistant" },
        { role: "user", content: [file] },
      ],
    })
    // The input body is never rewritten.
    expect(assistant.reasoning_details).toEqual([encrypted, text])
  })

  test("drops Responses reasoning items that carry encrypted content", () => {
    const body = {
      input: [
        reasoningItem,
        { type: "reasoning", id: "rs_plain", summary: [] },
        { role: "user", content: [inputFile] },
      ],
    }
    expect(fileInputRouting(body)).toEqual({
      input: [
        { type: "reasoning", id: "rs_plain", summary: [] },
        { role: "user", content: [inputFile] },
      ],
    })
  })

  test("detects file parts nested in tool results", () => {
    const assistant = { role: "assistant", reasoning_details: [encrypted] }
    const chat = (content: unknown[]) =>
      fileInputRouting({ messages: [{ role: "user", content }, assistant] }) as {
        messages: Record<string, unknown>[]
      }
    expect(chat([{ type: "tool_result", content: [file] }]).messages.at(-1)).toEqual({ role: "assistant" })
    expect(chat([{ type: "tool-result", output: { type: "json", value: [file] } }]).messages.at(-1)).toEqual({
      role: "assistant",
    })
    const output = { type: "function_call_output", call_id: "call-1", output: [inputFile] }
    expect(fileInputRouting({ input: [output, reasoningItem] })).toEqual({ input: [output] })
  })
})

const routingError = { error: { code: 404, message: "No endpoints found that support file input" } }
const refuse = () => Response.json(routingError, { status: 404 })
const pdfUrl = { type: "input_file", file_url: "https://example.test/paper.PDF?token=opaque" }
const responsesPdf = { input: [{ type: "function_call_output", call_id: "call-1", output: [pdfUrl] }] }

describe("pdfOcrRetry", () => {
  test("updates a configured parser in place without altering other plugin options or the file URL", async () => {
    const native = { id: "file-parser", enabled: true, pdf: { engine: "native", futureOption: "keep" } }
    const moderation = { id: "moderation", enabled: true }
    const healing = { id: "response-healing" }
    const request = { ...responsesPdf, plugins: [moderation, native, healing] }
    expect(await pdfOcrRetry(request, "responses", refuse())).toEqual({
      request: {
        ...responsesPdf,
        plugins: [moderation, { ...native, pdf: { ...native.pdf, engine: "mistral-ocr" } }, healing],
      },
      refusal: JSON.stringify(routingError),
    })
    expect(native.pdf.engine).toBe("native")
  })

  test.each([
    { name: "already configured for OCR", plugins: [{ id: "file-parser", pdf: { engine: "mistral-ocr" } }] },
    { name: "explicitly disabled", plugins: [{ id: "file-parser", enabled: false }] },
    { name: "ambiguous", plugins: [{ id: "file-parser" }, { id: "file-parser", pdf: { engine: "native" } }] },
  ])("does not initiate OCR when the parser is $name", async ({ plugins }) => {
    expect(await pdfOcrRetry({ ...responsesPdf, plugins }, "responses", refuse())).toBeUndefined()
  })
})
