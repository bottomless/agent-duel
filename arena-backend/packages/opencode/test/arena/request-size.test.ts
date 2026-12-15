import { describe, expect, spyOn, test } from "bun:test"
import { createHash } from "crypto"
import { Media, MediaPart, Message, TextPart, ToolCallPart, ToolResultPart } from "@opencode/ai"
import {
  IMAGE_ROOM_KEPT,
  REQUEST_BYTES_LIMIT,
  UPSTREAM_IMAGES,
  UPSTREAM_MEDIA_BYTES,
  boundRequestSize,
  type MediaCarriage,
} from "@/arena/engine-runtime/request-size"

const system = [{ type: "text" as const, text: "You are a contestant." }]
let call = 0

/** A base64 payload of `megabytes` million bytes once encoded; `version` changes its content. */
const payload = (megabytes: number, version = "A") => version.repeat(Math.round(megabytes * 1_000_000))

/** One model step that reads each named image, then the tool results the next request carries. */
function step(images: ReadonlyArray<readonly [name: string, megabytes: number, version?: string]>) {
  const calls = images.map(([name]) => ({ id: `call_${++call}`, name }))
  return [
    Message.assistant(calls.map(({ id, name }) => ToolCallPart.make({ id, name: "read", input: { path: name } }))),
    ...images.map(([name, megabytes, version], index) =>
      Message.tool(
        ToolResultPart.make({
          id: calls[index].id,
          name: "read",
          result: {
            type: "content",
            value: [
              { type: "text", text: "Image read successfully" },
              { type: "file", uri: `data:image/jpeg;base64,${payload(megabytes, version)}`, mime: "image/jpeg", name },
            ],
          },
        }),
      ),
    ),
  ]
}

const user = (text: string, images: ReadonlyArray<readonly [name: string, megabytes: number]> = []) =>
  Message.user([
    TextPart.make(text),
    ...images.map(([name, megabytes]) =>
      MediaPart.make(Media.base64(payload(megabytes), "image/png"), { filename: name }),
    ),
  ])

const answer = (text: string) => Message.assistant([TextPart.make(text)])

