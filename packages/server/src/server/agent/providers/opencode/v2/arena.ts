import {
  ArenaStreamFrameSchema,
  type ArenaStreamFrame,
  type ArenaStreamTarget,
} from "@getpaseo/protocol/arena/stream";
import {
  ArenaComparisonDiffSchema,
  ArenaComparisonFileDiffSchema,
  ArenaReviewIngestResultSchema,
  ArenaSnapshotSchema,
  type ArenaComparisonDiff,
  type ArenaComparisonFileDiff,
  type ArenaReviewEvent,
  type ArenaVote,
} from "@getpaseo/protocol/arena/rpc-schemas";
import type { AgentSession } from "../../../agent-sdk-types.js";
import {
  ArenaChatTooLargeError,
  ArenaDiffTooLargeError,
  ArenaPartTooLargeError,
  ARENA_PAYLOAD_LIMIT_BYTES,
} from "../../../../arena/payload-limit.js";
import { arenaResponseError, beforeArenaDispatch } from "../../../../arena/refusal.js";
import { z } from "zod";

export interface ArenaSessionApiOptions {
  connection: () => { serverUrl: string; controlToken: string };
  directory: string;
  sessionId: string;
  ensureRuntime?: () => Promise<void>;
}

type ArenaApi = NonNullable<AgentSession["arena"]>;

/**
 * Collects an SSE stream's text and hands back each event's data once the event is whole. A chunk is
 * searched only for the end of an event it can complete. A snapshot arrives as hundreds of chunks,
 * and searching all the text gathered so far on each one copied that text every time.
 */
export function sseEvents() {
  let pending: string[] = [];
  let size = 0;
  return {
    /** Characters still waiting for the end of their event. */
    get size() {
      return size;
    },
    push(text: string): string[] {
      const previous = pending.at(-1)?.at(-1) ?? "";
      pending.push(text);
      size += text.length;
      if (!(previous + text).includes("\n\n")) return [];
      let buffer = pending.join("");
      const events: string[] = [];
      let boundary: number;
      while ((boundary = buffer.indexOf("\n\n")) >= 0) {
        const data = buffer
          .slice(0, boundary)
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (data) events.push(data);
        buffer = buffer.slice(boundary + 2);
      }
      pending = buffer ? [buffer] : [];
      size = buffer.length;
      return events;
    },
  };
}

function parseJsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function createArenaSessionApi(options: ArenaSessionApiOptions): ArenaApi {
  const request = async <T>(
    path: string,
    schema: z.ZodType<T>,
    requestOptions: {
      method?: "POST";
      body?: Record<string, unknown>;
      allowNotFound?: boolean;
      unbounded?: boolean;
      tooLarge?: () => Error;
    } = {},
  ): Promise<T> => {
    await options.ensureRuntime?.().catch(beforeArenaDispatch);
    const connection = options.connection();
    const base = connection.serverUrl.replace(/\/$/, "");
    const response = await fetch(new URL(path, `${base}/`), {
      method: requestOptions.method ?? "GET",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "x-opencode-directory": encodeURIComponent(options.directory),
        "x-paseo-control-token": connection.controlToken,
      },
      ...(requestOptions.body ? { body: JSON.stringify(requestOptions.body) } : {}),
    });
    const text = await response.text().catch(() => "");
    if (!requestOptions.unbounded && text.length > ARENA_PAYLOAD_LIMIT_BYTES)
      throw requestOptions.tooLarge?.() ?? new ArenaChatTooLargeError();
    const value = parseJsonOrNull(text);
    if (response.status === 404 && requestOptions.allowNotFound) return schema.parse(null);
    if (!response.ok) throw arenaResponseError(value, response.status);
    return schema.parse(value);
  };
  const snapshot = (
    path: string,
    requestOptions?: { method: "POST"; body?: Record<string, unknown> },
  ) => request(path, ArenaSnapshotSchema, requestOptions);
  const stream = async function* (
    target: ArenaStreamTarget,
    signal: AbortSignal,
    userId?: string,
  ): AsyncGenerator<ArenaStreamFrame> {
    await options.ensureRuntime?.();
    const connection = options.connection();
    const base = connection.serverUrl.replace(/\/$/, "");
    const url = new URL(
      `/arena/sessions/${encodeURIComponent(options.sessionId)}/stream`,
      `${base}/`,
    );
    if (target.kind === "turn") url.searchParams.set("turnID", target.turnId);
    if (userId) url.searchParams.set("userID", userId);
    const response = await fetch(url, {
      signal,
      headers: {
        Accept: "text/event-stream",
        "x-opencode-directory": encodeURIComponent(options.directory),
        "x-paseo-control-token": connection.controlToken,
      },
    });
    if (!response.ok || !response.body) throw new Error(`Arena stream failed (${response.status})`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const events = sseEvents();
    try {
      while (!signal.aborted) {
        const chunk = await reader.read();
        if (chunk.done) break;
        const text = decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, "\n");
        for (const data of events.push(text)) yield ArenaStreamFrameSchema.parse(JSON.parse(data));
        if (events.size > ARENA_PAYLOAD_LIMIT_BYTES) {
          yield {
            kind: "reset",
            reason: new ArenaChatTooLargeError().message,
            code: "chat_too_large",
          };
          return;
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  };
  return {
    get streamKey() {
      return JSON.stringify([options.connection().serverUrl, options.sessionId]);
    },
    stream,
    resolve: (userId) =>
      snapshot(
        `/arena/sessions/${encodeURIComponent(options.sessionId)}${userId ? `?userID=${encodeURIComponent(userId)}` : ""}`,
      ),
    singleAgentVote: (ratingID, vote, participantID, token) =>
      snapshot(`/arena/sessions/${encodeURIComponent(options.sessionId)}/single-agent-vote`, {
        method: "POST",
        body: {
          ratingID,
          vote,
          participantID,
          token,
        },
      }),
    archive: (archiveOptions) =>
      request(
        `/arena/sessions/${encodeURIComponent(options.sessionId)}/archive${archiveOptions?.onlyIfEmpty ? "?onlyIfEmpty=true" : ""}`,
        ArenaSnapshotSchema.nullable(),
        // An empty-only archive answers `null` for a session the engine checked and found without
        // a chat or a prompt. A 404 proves nothing about the draft, so it stays a failure there.
        { method: "POST", allowNotFound: !archiveOptions?.onlyIfEmpty, unbounded: true },
      ),
    snapshot: (chatId) => snapshot(`/arena/chats/${encodeURIComponent(chatId)}`),
    turn: (turnId) => snapshot(`/arena/turns/${encodeURIComponent(turnId)}`),
    start: (chatId, prompt, participantID, autoAccept, attachments, pastedChars) =>
      snapshot(`/arena/chats/${encodeURIComponent(chatId)}/turns`, {
        method: "POST",
        body: {
          prompt,
          participantID,
          autoAccept,
          ...(attachments?.length ? { attachments } : {}),
          ...(pastedChars ? { pastedChars } : {}),
        },
      }),
    reply: (turnId, prompt, target, attachments, replyID) =>
      snapshot(`/arena/turns/${encodeURIComponent(turnId)}/reply`, {
        method: "POST",
        body: { prompt, target, replyID, ...(attachments?.length ? { attachments } : {}) },
      }),
    interruptSteer: (runId, messageId) =>
      snapshot(
        `/arena/runs/${encodeURIComponent(runId)}/steer/${encodeURIComponent(messageId)}/interrupt`,
        { method: "POST" },
      ),
    discardSteer: (runId, messageIDs) =>
      snapshot(`/arena/runs/${encodeURIComponent(runId)}/steer/discard`, {
        method: "POST",
        body: { messageIDs },
      }),
    retryBattle: (turnId) =>
      snapshot(`/arena/turns/${encodeURIComponent(turnId)}/retry`, { method: "POST" }),
    vote: (
      turnId,
      vote: ArenaVote,
      participantID,
      acceptFailed,
      token,
      context,
      pushChoiceId,
      dismissPush,
    ) =>
      snapshot(`/arena/turns/${encodeURIComponent(turnId)}/vote`, {
        method: "POST",
        body: {
          vote,
          participantID,
          context,
          ...(acceptFailed ? { acceptFailed } : {}),
          ...(pushChoiceId ? { pushChoiceId } : {}),
          ...(dismissPush ? { dismissPush } : {}),
          token,
        },
      }),
    recordReview: (turnId, events: readonly ArenaReviewEvent[], participantID, ipAddress) =>
      request(
        `/arena/turns/${encodeURIComponent(turnId)}/review-events`,
        ArenaReviewIngestResultSchema,
        {
          method: "POST",
          body: { events: [...events], participantID, ...(ipAddress ? { ipAddress } : {}) },
        },
      ),
    stop: (turnId) =>
      snapshot(`/arena/turns/${encodeURIComponent(turnId)}/stop`, { method: "POST" }),
    resolveStop: (turnId, resolution, revision, resolveOptions) =>
      snapshot(`/arena/turns/${encodeURIComponent(turnId)}/stop-resolution`, {
        method: "POST",
        body: {
          resolution,
          revision,
          ...(resolveOptions?.discardReason ? { discardReason: resolveOptions.discardReason } : {}),
          ...(resolveOptions?.discardReasonText
            ? { discardReasonText: resolveOptions.discardReasonText }
            : {}),
          token: resolveOptions?.token,
        },
      }),
    retryComparison: (turnId) =>
      snapshot(`/arena/turns/${encodeURIComponent(turnId)}/retry-comparison`, { method: "POST" }),
    retryResolution: (turnId, mode, answers) =>
      snapshot(`/arena/turns/${encodeURIComponent(turnId)}/retry-resolution`, {
        method: "POST",
        body: { ...(mode ? { mode } : {}), ...(answers?.length ? { answers } : {}) },
      }),
    diff: (turnId): Promise<ArenaComparisonDiff> =>
      request(`/arena/turns/${encodeURIComponent(turnId)}/diff`, ArenaComparisonDiffSchema, {
        tooLarge: () => new ArenaDiffTooLargeError(),
      }),
    fileDiff: (turnId, file): Promise<ArenaComparisonFileDiff> =>
      request(
        `/arena/turns/${encodeURIComponent(turnId)}/diff/file?${new URLSearchParams({ path: file })}`,
        ArenaComparisonFileDiffSchema,
      ),
    runPart: async (runId, partId, location) => {
      const query = new URLSearchParams({
        ...(location?.sessionId ? { sessionID: location.sessionId } : {}),
        ...(location?.messageId ? { messageID: location.messageId } : {}),
      }).toString();
      const result = await request(
        query
          ? `/arena/runs/${encodeURIComponent(runId)}/parts/${encodeURIComponent(partId)}?${query}`
          : `/arena/runs/${encodeURIComponent(runId)}/parts/${encodeURIComponent(partId)}`,
        z.object({ part: z.unknown() }),
        { tooLarge: () => new ArenaPartTooLargeError() },
      );
      return result.part;
    },
    replyQuestion: (runId, requestId, answers) =>
      snapshot(
        `/arena/runs/${encodeURIComponent(runId)}/questions/${encodeURIComponent(requestId)}/reply`,
        { method: "POST", body: { answers } },
      ),
    rejectQuestion: (runId, requestId) =>
      snapshot(
        `/arena/runs/${encodeURIComponent(runId)}/questions/${encodeURIComponent(requestId)}/reject`,
        { method: "POST" },
      ),
    replyPermission: (runId, requestId, response) =>
      snapshot(
        `/arena/runs/${encodeURIComponent(runId)}/permissions/${encodeURIComponent(requestId)}/reply`,
        { method: "POST", body: { response } },
      ),
  };
}
