import { z } from "zod"
import { hasComparisonScope } from "./assignments"
import { authorize, type ArenaContext } from "./context"
import { requestUtilityModel } from "./utility-model"

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const conversationSchema = z
  .object({
    scopeID: z.string().trim().min(1),
    conversation: z.literal(true),
    messages: z
      .array(
        z
          .object({
            role: z.enum(["system", "user", "assistant", "tool"]),
            content: z.union([z.string(), z.array(z.record(z.string(), z.unknown())), z.null()]).optional(),
            tool_calls: z.array(z.record(z.string(), z.unknown())).optional(),
            tool_call_id: z.string().optional(),
          })
          .passthrough(),
      )
      .min(1),
    tools: z
      .array(
        z.object({
          type: z.literal("function"),
          function: z
            .object({
              name: z.string(),
              description: z.string().optional(),
              parameters: z.record(z.string(), z.unknown()),
            })
            .passthrough(),
        }),
      )
      .optional(),
    stream: z.boolean().optional(),
    stream_options: z.object({ include_usage: z.boolean() }).optional(),
    tool_choice: z.union([z.enum(["auto", "none", "required"]), z.record(z.string(), z.unknown())]).optional(),
    parallel_tool_calls: z.boolean().optional(),
    max_tokens: z.number().int().positive().max(32768).optional(),
    temperature: z.literal(0),
  })
  .strict()

function validInput(value: unknown) {
  if (record(value) && value.conversation === true) {
    const parsed = conversationSchema.safeParse(value)
    if (!parsed.success) return undefined
    const { scopeID, conversation, ...body } = parsed.data
    return { scopeID, conversation, body }
  }
  if (!record(value) || typeof value.scopeID !== "string" || !value.scopeID.trim()) return undefined
  if (!Array.isArray(value.messages) || value.messages.length !== 1) return undefined
  const message = value.messages[0]
  if (!record(message) || message.role !== "user" || typeof message.content !== "string") return undefined
  if (value.temperature !== 0) return undefined
  if (Object.keys(value).some((key) => !["scopeID", "messages", "temperature"].includes(key))) return undefined
  return {
    scopeID: value.scopeID.trim(),
    conversation: false,
    body: { messages: [{ role: "user", content: message.content }], temperature: 0 },
  }
}

function responseHeaders(source: Headers) {
  const headers = new Headers()
  for (const name of [
    "content-type",
    "cache-control",
    "retry-after",
    "x-arena-utility-model",
    "x-arena-utility-provider",
    "x-arena-utility-reasoning-effort",
  ]) {
    const value = source.get(name)
    if (value) headers.set(name, value)
  }
  return headers
}

export async function handleComparisonRequest(request: Request, context: ArenaContext) {
  if (request.method !== "POST") return Response.json({ error: "Method not allowed" }, { status: 405 })
  const caller = await authorize(request, context, (message, status) => Response.json({ error: message }, { status }))
  if (caller instanceof Response) return caller
  const apiKey = context.openRouterApiKey
  if (!apiKey) return Response.json({ error: "Arena comparison is unavailable" }, { status: 503 })

  let parsed: unknown
  try {
    parsed = await request.json()
  } catch {
    return Response.json({ error: "Arena comparison request is invalid" }, { status: 400 })
  }
  const input = validInput(parsed)
  if (!input) return Response.json({ error: "Arena comparison request is invalid" }, { status: 400 })
  let active: boolean
  try {
    active = await hasComparisonScope(await context.db(), caller.id, input.scopeID, input.conversation)
  } catch (error) {
    console.error("[arena-service] Arena comparison scope could not be read", error)
    return Response.json({ error: "Arena comparison is unavailable" }, { status: 503 })
  }
  if (!active) {
    return Response.json({ error: "Arena comparison scope is invalid" }, { status: 403 })
  }

  try {
    const response = await requestUtilityModel(context, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: request.headers.get("accept") || "application/json",
        "Content-Type": "application/json",
        "X-OpenRouter-Metadata": "enabled",
      },
      body: input.body,
      signal: request.signal,
      reasoning: input.conversation ? { effort: "high" } : undefined,
    })
    return new Response(response.body, { status: response.status, headers: responseHeaders(response.headers) })
  } catch {
    console.error("[arena-service] Arena comparison failed")
    return Response.json({ error: "Arena comparison failed" }, { status: 502 })
  }
}
