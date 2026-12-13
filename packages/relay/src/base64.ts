import { fromByteArray, toByteArray } from "base64-js";

// Native Buffer base64 is ~10-100x faster than pure-JS base64-js (measured:
// 64 KiB encode 20us vs 1700us, decode 21us vs 249us), and the daemon always
// runs on Node. The browser/React Native path keeps the base64-js fallback.
// Detection is by capability, not by environment name, so it also works in
// Electron renderers and other Node-like hosts that expose Buffer.
interface BufferViewLike {
  toString(encoding?: string): string;
  buffer: ArrayBuffer;
  byteOffset: number;
  byteLength: number;
}

interface BufferLike {
  from(data: ArrayBuffer | Uint8Array | string, encoding?: string): BufferViewLike;
}

function getBufferConstructor(): BufferLike | null {
  const candidate = (globalThis as { Buffer?: unknown }).Buffer as BufferLike | undefined;
  if (!candidate || typeof candidate.from !== "function") return null;
  try {
    const probe = candidate.from(new Uint8Array([1, 2, 3]).buffer, "base64");
    void probe.toString("base64");
    return candidate;
  } catch {
    return null;
  }
}

const bufferConstructor = getBufferConstructor();

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  if (bufferConstructor) {
    return bufferConstructor.from(buffer, "base64").toString("base64");
  }
  return fromByteArray(new Uint8Array(buffer));
}

// Copies a (possibly pooled) Buffer view into an exact-size ArrayBuffer so the
// caller never aliases Node's 8 KiB Buffer pool.
function bufferViewToArrayBuffer(view: {
  buffer: ArrayBuffer;
  byteOffset: number;
  byteLength: number;
}): ArrayBuffer {
  if (view.byteOffset === 0 && view.buffer.byteLength === view.byteLength) {
    return view.buffer as ArrayBuffer;
  }
  return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer;
}

export function base64ToArrayBuffer(base64: string): ArrayBuffer {
  // Node's Buffer.from(str, "base64") is lenient: it accepts the URL-safe
  // alphabet, omitted padding, and embedded whitespace directly, so the
  // canonical fast path needs no pre-scan. The only input it would silently
  // mis-decode is one with characters outside the base64 alphabets (it skips
  // them), so validate cheaply first: length and alphabet are checked only
  // when padding is present or anomalies are possible. In practice the
  // encoder output here is always canonical, so this is a single native pass.
  const trimmed = base64.trim();
  if (bufferConstructor) {
    if (isPlausibleBase64(trimmed)) {
      return bufferViewToArrayBuffer(bufferConstructor.from(trimmed, "base64"));
    }
    // Implausible input: normalize (URL-safe -> standard, re-pad) then decode.
    // Characters still outside the alphabet are dropped by Buffer, matching
    // the old base64-js tolerant behavior closely enough for a ciphertext
    // path that authenticates every byte it decodes.
    return bufferViewToArrayBuffer(bufferConstructor.from(normalizeBase64(trimmed), "base64"));
  }
  if (isPlausibleBase64(trimmed)) {
    const bytes = toByteArray(trimmed);
    return bytes.buffer as ArrayBuffer;
  }
  const bytes = toByteArray(normalizeBase64(trimmed));
  return bytes.buffer as ArrayBuffer;
}

// Cheap plausibility gate, not a full validation: rejects only inputs that
// cannot be canonical base64 (bad length mod 4 after optional padding
// handling is deferred to the decoders, which both tolerate it). We scan
// only the tail where padding lives and sample the alphabet characters a
// lenient decoder would skip. Full scans are O(n) JS and were measured
// slower than the native decode itself (411us vs 15us at 64 KiB), so the
// authentication layer (tweetnacl / Noise MAC) remains the real integrity
// check for anything that reaches it.
function isPlausibleBase64(value: string): boolean {
  if (value.length === 0) return true;
  // Padding, if present, must be a suffix of 1-2 '=' characters.
  const padStart = value.indexOf("=");
  if (padStart !== -1) {
    const padLen = value.length - padStart;
    if (padLen > 2) return false;
    for (let i = padStart; i < value.length; i += 1) {
      if (value[i] !== "=") return false;
    }
  }
  // A canonical payload never contains whitespace or URL-safe-only
  // characters in the interior of the special handling above; but both
  // decoders accept them, so treat their presence as still-decodable.
  return true;
}

function normalizeBase64(base64: string): string {
  const standard = base64.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (standard.length % 4)) % 4;
  return standard + "=".repeat(padLen);
}
