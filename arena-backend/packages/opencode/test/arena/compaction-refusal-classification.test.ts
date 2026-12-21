import { expect, test } from "bun:test"
import { AIError } from "@opencode/ai/effect"
import { SessionCompactionRequest } from "@opencode/core/session/compaction-request"
import { COMPACTION_HEADER, COMPACTION_OFFER } from "@agent-duel/arena-service/request-budget"
import { compactionRequiredError } from "@agent-duel/arena-service/request-error"
import { compactionResponse } from "@/arena/engine-runtime/request"
// The classifier the AI package's executor runs on an error answer; the package does not export it.
import { classifyProviderFailure } from "../../../ai/src/provider-error"

const classify = async (response: Response) => {
  const rawBody = await response.text()
  const reason = classifyProviderFailure({ message: rawBody, status: response.status, rawBody })
  return new AIError({ reason })
}

// The engine recovers from Arena's neutral 413 only while the AI package classifies it as a context overflow: a payload
// refusal fails the side (`runner/step.ts`), and a requested compaction reads its mark from the overflow's body.
test("Arena's compaction refusal reaches Core as a context overflow, and an irreducible one as a payload refusal", async () => {
  const offered = new Request("http://test.invalid", { headers: { [COMPACTION_HEADER]: COMPACTION_OFFER } })
  const refuse = (overflow: boolean, request: Request, kind: "primary" | "title") =>
    compactionResponse(Response.json(compactionRequiredError(overflow), { status: 413 }), request, kind).then(classify)

  const requested = await refuse(false, offered, "primary")
  expect(requested.reason._tag).toBe("ContextOverflow")
  expect(SessionCompactionRequest.overflowReason(requested)).toBe("requested")

  const overflow = await refuse(true, offered, "primary")
  expect(overflow.reason._tag).toBe("ContextOverflow")
  expect(SessionCompactionRequest.overflowReason(overflow)).toBe("overflow")

  const irreducible = await refuse(false, new Request("http://test.invalid"), "title")
  expect(irreducible.reason._tag).toBe("PayloadTooLarge")
})
