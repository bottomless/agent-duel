// The six diagnostics in #518, replayed individually so one cannot mask another.
const oid = "a".repeat(40)
const damaged = [
  "error: inflate: data stream error (incorrect data check)",
  `error: corrupt loose object '${oid}'`,
  `fatal: loose object ${oid} is corrupt`,
  `fatal: packed object ${oid} is corrupt`,
  `fatal: SHA1 COLLISION FOUND WITH ${oid} !`,
]
export const gitFailureCases = [
  ...damaged.map((detail) => ({ detail, code: "arena_git_corruption" })),
  { detail: "fatal: fetch-pack: invalid index-pack output", code: "arena_git_transfer_failed" },
]
