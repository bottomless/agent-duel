import type { Page, WebSocketRoute } from "@playwright/test";
import { daemonWsRoutePattern } from "./daemon-port";

export type WebSocketMessage = string | Buffer;

function parseEnvelope(message: WebSocketMessage): {
  type?: unknown;
  message?: Record<string, unknown>;
} | null {
  const raw = typeof message === "string" ? message : message.toString("utf8");
  try {
    return JSON.parse(raw) as { type?: unknown; message?: Record<string, unknown> };
  } catch {
    return null;
  }
}

export function sessionMessage(message: WebSocketMessage): Record<string, unknown> | null {
  const envelope = parseEnvelope(message);
  return envelope?.type === "session" && envelope.message ? envelope.message : null;
}

export function sendSessionMessage(
  ws: { send(message: string): void },
  message: Record<string, unknown>,
): void {
  ws.send(JSON.stringify({ type: "session", message }));
}

export function enableDictationCapability(message: WebSocketMessage): WebSocketMessage {
  const envelope = parseEnvelope(message);
  const payload = envelope?.message?.payload;
  if (
    envelope?.message?.type !== "status" ||
    !payload ||
    typeof payload !== "object" ||
    (payload as { status?: unknown }).status !== "server_info"
  ) {
    return message;
  }

  (payload as Record<string, unknown>).capabilities = {
    voice: {
      dictation: { enabled: true, reason: "" },
      voice: { enabled: false, reason: "Realtime voice is disabled in this test." },
    },
  };
  return JSON.stringify(envelope);
}

export async function installSyntheticMicrophone(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const mediaDevices = navigator.mediaDevices;
    Object.defineProperty(mediaDevices, "getUserMedia", {
      configurable: true,
      value: async () => {
        const context = new AudioContext();
        const oscillator = context.createOscillator();
        const destination = context.createMediaStreamDestination();
        oscillator.connect(destination);
        oscillator.start();
        return destination.stream;
      },
    });
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

/**
 * Answers dictation in place of the daemon's speech model, and leaves the transcript and the
 * reply to the first file upload for the test to deliver. A request of the type `holdRequest`
 * stays with the test and never reaches the daemon.
 */
export async function controlDictation(page: Page, options: { holdRequest?: string } = {}) {
  await installSyntheticMicrophone(page);
  const audio = deferred<void>();
  const finish = deferred<{ ws: WebSocketRoute; dictationId: string }>();
  const upload = deferred<{ ws: WebSocketRoute; requestId: string }>();
  const held = deferred<Record<string, unknown>>();
  let startCount = 0;

  await page.routeWebSocket(daemonWsRoutePattern(), (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      const request = sessionMessage(message);
      if (request && request.type === options.holdRequest) {
        held.resolve(request);
        return;
      }
      const dictationId = typeof request?.dictationId === "string" ? request.dictationId : null;
      if (!request || !dictationId) {
        server.send(message);
        return;
      }
      if (request.type === "dictation_stream_start") {
        startCount += 1;
        sendSessionMessage(ws, {
          type: "dictation_stream_ack",
          payload: { dictationId, ackSeq: -1 },
        });
      } else if (request.type === "dictation_stream_chunk") {
        sendSessionMessage(ws, {
          type: "dictation_stream_ack",
          payload: { dictationId, ackSeq: request.seq },
        });
        audio.resolve();
      } else if (request.type === "dictation_stream_finish") {
        sendSessionMessage(ws, {
          type: "dictation_stream_finish_accepted",
          payload: { dictationId, timeoutMs: 30_000 },
        });
        finish.resolve({ ws, dictationId });
      }
    });
    server.onMessage((message) => {
      const response = sessionMessage(message);
      if (response?.type === "file.upload.response") {
        const { requestId } = response.payload as { requestId: string };
        upload.resolve({ ws, requestId });
        return;
      }
      ws.send(enableDictationCapability(message));
    });
  });

  return {
    waitForAudio: () => audio.promise,
    /** Resolves once the app has stopped recording and waits for the transcript. */
    waitForFinish: async () => {
      await finish.promise;
    },
    startCount: () => startCount,
    transcribe: async (text: string) => {
      const { ws, dictationId } = await finish.promise;
      sendSessionMessage(ws, { type: "dictation_stream_final", payload: { dictationId, text } });
    },
    heldRequest: () => held.promise,
    waitForUpload: async () => {
      await upload.promise;
    },
    failUpload: async (error: string) => {
      const { ws, requestId } = await upload.promise;
      sendSessionMessage(ws, {
        type: "file.upload.response",
        payload: { requestId, file: null, error },
      });
    },
  };
}