const NOTE =
  /^\[Image (\S+) (was removed|was not attached: the images|was not attached: it is|was not attached: it was)/
const KINDS: Record<string, string> = {
  "was removed": "removed",
  "was not attached: the images": "deferred",
  "was not attached: it is": "oversized",
  "was not attached: it was": "exhausted",
}

/** What the request shows the model for each image: `sent`, or the kind of note in its place. */
function shown(messages: readonly Message[]) {
  const result: Record<string, string> = {}
  const record = (text: string) => {
    const match = text.match(NOTE)
    if (match) result[match[1]] = KINDS[match[2]]
  }
  for (const message of messages) {
    for (const part of message.content) {
      if (part.type === "media" && part.filename) result[part.filename] = "sent"
      if (part.type === "text") record(part.text)
      if (part.type !== "tool-result" || part.result.type !== "content") continue
      for (const item of part.result.value) {
        if (item.type === "file" && item.name) result[item.name] = "sent"
        if (item.type === "text") record(item.text)
      }
    }
  }
  return result
}

const bound = (messages: readonly Message[], carriage: MediaCarriage = "reference") =>
  boundRequestSize({ system, tools: {}, messages }, carriage)

const renders = (count: number, megabytes: number, from = 1) =>
  Array.from({ length: count }, (_, index) => step([[`render-${from + index}.jpg`, megabytes]])).flat()

const sentNames = (view: Record<string, string>) => Object.keys(view).filter((name) => view[name] === "sent")

/** A model call that runs a command, and its text result. */
function shell(index: number) {
  const id = `call_${++call}`
  return [
    Message.assistant([
      TextPart.make(`Step ${index}`),
      ToolCallPart.make({ id, name: "bash", input: { command: "ls" } }),
    ]),
    Message.tool(
      ToolResultPart.make({ id, name: "bash", result: { type: "text", value: `out ${index} `.repeat(40) } }),
    ),
  ]
}

/**
 * A long chat: `steps` model calls, one in every `steps / images` reading an image. Most are new
 * screenshots. Some are the same slide read again with the same bytes, some a new render of it to the
 * same path and with the same length, a few posters are over the per-image limit, one step reads more
 * icons than a request holds, and the user pastes images twice.
 */
function longChat(steps: number, images: number, options: { readonly repeats?: boolean } = {}) {
  const repeats = options.repeats ?? true
  // Tool call ids go into the request, so the same chat gets the same ids whichever tests ran first.
  call = 0
  const messages: Message[] = [user("Build the deck", [["attachment-1.png", 0.3]])]
  const every = Math.floor(steps / images)
  for (let index = 0, reads = 0; index < steps; index++) {
    if (index % every !== 0 || reads >= images) {
      messages.push(...shell(index))
      continue
    }
    const read = reads++
    const megabytes = [0.02, 0.05, 0.1, 0.25][read % 4]
    if (read === 150)
      messages.push(...step(Array.from({ length: 95 }, (_, icon) => [`icon-${icon}.png`, 0.001] as const)))
    else if (read % 97 === 50) messages.push(...step([[`poster-${read}.png`, 5.5]]))
    else if (repeats && read % 10 === 0) messages.push(...step([["slide-1.png", 0.1]]))
    else if (repeats && read % 10 === 5)
      messages.push(...step([["slide-1.png", 0.1, String.fromCharCode(66 + (read % 20))]]))
    else messages.push(...step([[`shot-${read}.png`, megabytes]]))
    if (read === 200) messages.push(user("Also match this one", [["attachment-2.png", 0.4]]))
  }
  return messages
}

/** Every image payload in the messages: the strings sizing a request must not scan. */
function imagePayloads(messages: readonly Message[]) {
  const payloads = new Set<string>()
  for (const message of messages)
    for (const part of message.content) {
      if (part.type === "media" && part.media.source.type === "base64") payloads.add(part.media.source.data)
      if (part.type !== "tool-result" || part.result.type !== "content") continue
      for (const item of part.result.value) if (item.type === "file") payloads.add(item.uri)
    }
  return payloads
}

/** The request as JSON, each long string by its length and content, and a digest of that. */
function fingerprint(messages: readonly Message[]) {
  const json = JSON.stringify(messages, (_key, value) =>
    typeof value === "string" && value.length > 512 ? `${value.length}:${Bun.hash(value).toString(36)}` : value,
  )
  return createHash("sha256").update(json).digest("hex")
}

const isNote = (text: string) => text.startsWith("[Image ")

/** Whether a message holds a note in an image's place. */
function noted(message: Message) {
  return message.content.some(
    (part) =>
      (part.type === "text" && isNote(part.text)) ||
      (part.type === "tool-result" &&
        part.result.type === "content" &&
        part.result.value.some((item) => item.type === "text" && isNote(item.text))),
  )
}

describe("request size", () => {
  test("a request under the limits is left alone", () => {
    const messages = [
      user("Check these slides"),
      ...step([
        ["slide-1.jpg", 0.2],
        ["slide-2.jpg", 0.2],
      ]),
    ]
    expect(bound(messages).report).toBeUndefined()
  })

  test("stored message metadata does not count, since it is never sent", () => {
    // Core passes hooks each message with its stored metadata, the way model-request.ts builds them.
    // Inline, the two slides alone come close to the hosted body limit.
    const withMetadata = { ...user("Check these slides"), metadata: { arenaSystem: "x".repeat(400_000) } } as Message
    const messages = [withMetadata, ...step([["slide-1.jpg", 2.1]]), ...step([["slide-2.jpg", 2.1]])]
    expect(bound(messages, "inline").report).toBeUndefined()
    expect(bound([user("Check these slides"), ...messages.slice(1)], "inline").report).toBeUndefined()
  })

  test("images and PDFs sent by reference do not count against the hosted body limit", () => {
    // 3.3 MB of text, a 3 MB PDF and 4.5 MB of renders: only references go to the control plane.
    const messages = [
      Message.user([TextPart.make("Read the spec"), MediaPart.make(Media.base64(payload(3), "application/pdf"))]),
      answer("T".repeat(3_300_000)),
      ...renders(30, 0.15),
    ]
    expect(bound(messages).report).toBeUndefined()
  })

  test("a single file over the hosted body limit goes by reference, and inline it gets a note", () => {
    // 6.2 MB encoded is 4.65 MB of bytes: more than a hosted function takes, in the body or as an upload.
    // A 4.8 MB image is over that limit too, and under the provider's per-image limit.
    const messages = [
      Message.user([TextPart.make("Read the spec"), MediaPart.make(Media.base64(payload(6.2), "application/pdf"))]),
      answer("I read it."),
      ...step([["poster.png", 4.8]]),
    ]
    expect(bound(messages).report).toBeUndefined()
    const image = [user("Look at the poster"), ...step([["poster.png", 4.8]])]
    expect(bound(image).report).toBeUndefined()
    // Until the store has taken an upload the poster would travel in the body, which cannot hold it.
    const inline = bound(image, "inline").messages
    expect(shown(inline)).toEqual({ "poster.png": "oversized" })
    expect(JSON.stringify(inline.at(-1))).toContain("a request has room for about 4.5 MB of images")
  })

  test("until the control plane has taken an upload, images count in full against its body limit", () => {
    // 30 renders of 0.15 MB: 4.5 MB in the body, a few KB as references.
    const messages = [user("Review the renders"), ...renders(30, 0.15)]
    expect(bound(messages).report).toBeUndefined()
    const { messages: sent, report } = bound(messages, "inline")
    expect(report?.removed).toBeGreaterThan(0)
    expect(report?.after).toBeLessThanOrEqual(REQUEST_BYTES_LIMIT)
    expect(shown(sent)["render-30.jpg"]).toBe("sent")
  })

  test("an in-process (BYOK) request meets only the provider's limits", () => {
    // 6 MB of text and 4.5 MB of renders: past the hosted body limit, well under the provider's.
    const messages = [user("Review the renders"), answer("T".repeat(6_000_000)), ...renders(30, 0.15)]
    expect(bound(messages, "local").report).toBeUndefined()
    expect(bound([user("Review the deck"), ...renders(32, 0.5)], "local").report?.removed).toBeGreaterThan(0)
  })

  test("past the provider's media limit, the oldest images go first, down to the trim target", () => {
    // 32 renders of 0.5 MB with their data URL prefixes: just over the 16 MB a provider request carries.
    const { messages: sent, report } = bound([user("Review the deck"), ...renders(32, 0.5)])
    const view = shown(sent)
    expect(view["render-32.jpg"]).toBe("sent")
    const removed = Object.keys(view).filter((name) => view[name] === "removed")
    expect(removed).toEqual(removed.map((_, index) => `render-${index + 1}.jpg`))
    // Dropping one render would fit; the trim goes under the target, and putting back the last image
    // it removed would not be.
    const target = UPSTREAM_MEDIA_BYTES * IMAGE_ROOM_KEPT
    expect(removed.length).toBeGreaterThan(1)
    expect(report?.mediaAfter).toBeLessThanOrEqual(target)
    expect((report?.mediaAfter ?? 0) + 500_000).toBeGreaterThan(target)
  })

  test("past the provider's image count, the oldest images go first, down to the trim target", () => {
    const view = shown(bound([user("Review the icons"), ...renders(UPSTREAM_IMAGES + 30, 0.01)]).messages)
    expect(sentNames(view)).toHaveLength(Math.floor(UPSTREAM_IMAGES * IMAGE_ROOM_KEPT))
    expect(view[`render-${UPSTREAM_IMAGES + 30}.jpg`]).toBe("sent")
  })

  test("the next steps keep the same images until the room a trim left runs out", () => {
    // Each removal rewrites the prompt prefix, which costs Claude a full cache write.
    const history = [user("Review the deck"), ...renders(33, 0.5)]
    const first = shown(bound(history).messages)
    let messages = history
    let steps = 0
    for (; steps < 20; steps++) {
      messages = [...messages, ...step([[`render-${34 + steps}.jpg`, 0.5]])]
      const view = shown(bound(messages).messages)
      if (Object.keys(first).some((name) => first[name] !== view[name])) break
    }
    // About 4.8 MB of room: several 0.5 MB renders go by with no change.
    expect(steps).toBeGreaterThanOrEqual(5)
    const later = shown(bound(messages).messages)
    for (const [name, state] of Object.entries(first)) if (state === "removed") expect(later[name]).toBe("removed")
    const stillSent = Object.keys(first).filter((name) => first[name] === "sent")
    const newlyRemoved = stillSent.filter((name) => later[name] === "removed")
    expect(newlyRemoved).toEqual(stillSent.slice(0, newlyRemoved.length))
    expect(newlyRemoved.length).toBeGreaterThan(1)
  })

  test("reasoning details a step copies onto its tool calls are counted once", () => {
    // An Arena contestant's sealed reasoning sits on the step's reasoning part and again on each of
    // its tool calls; the request sends it once, with the reasoning.
    const sealed = { openrouter: { reasoning_details: [{ type: "reasoning.encrypted", data: "S".repeat(150_000) }] } }
    const reasoningStep = (name: string) => {
      const id = `call_${++call}`
      return [
        Message.assistant([
          { type: "reasoning" as const, text: "", providerMetadata: sealed },
          ToolCallPart.make({ id, name: "read", input: { path: name }, providerMetadata: sealed }),
        ]),
        ...step([[name, 0.1]])
          .slice(1)
          .map((message) =>
            message.role === "tool"
              ? Message.tool(ToolResultPart.make({ ...(message.content[0] as ToolResultPart), id }))
              : message,
          ),
      ]
    }
    // Sent once, 16 steps of 150 KB reasoning come to 2.4 MB, under the limit; counted twice they
    // would pass it.
    const messages = [
      user("Review the renders"),
      ...Array.from({ length: 16 }, (_, index) => reasoningStep(`render-${index + 1}.jpg`)).flat(),
    ]
    expect(bound(messages).report).toBeUndefined()
  })

  test("a tool call's extra content still counts", () => {
    // Gemini sends a thought signature back with each tool call.
    const signed = { openrouter: { extraContent: { google: { thought_signature: "G".repeat(400_000) } } } }
    const messages = [user("Review the renders")]
    for (let index = 0; index < 12; index++) {
      const [assistant, ...rest] = step([[`render-${index + 1}.jpg`, 0.05]])
      const part = assistant.content[0] as ToolCallPart
      messages.push(Message.assistant([ToolCallPart.make({ ...part, providerMetadata: signed })]), ...rest)
    }
    // 12 x 400 KB signatures pass the body limit only if they count.
    expect(bound(messages).report?.removed).toBeGreaterThan(0)
  })

  test("a tool call's input counts in full, even a field named like provider metadata", () => {
    const messages = [user("Review the renders")]
    for (let index = 0; index < 12; index++) {
      const [assistant, ...rest] = step([[`render-${index + 1}.jpg`, 0.05]])
      const part = assistant.content[0] as ToolCallPart
      const input = { ...(part.input as object), native: "N".repeat(200_000), providerMetadata: "P".repeat(200_000) }
      messages.push(Message.assistant([ToolCallPart.make({ ...part, input })]), ...rest)
    }
    // 12 x 400 KB inputs pass the body limit only if they count.
    expect(bound(messages).report?.removed).toBeGreaterThan(0)
  })

  test("the user's pasted images are removed only as far as it takes to fit", () => {
    // 18 MB: dropping one attachment fits (13.5 MB); trimming to the tool-image target would drop two.
    const messages = [
      user("Match these designs", [
        ["attachment-1.png", 4.5],
        ["attachment-2.png", 4.5],
        ["attachment-3.png", 4.5],
      ]),
      ...step([["render-1.jpg", 4.5]]),
    ]
    const view = shown(bound(messages).messages)
    expect(view["attachment-1.png"]).toBe("removed")
    expect(view["attachment-2.png"]).toBe("sent")
    expect(view["attachment-3.png"]).toBe("sent")
  })

  test("a step whose images do not fit together sends the first ones and defers the rest", () => {
    // Five slides read at once, 22.5 MB together.
    const slides = [1, 2, 3, 4, 5].map((index) => [`slide-${index}.png`, 4.5] as const)
    const first = [user("QA the slides"), ...step(slides)]
    // Three fit under 16 MB; adding a fourth would not.
    expect(shown(bound(first).messages)).toEqual({
      "slide-1.png": "sent",
      "slide-2.png": "sent",
      "slide-3.png": "sent",
      "slide-4.png": "deferred",
      "slide-5.png": "deferred",
    })

    // Reading the deferred ones again makes room by removing the previous step's images.
    const second = [...first, ...step([slides[3], slides[4]])]
    const { messages: secondSent, report } = bound(second)
    expect(report?.mediaAfter).toBeLessThanOrEqual(UPSTREAM_MEDIA_BYTES)
    expect(shown(secondSent.slice(first.length))).toEqual({ "slide-4.png": "sent", "slide-5.png": "sent" })
    expect(shown(secondSent.slice(0, first.length))).toMatchObject({
      "slide-1.png": "removed",
      "slide-2.png": "removed",
      "slide-3.png": "removed",
    })
  })

  test("an image over the provider's per-image limit gets a note asking for a smaller file, and stays out", () => {
    // By reference nothing else bounds one image, and Claude takes 5 MB an image through some providers.
    for (const megabytes of [5.1, 16.2, 22]) {
      for (const carriage of ["reference", "inline"] as const) {
        const sent = bound([user("Look at the poster"), ...step([["poster.png", megabytes]])], carriage).messages
        expect(shown(sent)).toEqual({ "poster.png": "oversized" })
        expect(JSON.stringify(sent.at(-1))).toContain("a model takes at most about 5.0 MB per image")
      }
    }
    const messages = [user("Look at the poster"), ...step([["poster.png", 6.2]])]
    const sent = bound(messages).messages
    const note = JSON.stringify(sent.at(-1))
    expect(shown(sent)).toEqual({ "poster.png": "oversized" })
    expect(note).toContain("it is 6.2 MB encoded")
    expect(note).toContain("Crop it or export it at a lower resolution")
    // It never comes back on a later request, which would reorder the prefix.
    expect(shown(bound([...messages, answer("I could not see it.")]).messages)).toEqual({ "poster.png": "oversized" })
    // BYOK meets only the provider's request limits, as before.
    expect(shown(bound(messages, "local").messages)).toEqual({ "poster.png": "sent" })
    const huge = bound([user("Look at the poster"), ...step([["poster.png", 16.2]])], "local").messages
    expect(shown(huge)).toEqual({ "poster.png": "oversized" })
    expect(JSON.stringify(huge.at(-1))).toContain("a request has room for about 16.0 MB of images")
    // A pasted image has no file the agent could shrink, so the note sends it to the user.
    const pasted = JSON.stringify(bound([user("Match this poster", [["poster.png", 6.2]])], "reference").messages)
    expect(pasted).toContain("a model takes at most about 5.0 MB per image")
    expect(pasted).toContain("Ask the user to attach a smaller copy")
    expect(pasted).not.toContain("read the smaller file")
  })

  test("the user's pasted images are removed only after the images tools read", () => {
    const messages = [
      user("Match this design", [
        ["attachment-1.png", 0.5],
        ["attachment-2.png", 0.5],
      ]),
      ...renders(20, 0.8),
    ]
    const view = shown(bound(messages).messages)
    expect(view["attachment-1.png"]).toBe("sent")
    expect(view["attachment-2.png"]).toBe("sent")
    expect(view["render-1.jpg"]).toBe("removed")
  })

  test("a removed pasted image asks the user, a removed tool image asks for a new read", () => {
    const pasted = JSON.stringify(
      bound([
        user("Match these designs", [
          ["attachment-1.png", 4.5],
          ["attachment-2.png", 4.5],
          ["attachment-3.png", 4.5],
        ]),
        ...step([["render-1.jpg", 4.5]]),
      ]).messages,
    )
    expect(pasted).toContain("Image attachment-1.png was removed")
    expect(pasted).toContain("ask the user to attach it again")
    const read = JSON.stringify(bound([user("Review the renders"), ...renders(4, 4.5)]).messages)
    expect(read).toContain("Image render-1.jpg was removed")
    expect(read).toContain("Use what you wrote down about it. If you need to see it again, read the file again")
  })

  test("an agent re-reading images in a loop stops getting them back", () => {
    // Like DeepSeek in QA: it needs all five slides, keeps no notes, and reads them one at a time forever.
    const slides = [3.6, 3.9, 5.4, 4.2, 4.5].map((megabytes, index) => [`slide-${index + 1}.png`, megabytes] as const)
    let messages: Message[] = [user("QA the slides")]
    let attachedReads = 0
    for (let round = 0; round < 10; round++)
      for (const slide of slides) {
        messages = [...messages, ...step([slide])]
        if (shown(bound(messages).messages.slice(-1))[slide[0]] === "sent") attachedReads++
      }
    // Each file comes back at most twice after its first read, so attached reads stop growing.
    expect(attachedReads).toBeLessThanOrEqual(slides.length * 3)
    const last = bound([...messages, ...step([slides[0]])])
    expect(shown(last.messages.slice(-1))).toEqual({ "slide-1.png": "exhausted" })
    expect(JSON.stringify(last.messages.at(-1))).toContain("Work from what you wrote down about it")
  })

  test("a new render written to the same path is still attached", () => {
    // His agents rendered every version of a slide to the same file.
    let messages: Message[] = [user("Fix the slides until they look right")]
    const versions = ["A", "B", "C", "D", "E", "F", "G", "H"]
    for (const version of versions)
      for (const index of [1, 2, 3]) messages = [...messages, ...step([[`slide-${index}.png`, 2.7, version]])]
    const last = shown(bound([...messages, ...step([["slide-1.png", 2.7, "Z"]])]).messages.slice(-1))
    expect(last).toEqual({ "slide-1.png": "sent" })
  })

  test("the history itself is never changed", () => {
    const messages = [user("Review the deck"), ...step([["poster.png", 16.2]])]
    const before = JSON.stringify(messages)
    expect(bound(messages).report?.oversized).toBe(1)
    expect(JSON.stringify(messages)).toBe(before)
  })
})

// Every model call sizes the whole history again, and Core hands the hook freshly loaded messages each time, so
// nothing about them can be remembered between calls: sizing must stay cheap for a long chat with many images.
describe("request size in a long chat", () => {
  // Recorded from the sizing that measured, scanned and hashed every image: the request must not change.
  const RECORDED = {
    reference: {
      digest: "e63a1c353f72f35667d816c957e225aa1da1215f08e20a81293c6b6d09238396",
      report: {
        before: 1_746_519,
        after: 1_693_559,
        mediaBefore: 48_034_062,
        mediaAfter: 7_351_472,
        removed: 285,
        deferred: 5,
        oversized: 3,
        exhausted: 38,
      },
    },
    inline: {
      digest: "efcbc8a7c9a163afc9d4becee133467a1c91551a29d433dc05e65d8114b63c1c",
      report: {
        before: 49_717_221,
        after: 3_763_527,
        mediaBefore: 48_034_062,
        mediaAfter: 2_080_368,
        removed: 323,
        deferred: 5,
        oversized: 3,
        exhausted: 48,
      },
    },
    local: {
      digest: "5dd53246cbd04d1e174b66e7d910c3945598ef976307bc4b1517a4968f6dbdab",
      report: {
        before: 49_717_221,
        after: 16_485_114,
        mediaBefore: 48_034_062,
        mediaAfter: 14_801_955,
        removed: 264,
        deferred: 5,
        oversized: 0,
        exhausted: 41,
      },
    },
  }

  test("the request is the one it always was", () => {
    const messages = longChat(2000, 300)
    const requests = (["reference", "inline", "local"] as const).map((carriage) => {
      const { messages: sent, report } = bound(messages, carriage)
      return [carriage, { digest: fingerprint(sent), report }] as const
    })
    expect(Object.fromEntries(requests)).toEqual(RECORDED)
  })

  test("only the messages that hold a note are rebuilt", () => {
    const messages = longChat(2000, 300)
    for (const carriage of ["reference", "inline", "local"] as const) {
      const sent = bound(messages, carriage).messages
      expect(sent).toHaveLength(messages.length)
      const rebuilt = sent.filter((message, index) => message !== messages[index])
      expect(rebuilt.length).toBeGreaterThan(100)
      expect(rebuilt.every(noted)).toBe(true)
      expect(sent.filter(noted)).toHaveLength(rebuilt.length)
    }
  })

  test("no image payload is scanned", () => {
    const messages = longChat(2000, 300)
    const payloads = imagePayloads(messages)
    const measure = spyOn(Buffer, "byteLength")
    try {
      for (const carriage of ["reference", "inline", "local"] as const) bound(messages, carriage)
      expect(measure.mock.calls.filter(([value]) => typeof value === "string" && payloads.has(value))).toHaveLength(0)
    } finally {
      measure.mockRestore()
    }
  })

  test("an image is hashed only when one with its name and size was removed before", () => {
    const distinct = longChat(2000, 300, { repeats: false })
    const hash = spyOn(Bun, "hash")
    try {
      for (const carriage of ["reference", "inline", "local"] as const) bound(distinct, carriage)
      expect(hash).toHaveBeenCalledTimes(0)
    } finally {
      hash.mockRestore()
    }

    // The same slide read again, and new renders of it to the same path with the same length.
    const messages = longChat(2000, 300)
    const shapes = new Map<string, number>()
    for (const message of messages)
      for (const part of message.content)
        if (part.type === "tool-result" && part.result.type === "content")
          for (const item of part.result.value)
            if (item.type === "file")
              shapes.set(`${item.name}:${item.uri.length}`, (shapes.get(`${item.name}:${item.uri.length}`) ?? 0) + 1)
    const sharing = [...shapes.values()].filter((count) => count > 1).reduce((sum, count) => sum + count, 0)
    const counted = spyOn(Bun, "hash")
    try {
      const report = bound(messages, "inline").report
      expect(report?.exhausted).toBeGreaterThan(0)
      expect(counted.mock.calls.length).toBeGreaterThan(0)
      expect(counted.mock.calls.length).toBeLessThanOrEqual(sharing)
    } finally {
      counted.mockRestore()
    }
  })
})
