# Arena

How a battle runs, from prompt to applied result. This is the product; everything else in this
repository is the Paseo shell it runs inside.

The engine is `arena-backend/packages/opencode/src/arena/` — a module inside a vendored OpenCode
fork, isolated from the root npm workspace and installed with Bun. Packaged desktop launches a
compiled copy with Arena's provider SDK pinned to the engine's `package.json` and bundled inside
the executable. Arena provider initialization must work without npm or a package download; model
requests still need the network. Check this through the desktop build, since a source runtime can
resolve installed packages that a compiled Bun executable cannot. Source development launches
from `PASEO_ARENA_BACKEND_ROOT`. The daemon exposes it at `/arena/...`
through `packages/server/src/server/agent/providers/opencode/v2/arena.ts`, which the protocol wraps as
`arena.*` RPCs and `packages/app/src/arena/` renders. Arena's app-wide pages, including
[My leaderboard](accounts.md#personal-leaderboard), share Expo Router's navigation context.
Import their navigation hooks from `expo-router/react-navigation`: Expo 57 bundles its own
React Navigation, so the standalone package reads a different context and can crash a routed page.

Arena uses OpenCode's V2 session store and runner. Install its routes and engine plugin into the
same Core service graph and directory boundary as the native `/api` routes. Project paths can
contain Unicode, spaces, and literal percent signs; preserve them across requests and returned
session locations. A second graph creates a separate session lifetime and can race worktree setup
or winner promotion. The active engine typecheck excludes
retained 1.x modules; check their imports separately when merging. Preview integration belongs to
the V2 engine plugin. The Arena `info + parts` transcript is a wire projection; fork and graft
canonical V2 messages so attachments, compaction checkpoints, and replay state survive a vote,
subject to the sealed-reasoning boundary under [Blinding](#blinding). The engine writes those rows
straight into `session_message` with their content inline (`copyMessage` and `updateRow` in
`arena/session-runtime`). Since OpenCode 2.4 Core stores assistant parts in `session_part` and
history reads them before any inline content, so `updateRow` deletes a rewritten assistant's part
rows in the same transaction; without that the reply shows twice. Keep canonical history
independent of SDK-owned stream metadata: a provider can still extend its reasoning state after
answer text begins.

Arena state is canonical local data. The runtime stores it in SQLite at
`$PASEO_HOME/arena/arena.sqlite` and keeps artifact bytes in
`$PASEO_HOME/arena/artifacts/sha256/`. The default home is `~/.paseo`; source development can
override it with `PASEO_HOME`.

The battle routes (assignments, the contestant OpenRouter proxy, the comparison, and commit, pull
request and branch name text) live in `arena-backend/packages/arena-service`. Where they run depends on the build, and one build never
switches between the two:

- **Hosted** is the official build, configured with `PASEO_CONTROL_PLANE_URL` and the session
  public key. The control plane, in a separate private repository, owns the contestant pool,
  assignment mapping, and OpenRouter routing, and serves these routes with its own account check,
  storage, pool, and key. The desktop receives opaque assignment IDs; only the control plane reads
  the actual model profiles and its credentials.
- **BYOK** is a source build with no control-plane URL. It has no sign-in and no control plane. The user
  pastes an OpenRouter key in Settings, the daemon holds it in memory and hands it to the engine
  through the [startup pipe](accounts.md#how-the-session-travels), and the engine answers the routes
  in process against its SQLite store with that key and `defaultPool`
  (`arena-service/src/default-pool.ts`). Never put the key in an environment variable or a file:
  contestants run unsandboxed as the same user and can read both.

The engine reaches the routes through `arena/backend.ts`, which keeps the control plane's paths in
both modes, so no caller branches on the mode. The rest of this doc says "control plane" for the
routes; in a BYOK build read it as the in-process service.

A hosted runtime journals research mutations with the local SQLite write, then validates and
converts them after commit. Conversion or upload failures must not lose canonical local history.
Pending revisions survive restarts and account changes; partition the queue by verified account and
hosted destination so a new account cannot upload its predecessor's records under its own name.
Account sessions are
verified locally with the embedded public key, and signing out does not delete local data. BYOK
creates no research queue or uploader.

Temporary upload failures retry with jittered exponential backoff capped at one minute. Split
HTTP 400, 413 and 422 batches to isolate refused records and retain them, including dependent
manifests, for hourly recovery. That deadline survives restarts and does not delay new writes.
The queue has no size-based eviction: an extended outage consumes local disk until uploads succeed.
It protects committed records against upload failures, not disk exhaustion, disk failure, or manual
deletion of local state.

The first hosted start backfills the verified account's existing chats, turns, runs, intact
transcript/image artifacts and archive manifests. Its durable worklist resumes after a restart;
park artifacts after three unsuccessful reads until the next hosted start or an explicit recovery
pass. Unowned history is never assigned to the account that happens to sign in. Truncated local
artifacts cannot be recovered. Backfill must not overwrite a concurrent local edit with an older copy.

Research includes chats, turns, runs, generation metadata, structured events, comparisons,
single-agent ratings, session archives, and transcript, patch and image artifacts. The engine keeps
no raw events and no per-call request, response or tool-output copies: nothing read them, and on a
battle with many subagents saving them put the event recorder hours behind. Requests stay below 3 MiB
and records below 2 MiB; larger documents use content-addressed chunks and a checksum manifest.
Research readers use `resolveResearchDocument` from arena-service under the same account and source.
Deploy the control plane's updated arena-service dependency before shipping this protocol: an old
server refuses chunks, which the desktop retains for automatic recovery after the server upgrade.

For internal research, the hosted desktop collects one frozen starting tree per battle and a
verified patch to each contestant’s ending tree. This includes stopped runs that finalized their
files. Every hosted project is eligible under the configured storage policy. BYOK creates no
snapshot jobs or uploads.

When you continue a local chat under another account, the desktop records the account that started
each new battle. For research uploads, the desktop keeps a continuation receipt with each battle.
When you switch accounts, the next battle can present the previous battle's receipt. The cloud
verifies both hosted battles and their shared chat before linking the captures for internal research.
The daemon can finish an active multipart transfer after sign-out, including renewing an expired
URL for a part whose checksum the original account already authorized. The daemon saves that
attempt's renewal key with its part plan in an owner-only file under
`arena/research-snapshots/detached-uploads`, so a restart, also with no account signed in, finishes
the upload. The key renews URLs only for those parts and stops at the cloud's renewal deadline. The
daemon cannot reach the Keychain; the Electron app owns it.
The desktop sends the starting-tree changes against the previous winner. Transcripts and images
always upload whole: research rows never expire, and a diff would stop being readable when the
captures it depends on expire. A winning patch that is still on the signed-out
account can be bypassed by diffing against that battle’s uploaded base. Your local chat and
transcript stay complete. While the previous upload finishes, the next battle waits, for at most
an hour from admission. If its donor was skipped, expired, reached the restore depth limit, or
is still uploading after that hour, or the control plane advertises no `battleLinkVersion`, the
desktop uploads the current battle as an independent checkpoint. Its next round can use diffs
again. Older battles without a recorded
account use the chat owner for admission.

Before export, project both contestants' Git trees through the same path exclusions. Environment
files (`ENVIRONMENT_PATHS` in `research-snapshot/policy.ts`, such as `prod.env` and `.dev.vars`) stay out even if a project overrides its exclusions, except a `.env.example` in the tree or
history: a repository commits that template for others to copy. The base capture names the paths the
standard rules left out, because the history is rewritten without them and a restore could not tell.
It only counts the ones a project excluded itself. The recorded tree IDs identify the
battle; the retained tree IDs verify what can be restored. Build each binary patch from the retained
trees so a deletion cannot expose an excluded file. All three exports read pinned Git objects and
ignore checkout filters and `export-ignore`. The battle proceeds even if collection fails.

Five more artifacts cover what a contestant starts with and is handed beyond that tree. Each waits
for the base and is skipped with it, and a control plane that does not name its format gets none.

- **`inputs`**, one per battle: the ignored roots both sides were staged with, with modes and
  symlinks. They are copied out of side A's staged worktree before that side's tools open, so
  nothing can write under the copy; side A waits for it. Never copy them from the live checkout: a
  check of the root before and after a copy does not see a write to a file below it. Without
  copy-on-write the copy is plain and bounded per turn (256 MiB, 20,000 entries, 20 s), and a root
  that does not fit is left out whole and named. Kondo's project rules, ported into the engine
  (`kondo-rules.ts`), identify ignored dependency and build directories from frozen project
  markers, so no platform needs Rust or a native helper. The archive lists each omission and keeps
  candidates when detection fails.
- **`environment`**, one per battle, as gzip-compressed JSON: OS, CPU, tool versions, time zone
  and language; the names (never values) of staged dotenv variables and of the variables
  contestants' shells inherit, with the scheme, locality and port of URL-valued ones; Git settings
  from every scope the checkout sees, with secrets taken out; machine-wide packages; and the
  containers and service programs already running (`services.ts`), asking only a Docker that is
  up. It is taken in the same gated step as `inputs` but kept apart, so a failed copy or an
  `inputs` upload that never fits cannot lose it. Historical recovery has no machine record. A
  side's capture also lists containers created since the battle began.
- **`services`**, one per battle whose project runs Docker services: the data of each container
  the project's compose file started, or a contestant's worktree started in an earlier turn
  (`service-data.ts`). It is taken in the same gated step, on side A, and side B waits for it too:
  both sides reach the same services, so neither may write to a database before its starting state
  is copied. The containers are paused only while each volume and each Git-ignored bind mount
  inside the project is copied into a fresh Docker volume, then resume. A read-only one is copied
  too, and recorded as read-only: it can be the volume another service writes, or data that lives
  only in Docker. One the rules leave out is not named, since a read-only mount of a config file or
  `/etc/localtime` holds nothing a container changed. A volume or folder several containers mount
  is copied once, and every one of them names that copy, so services that shared a file share it
  again after a restore, a reader still read-only; the copies leave Docker in the background. A container the person had paused stays
  paused. Each pause is noted in `research-snapshots/paused-services` before it is sent, and the
  next copy or engine start resumes whatever a crash left there. The copy runs in a container of the
  service's own image with no network, so nothing is pulled. Dependency mounts such as
  `node_modules`, tracked folders and anything outside the project are named and left out. The files
  inside a bind mount follow the same denied paths as `inputs`, read from its tar when it is
  packaged, and the record counts the ones left out. A named volume is taken whole: no path in the
  project leads to its files, and a database may not start without its own keys. Each
  container's name is recorded, since agents find the service by it, and its published host ports are
  recorded as Docker bound them, because a contestant's container got its port from its worktree's
  `.env` and the compose file alone gives another. Its compose project is recorded too. Every running
  service of the project is recorded, also one that holds no data, such as a background worker or a
  mail catcher, and in a project where none holds any, so a restore starts together what ran
  together. A container the person had paused is recorded as
  paused, and a restore pauses it again; Docker cannot start a container paused, so it runs for a
  moment first. Each
  volume is compressed on its own, and one that would take the upload past the control plane's
  services limit is named and left out; the copy's size on disk is no guide, since databases
  reserve space they have not written. A service's unsaved memory, such as Redis writes since its
  last save, is not captured. A desktop
  pauses nothing unless the cached policy names the `services` format: the copy holds whatever the
  person's local databases hold, and the control plane turns it on.
- **`repo`**, one per battle: a shallow Git bundle covering the year before the newest commit
  at the frozen ref tips, including HEAD. If that commit is future-dated, count back from capture
  time. Annotated tree tags use the same cutoff, or one year before capture if no ref names a commit. The
  refs are recorded from the host repository during the same gated step. The worker pins their
  Git objects locally so retries can still restore the capture after the checkout changes. An already shallow checkout contributes its available history. Only objects reachable through retained refs and trees can be uploaded. A file excluded by path
  is left out of every revision that held it. Removing it changes the IDs of that commit, its
  descendants and tags that point to them. Branches keep their names. A merge at the cutoff retains its in-window parents. A ref
  pointing directly or through tags to a standalone blob is omitted because it has no file path to
  check. The restore verifies the retained refs. The local object store stays on the desktop.
- **`reads`**, one per side: the bytes the read tool took from a file, tapped where the tool reads
  them (`ReadTool.Observer`, a vendor patch in Core) and before it renders them, plus the payloads
  a message carried. A paged read of a large file keeps the file from its start as far as the tool
  read and says so (`complete: false`).

`reads` is a record of observed reads, not of everything a contestant saw. Shell commands, the
processes they start, glob and grep are not recorded, and each archive lists that under
`unsupported`. Never infer a read from a permission request or a command line. A read is recorded
with its bytes only in the turn's uploads and the project's authorized input roots; anywhere else,
the main checkout included, it is counted without its path. Where the file really is decides, at
the moment the read completes, so a link out of a root is not a read in it. The worker packages a
side's reads only after the recorder wrote them, and again after every finalization of the side,
also one that changed no file. An input root is a directory outside the
project that the user names in `projects[].inputRoots` of
`$PASEO_HOME/arena/research-snapshots/pilot.json`, as an absolute path. Naming one opens nothing to
a contestant. Its events carry `input-<n>/…`, never the path on the machine. `LOCAL_DENIED_PATHS`
(`research-snapshot/policy.ts`) is a floor under the control plane's denied paths for `inputs` and
`reads`, because ignored content is where a project keeps its credentials.

The desktop uploads a compressed file inventory before the starting archive. As each contestant
finishes, it sends an inventory of that result before its bytes. The `environment` record needs no
inventory. One desktop worker schedules uploads across accounts. It rotates through due research batches
and gives ready Git captures and the `environment` record priority over observed reads and other
ignored inputs. A single cleanup pass checks staging files against jobs from every account.
An ignored workspace file opened by the read tool also travels with that side's reads. Only the
starting archive and each side's patch, with their inventories, upload at full speed. Everything
else, Git history, the `environment` record, reads, ignored inputs and service data, is paced
(`pacedUpload` in `research-snapshot/jobs.ts`): it starts at 256 KB/s until an upload measures
throughput, then uses 35% of that measurement. Slow transfers reduce the estimate. After five minutes without a fresh measurement,
the cap falls back to the lower of the last estimate's share and the starting rate. A
multipart upload yields after an acknowledged part for a due research batch or higher-priority
capture. Engines sharing a desktop store use one upload lock: a waiting engine renews a short lease with
its best due job's rank, and the holder steps aside for it between jobs (level or ahead) or after a
part (ahead). A signed-out engine renews nothing, so its queued jobs block no one. A live base waits
at most two minutes for its staged inputs to freeze, without polling; after that its inventory
names the missing frozen tree.

Across chats on one desktop, the same account, project and exclusion policy can share verified
Git checkpoints, frozen ignored roots and external file contents. The inventory and each side's
read log belong to their battle. Deleting a battle releases its references. Other battles that
captured the same bytes can still restore them. Large lists of ignored roots or external files
are packed in ordered groups to stay within the restore protocol's dependency limit.

Within a chat, a follow-up can still use a Git patch against an earlier starting tree or the applied
winner, and a history pack containing only new objects. Each contestant keeps its own ending patch.
Older captures without project fingerprints remain readable through their original format.

On upgrade, the desktop also walks its finished hosted battles in the background. It asks the
control plane which captures the account still needs and resumes from its local queue on restart.
The frozen starting tree can contain uncommitted edits and untracked files. A surviving comparison
patch can recover a contestant's ending when it still reproduces the recorded tree. If only the
starting commit survives for history, the manifest identifies that limitation.

For other files, recovery uses the original copy records, surviving contestant worktrees, project
folder, attachments and authorized input roots. A hosted model examines path references in each
contestant's transcript for evidence of reads and changes. The copy records and explicit tool calls
still work when the model is unavailable. A copy found later carries its source, size, timestamps
and any matching historical evidence. Request these copies explicitly for scoring. A default
evaluation fetch uses only inputs established at battle time.

The control plane holds each battle to one byte budget across all of its captures and answers a
capture that does not fit with `battle_budget_exceeded`. The worker records that as the capture's
skip; it never removes a stored capture to make room.

The desktop keeps each battle’s records in its original account and destination partition. When the control plane reports
collection off, the desktop pauses each job, releases any open upload attempt, and checks again
every five minutes. It does not cancel them: one bad deploy can report collection off, and a
cancelled base is never collected again, not even by the backfill. Local expiry ends jobs whose
collection stays off. The daemon forwards capture
requests to `POST /api/research/snapshots`. For a control plane that supports deferred completion,
the daemon obtains signed URLs and registers the expected multipart checksum while the owner is
signed in. When an account switch stops the engine, the daemon can finish those exact writes
until the URLs expire. The cloud checks storage and records completion under the original account.
The rest of a switched-out account's queued work goes on with battle keys.

**Battle keys.** Uploads belong to the battle. While an account is
signed in, each of its battles with queued snapshot jobs or research rows gets an Ed25519 key
(`arena/battle-keys.ts`). The desktop registers the public key with `registerBattleKey`, which
needs the session and the battle's hosted assignment. After a switch, the engine resumes battles
with a live key on the same control plane. Older jobs saved the daemon's local URL, which can
serve different backends. The queue partition identifies the original account and control plane,
so the worker can correct that URL without the owner signing back in.

For battles created before the desktop recorded a per-turn owner, edits belong to the chat
owner. On upgrade, the desktop links queued records to their battles where possible, including
when the snapshots have already finished. A record without a clear match waits for the owner.
If another account signs in first, the desktop uses the random handle saved when the
cloud accepted an upload for that battle. It proves possession without sending the handle to
the registration route. Recovery is limited to 14 days from that capture's creation. Without
a verifiable attempt, the job waits for its owner. An interrupted multipart upload resumes
with the parts storage already has, even if a new desktop would package the files differently.

Writes to another account's battle go into that account's queue. Each request carries a
signed claim, and the daemon forwards it without a session. The control plane accepts
it as the original account, on that battle's captures and records only. It refuses backfill,
deletions and any record outside the battle, and those wait for the owner's session. A battle-key
transfer sends its parts directly. It shares a storage lock with the daemon so a transfer that
survived an account switch can finish its current part. The engine defers a capture the daemon
is already sending. New keys last 14 days. With nobody signed in the engine does not run,
so the work waits for any sign-in.

The desktop sends the bytes directly
to storage and follows no redirect. It accepts only
presigned HTTPS URLs on a regional AWS S3 bucket endpoint (`<bucket>.s3.<region>.amazonaws.com`),
so a packaged desktop needs no storage setting or credential. For local development against a
loopback control plane, `RESEARCH_SNAPSHOT_S3_ENDPOINT` names a LocalStack origin; the worker then
accepts that exact origin only. A hosted control plane never gets this exception. Storage
credentials stay on the control plane. Each part URL binds its byte count and SHA-256. The
control plane verifies the stored length and S3 multipart checksum from metadata. A dataset
reader verifies the whole file and rebuilds the Git trees when it retrieves a battle.

The hosted control plane keeps each contestant call
as OpenRouter received it, with the real model, routing, cache key and restored reasoning, and its
raw response (`arena-service/src/generation-capture.ts`, `captureGenerations`). Messages, tools and
images are stored once per account by content, because each call resends the whole history.
Single-agent turns are kept the same way: their scope ID is the `singleAgentRatings` record's ID,
so a capture joins to the rating it belongs to the way a battle's joins to its turn. Keep-alive
pings and the service's own comparison and metadata calls are not kept. When the proxy retries a
refusal (see [Request](#blinding)), it keeps the refused attempt under a separate generation ID,
linked by `retriedByGenerationID`. BYOK leaves capture off: its store is on the voter's machine,
and those fields name the model.

A profile with `topLogprobs` also asks each chat call for token logprobs, which only the capture's raw
response keeps. The proxy strips `logprobs` from every choice before the engine sees it, because the
tokens show the tokenizer and their presence shows the model. It also drops any logprob fields the
engine sent. Under `require_parameters` the setting also limits the model to the endpoints that
return them, and catalog validation refuses it for a model that lists none. The catalog can still
list them for a provider that sends `null` (Grok), so run `probeRouting` before the pool change
ships: it fails a profile that gets none back. OpenRouter keeps no logprobs after a call, so this is
the only way to get them.

Read them with `visibleLogprobs` (`arena-service/src/logprobs.ts`), not from the raw chunks. A step
that answers with only reasoning and tool calls has none, but the raw list is not only the visible
text either. Qwen and DeepSeek start it with the last reasoning tokens up to `</think>` and end it with
special tokens or the opening of a tool call, and a chunk's logprobs belong to other tokens than its
`delta.content`. Providers also skip them on some calls that have text: Qwen sent none for one final
answer after tool calls. `visibleLogprobs` returns nothing then, so count those calls as missing.

The control plane also adds the endpoint's quantization to each stored request row, from a catalog of
OpenRouter's endpoint lists that it saves itself (`arena-service/src/endpoint-label.ts`, `recordEndpointLabels`).
OpenRouter never reports quantization for a call, so the label is what the catalog listed for that
provider, and does not prove what ran. These fields stay on the server, like the provider name.

`archiveComplete` means the local archive exists, not that research has uploaded. Reply resets keep
the previous cloud archive until its replacement arrives. Keep transcript and image archives whole,
without per-call artifact budgets; a disk error must fail the local write rather than produce an
empty archive.

Read a `battleMetrics` side's `retries` and `ttftMs` only where they are present in a row of
`schemaVersion` 9 or later: an older row's `retries: 0` and `ttftMs` (often the title request's)
mean unknown, and engine recovery rebuilds old rows only on desktops that upgrade, for turns still
stored locally (`BattleSideMetrics` in `arena/records.ts`). The same holds for `durationMs` from
`schemaVersion` 11: before, it counted the side's waits for an answer or a permission as worked, and
a rebuilt row leaves it out for a run recorded before the engine timed those waits. A run whose
`telemetryVersion` is below 3 also counted the machine's sleeps, which few runs had, so its row keeps
the duration.

Keep inline images in separate content-addressed artifacts and refer to them from archived
transcripts as `arena-image:sha256:<hash>` (`arena/transcript-artifact.ts`). This avoids duplicating
image bytes across transcripts. Research sends the transcript and shared image records through the
durable queue above.

Keep window payloads bounded (`arena/live.ts`, `arena/transcript.ts`):

- Omit tool-result attachments, which the app does not display, and history before the run's prompt.
  Each contestant is a fork of the whole chat; sending both complete forks can exceed the daemon's
  64 MiB socket limit on opening a chat, voting, or replying. Read a live root from the prompt on
  too (`steerTranscript`), or every snapshot and steer action decodes the whole chat and its images.
  An archive also holds the whole fork, and a side is archived as soon as it finishes, so every
  later build reads it. Read it through `arena/archived-run.ts`, which decodes each archive once for
  snapshots and part fetches and cuts it to the turn before blinding.
- Preview large tool fields and prompt images; fetch their full parts when opened or displayed
  (`arena.run.get_part`, `arena-part`). Follow-up images can exceed the socket limit too. Read a
  live part from its own message row (`getPart`), or each photo shown and each call opened decodes
  the whole chat.
- Omit stored `events`, which no window reads. Trim the oldest messages once a run's thread exceeds
  8 MiB, and show `activityOmitted` in its pane so the voter knows what is missing.
- Refuse a response still over half the socket limit with `chat_too_large` or
  `arena_diff_too_large` (`server/arena/payload-limit.ts`), preserving the connection.

## Live synchronization

The current chat and each opened historical turn are separate watch targets.
Share one backend SSE connection per target and signed-in account, and one React Query record per
window. The daemon delivers updates only to the subscribing socket; closing a
window must not close another window's watch. In the window, only the battle panes read the whole
record (`ArenaLiveBattle`). Everything else reads its control view, without the runs' transcripts
(`useArenaSessionControl`), which keeps its identity across the packets that only add to a
transcript; a reader of the whole record renders for each of them.

The daemon supplies the resolved account when opening a stream. A first watch
can create or claim a Git-backed chat, so it must preserve the ownership contract in
[data-model.md](data-model.md) without an extra transcript read. Recheck canonical checkout availability when an existing
chat opens a stream. While blocked, the stream’s discovery pass checks for a filesystem
repair and publishes recovery without rereading transcripts.
An ordinary chat in a folder without Git has no battle to watch. Leave it without a battle
disconnect callout; starting a battle prepares its repository and opens a new watch. An existing
battle still reports stream failures when its repository becomes unavailable.

Begin with a redacted snapshot, reconciled with the watched turn's events received during the
read and unfinished token text held in memory. The engine has one live feed for every battle:
hold only the watched turn's events during the read and cap them by size alone, or a slow read on
a busy engine fails and starts over. Then apply messages and parts by ID.
Include each contestant's descendant sessions in both the live feed and transcript snapshots;
delegated work must remain visible while the parent waits, including after reconnecting or archiving.
Append text only at its expected UTF-16 offset, batching for at most 100 ms. Keep this
live overlay separate from durable event compression: token transport must not
turn into one SQLite write per token. Control state does not reread transcripts: only a
subscribe's full read checks the transcript for a frontier rating a stopped engine left unsettled,
since a turn's end settles its own. A run's writes and its permission and status events wake only
its chat's streams, because every woken stream rereads its control state. Service discovery runs
separately and publishes changes. It runs once a second while the chat does something and backs off
to every 2 s, then 4 s, while it is quiet; another chat's battle does not count.

The stream carries a generation and increasing sequence. Ignore duplicates;
resynchronize on a gap, invalid text offset, disconnect or overflow. Version one
has no durable replay: reconnect with a fresh snapshot that includes unfinished
text. Keep the last content visible while retrying with a 1–30 second backoff.
Invalidate the old subscription before a battle action, show its response
immediately, and resubscribe whether that action succeeds or fails. Frames and responses share no
revision, so the resubscribe is what keeps a frame sent before the action from rolling its response
back. After an action the daemon opens a new stream for any new subscriber instead of handing out a
snapshot it cached before the action. Windows already watching keep their stream, which carries the
outcome as a state change; a window watching a target that reopens moves to the new stream once it
has its snapshot (`invalidateBackend` in `server/arena-stream-hub.ts`). A response, like the
resolve before a send, carries the battle's controls without the
contestants' threads, which the resubscribe's snapshot brings; building them into the response as
well read both contestants' whole chats twice per action. A steer, a reply and a Retry change a
thread, so their responses carry it. The app writes a response through `mergeArenaAnswer`, which
keeps the threads on screen for the same runs until the snapshot arrives. When a snapshot replaces one
the app already shows, write it through `reconcileArenaSnapshot`
(`packages/protocol/src/arena/stream.ts`), as resubscribes, state changes and action answers do: it
keeps each message, part, run and history item whose content is unchanged, and a replaced object
redraws its row even when nothing in it changed.

Keep history caches within active subscriptions and rebuild them on reconnect;
turn mutations and writes through another SQLite connection invalidate the cached history.
When a rewind removes a battle's canonical prompt, hide that battle's summary and keep its turn,
vote, and metric records for research. Recover missed rewind notifications at startup and when
an idle chat opens, before serving its history. A surviving prompt keeps its summary; an active
battle's graft must settle before checking which prompts remain.

A subscriber acknowledges each delivered packet before receiving the next. The app acknowledges a
packet once it is applied and redraws changes at most every 50 ms (`PUBLISH_INTERVAL_MS` in
`arena/stream-subscription.ts`), so a slow render drains the daemon's queue between renders instead
of taking one packet per render. Keep the initial snapshot outside its pending change buffer. More
than 256 pending packets or 4 MiB resets that subscriber; other subscribers continue. A window
rendering a long battle cannot acknowledge, so a packet left unacknowledged resets its subscriber
only after the socket lease would have closed a window that stopped responding.
Release upstream readers, queues and timers when the last subscriber leaves.
The request/response pairs are `arena.stream.subscribe`, `unsubscribe` and
`ack`; `arena.stream.update` carries the data. App and daemon ship this contract
together. Canonical winner hydration belongs to the daemon and is shared across windows per
active agent. Hydrate each applied winner once after the chat becomes ready, keeping native live
delivery synchronized with canonical history replacement. A winner whose apply parks on a review
is hydrated once its copy is recorded (`canonicalLastMessageID`): the chat stays `battle_active`
until the answer, and waiting for ready hid the battle's prompt and answer above the review. The
panes an answer brings back stand in for those rows until the turn completes. Apply the same
boundary after a rewind.
Grafts arrive without an ordinary provider turn, so migrated winners and surviving replies can
otherwise replay into history already on screen. Serialize different winners and leave failed
hydration eligible for retry. A reconnect or another state packet must not rebuild an already
hydrated winner. Tell winners apart by identity, not by their place in the history: a rewind takes
turns out, so the next winner can sit lower than one already loaded. Callers waiting for hydration,
including the resolve before a send, wait at most 10 seconds so a stuck hydration cannot block the
next battle. Newer winners supersede older hydrations, whose late results must be dropped. V2
serializes provider snapshot reads: if one is stuck, callers still return after the deadline, but
newer hydration waits for that read to settle.

## What this is for

One prompt, two agents, one worktree each, and a vote. The winner's work becomes the chat's real
history; the losing environment is released after resolution. Battle mode is on by default; the single-agent path is the
escape hatch for when you already know what you want done. Render client-owned battle copy,
including composer prompts, diff controls, status text, and accessibility labels, in the selected
app language without reopening the view. Keep contestant letters, model names, code, and agent output
intact; [i18n.md](i18n.md) owns the translation boundary.

The voter is a developer getting work done who happens to get two attempts to choose between, not a
benchmark operator scoring models. Optimize the UI for deciding quickly and moving on: the two
results side by side, the difference between them legible, and every decision in one place. The
battle in the transcript is for reading. The contestant responses and their inline review
share one surface, without another Responses/Review switch. The battle uses no side panel tab:
it has the chat's width, and a panel beside it would narrow it to show the same thing.

The battle has no frame. Its prompt is the chat's own grey bubble, at the reading width and right-
aligned to the battle's right edge, where it stays once the battle is history. The owner turned down
the prompt as a bold heading: across the battle's width it read as a document's section title, not
as something you said. The prompt, both answers, the review's columns and the decision row share
two rails (`battle-layout.ts`).
Each answer is headed by a rule in its side's colour, the colour of its Choose button, then the
agent's name with its state and time. The size of each change is read in the Files changed tab, beside the
other side's. The heading ends with the agent's tools (`pane-actions.tsx`): Preview when it runs an
app, a terminal in its worktree, and a menu with the worktree path, Copy path, Expand, and its
services. Side by side, both headings are one row that sticks to the top of the chat for the whole
battle (`BattlePaneHeader` in `battle-view.tsx`), so the names stay in view over the answers' ends and
the review on their columns. The row is a child of the battle, not of the panes: a pane is only as
tall as its thread, so a heading inside it scrolled away before the review. Stacked panes keep their
own headings.

Review has two tabs: **Difference summary**, the generated comparison, and **Files changed**, each
changed file with what A and B did to it, its count as a badge. The two tabs share one width, so
the seam between them sits on the centre line over Tie instead of leaning toward the longer label,
and the selected label's heavier weight is reserved on both so switching tabs moves nothing. It appears when the first side has a result
(`battleReviewPhase` in `comparison-visibility.ts`), before an early choice, if that side changed
files; a finished side with no changes shows nothing until both are in, since both tabs would only
say "nothing yet" and the decision row already names the side still working. The summary tab says
the other side is working; Files changed shows the finished side against a hatched placeholder sized to
its diff, with no pair verdict yet. Only the finished side expands. The unfinished side stands in
as the frozen base, as in a stopped battle.
A side working again after a reply keeps its previous commit, so check its run state too.

Key comparison and file reads by their commits (`arenaDiffQueryKey`, `comparisonRevision`), and
partial review by its phase. Run completion precedes the new commit: keying by phase alone can
reuse a reply's old result, while treating a completed run without a commit as finished can briefly
hide review. Keep existing evidence visible until the new read arrives.

List every changed file in path order, with contents fetched only when its row opens
(`arena.turn.get_file_diff`). Capping the list can hide files changed only by B. Several rows can
stay open; open the first diverging file automatically and preserve that choice when the other
result arrives. After eight rows, use Show more while keeping open rows visible.

An open diff has no height cap and no scroll of its own: the chat is the one scroll, as on a code
review page. A capped box inside the chat made two scrolls to manage. Instead the open file's row
sticks under the pane headings while its diff is in view, and the diff's header with Expand and
Back sticks under the row (`sticky-top.ts`). Nothing between them and the chat may clip with
`overflow: hidden`, which stops sticking; use `clip`. Anything that changes the review's height
(a row, a tab, the layout, Expand and Back, unfolded lines, `Show full summary`) holds its place first
(`useHoldStreamPosition`): at the chat's end the chat follows its output, which now means the bottom
of a long diff. Review telemetry's scroll depth measures each open diff against the chat's height,
and counts only scrolls that follow the reader's input, since the chat also scrolls on its own. The
chat region turns selection off; the diff's code turns it back on without its line numbers. Side by
side, A's and B's lines alternate in the page, so a selection stays in one column: A until the
reader presses in B.

Open on Difference summary while a report is pending or available; otherwise open Files changed, as for
a stopped battle or a failed side. Read the turn's `comparisonState` before the comparison record
exists (`battleSummaryStatus`): the review keeps its initial tab, so relying on the record opens it
on Changes too soon. The review has no fold: it sits in the chat and scrolls past like the answers.
Changes retries a failed
read twice before offering manual retry. Summary generation retries transient network and service
failures for about a minute (`RETRY_DELAYS_MS` in `arena/comparison.ts`): a shared upstream pool can
refuse every utility model with 429 for that long. Permanent payment or credential failures remain
actionable. Retry summary claims the failed summary and marks the turn and its record `running`
before it answers (`claimComparisonRetry`): the app reads the record's state first, and a record left
`failed` kept the button up while every further press failed. A press that loses to a running retry
gets the current snapshot, not an error. A decision (vote, early pick, stop) closes the summary's
scope and the control plane answers later calls with 403, so the generator stops once the turn has a
resolution, and a decided turn's failed summary shows neither the error nor Retry summary. A summary
already on its way when the vote lands still shows.

Keep agent responses above review in the visual hierarchy. The review sits in the chat under the
answers, on their text edge, the same for a live battle (`ArenaLiveReview` in `battle-judging.tsx`)
as under Show battle. Do not pin it under the chat: a pinned review stayed in view over turns it did
not belong to, and the owner did not want it fixed while voting either. Only the decision row is
pinned, at the bottom of the window. A small segmented switch heads the review on the battle's
centre line, as Stop does, since it is about both answers (it falls back to the left rail when the
row cannot hold the diff layout toggle's width on both sides),
with no rule across both answers: underlined tabs over a full-width hairline read as a third
heading at the agents' rank. With no summary the switch holds Changes alone, so every review has
the same head. Do not mark the columns with A and B letters; the owner turned them down, and the
columns sit under their answers.

Everything about one side sits under that side, and only what is about both spans the columns. Each
column opens with a hairline. The summary's lead spans the columns, being about both; each row of
the differences table puts each side's value under that side's answer (`summary-columns.ts`), each
row one cell with the aspect above the value: beside it, a fixed label column left a narrow answer's
value a few words wide. A line the judge adds after the table spans the width again, muted. A report from before the brief has a
sentence per side in place of the lead, each under its side. The summary stacks A's part above B's
exactly when the answers stack, which it works out from its own width (`summaryColumnsStacked` in
`battle-layout.ts`); a shown battle wraps its answers on a different rule and sets its own
breakpoint. Changes heads each column
with that side's file count and total, then gives each file one row: what A did under A, what B did
under B, "unchanged" on the side that left it alone (`SplitChangesRow` in `changes-list.tsx`).
An opened file puts A's code in a box under A and B's in a box under B, across the same gutter, with
only each side's expand above it (`onColumns` in `base-relative-view.tsx`). The review's switch and
the diff layout toggle are the same control (`segmented-switch.tsx`).
Below the width at which the answers stack, a row keeps both counts on one line. When neither side
changed a file, the engine writes no summary (identical results skip it, `comparison.ts`), so the
review would be a lone Changes pill over "No changes" twice: it shows nothing at all
(`reviewHasNothingToShow` in `battle-review.tsx`). It waits the same way while one side works and the
other changed nothing. A summary that does exist beside no changes still shows, with each column's
"No changes" under its own answer; one sentence starting under A read as A's. The judge is asked for the brief's shape, but nothing enforces it, so a report that
does not parse as one shows whole, as compact Markdown with flat headings and paragraphs capped at
`proseMeasure`. The diff layout toggle uses the `xs` tier. [Design](design.md) owns the tokens and
control conventions.

The judge writes a brief (`arena/comparison.ts`): a lead of at most 25 words on the difference most
likely to change the vote, then a table of one to four differences.
About 4 in 10 voters open neither Changes nor a file before voting,
and the report it replaced opened on a recap of work both agents did, a median of 179 words, which
buried what decided the battle. The target is 60 to 85 words, capped at 95. In a blind grading of
15 battles, the length each needed ran from 40 to 85 words, a median of 70; the earlier target of
45 to 75 kept reports near 60 and left out differences the graders wanted. Do not add a closing
line about both results. Labelled `Both:`, it restated work both agents did, such as checks that
pass, in 13 of 30 replayed reports; labelled `Neither:`, 2 of the main model's 6 were false.
Do not add a row of
check results under the table; the owner
turned it down. A test, type check, lint or build appears only as one of the differences, when it
decides between the results. The judge gets each kind of check's last result as a computed fact
(`checkFacts` in `arena/comparison-activity.ts`), because most of its errors were about what the
agents ran. A command that runs several checks, such as `npm run lint && npm test`, has one output
and one exit code, so each check gets only its own part of them (`settle`): a lint failure must not
mark the tests it stopped before as failed. A check whose part cannot be found has an unclear
result, and one the chain never reached is left out. A missing program means the shell or
interpreter found no such program or script, not that a check reported a missing module. Whether
the code changed after the last check is one fact for the side, not one per kind, because a
composite command such as `pnpm verify` covers more kinds than it names. Show it whole unless it exceeds a screen of the card, when
`Show full summary` folds it (`VerdictFold` in `verdict-body.tsx`), in the column layout as in the
Markdown one; the columns once skipped the fold and a long report pushed the vote out of view.
The fold is cut where a row or block starts (`summary-fold.ts`): at a fixed height its line ran
through a row's text. A new layout marks its rows with `FOLD_ROW_DATASET`.
Like an open diff, the fold has no scroll of its own: the button opens the rest, and so does Tab
reaching a link past the cut. Unfolding scrolls the rest above the decision row and the composer,
which cover the chat's end, but keeps the cut in view. Do not trim the requested report to make it fit:
that spends latency on prose the voter must then unfold. Identical file results do not prove that
the text answers agree, though equal trees skip the report. A failed side also skips it and leaves
only Changes.

Each value about an agent's code links to the change it describes. After the table the judge writes
one `Where` line per such value, a file and one line copied from that agent's base patch; the engine
takes them off the report and keeps a link only when the line is one of that side's added or removed
lines (`linkReport` in `arena/comparison-links.ts`). Do not take a model's place on its word: the
patch is the only check that the file and line exist. Links count rows as `summary-columns.ts` does,
so a link names the row the app shows. Without a usable Where line, code the value quotes stands in
when one file of that side changed it, or several files the same line, which opens in the first;
spread over files otherwise, the lines that name the row's aspect decide. Quoted plain words count
only inside a string, since a comment can say them too. A named file must hold the code unless
another file holds it as a whole line: a bare name could be anywhere. Never link an import, which
opens the top of a file and shows nothing. In a replay of 15 battles, none of the links that landed
on an import was right. In the same replay the main model linked 34 of 41 rows, and a blind check
put 43 of its 51 links on the change their value describes; most of the rest opened the right change
on a less telling line, such as the first line of the block.

A value about code its agent kept where the other changed it, such as "Kept amber `#e8944a`" or a
"no change" beside that change, gets a `Kept` line in place of `Where`, naming the line the other
side's patch removes. Its link opens that line, which the agent's column shows unchanged beside the
change. Without this, a battle where one side changed a palette and the other kept it linked only
the first side. Only the marker makes a kept link, never the value's words: the report is in the
user's language, and in the replay the judge placed a value about an agent's own rewrite on a line
that agent kept, which shows none of it. Both markers stay English in every language. A Kept line
links only to a line its side kept: in the replay, DeepSeek also wrote Kept on lines either side
added. A file missing from a cut-short patch may have changed past the cut, so it has no kept lines.

A linked value ends with a file-diff icon. It opens Files changed on that file and highlights the
linked line alone on that side, across its row, as GitHub highlights a linked line
(`summary-link.ts`). It brings the line a third of the way down the chat unless the line already
shows in the top two thirds: the pinned decision row covers the chat's bottom. Marking the run of
changed lines around the line made two values about one block mark the same block, and a bar alone
did not show over an addition's tint. The highlight is gray, since accent is for the one call to
action and A and B colours never colour code: GitHub's yellow would read as B's amber. A link to a
file Files changed does not list shows no icon. Picking a tab ends the link, so coming back to Files
changed neither scrolls nor marks again.

On the first turn the judge also returns a `Title:` line, which the engine removes from the report.
A new chat shows its prompt's first line until that title arrives; any other workspace name stays
(`arena-workspace-auto-name.ts`). Equal trees or a failed side request only the title. An early
pick, a stop or a battle that never started has no comparison, and later turns ask for no title, so
the daemon names that chat from its first prompt on the metadata route, as Battle off does (see
[Blinding](#blinding)). A failed title request leaves the prompt's first line. Never start a coding
agent to name a chat: it uses the full agent setup for a metadata task.

Git's `merge-tree --write-tree` compares A and B over the frozen base with
`merge.conflictStyle=zdiff3` (`compare` in `arena/git.ts`). `diverging` means a real merge conflict;
`compatible` means both touched the file in different places. Review each side against the frozen
original with corresponding regions aligned. Wrap long lines in both layouts so narrow panes
keep the full change readable; side-by-side rows stay level across A and B. Keep every change
visible, shared additions and removals included, even when the results match. Fold only context
neither side changed. Shared changes keep their screen-reader labels without a separate `Both`
column.

The comparison has two layouts, **Side by side** and **One column**, shared by the active card and
archived battles (`inline-file-diff.tsx`). In one column, show A and then B for each region so an
extra change stays near the other contestant's corresponding code. Width chooses the layout until
the reader does; the choice holds for the chat. **Expand** shows one contestant's changes from the
original at the full width of the card. It is the same icon-only action as the pane header's, so
the diff and the panes share one affordance; in the one-column layout the two icons carry their
side's colour, since no heading sits beside them. **Back to comparison**, the matching icon or
Escape, restores the reading position and keyboard focus. Keep this inspection inside the
conversation; it is separate from the panes' expand control. [Design](design.md) owns the diff's
colour and control conventions.

Keep alignment bounded. Try the ordered sparse matcher after the matrix budget, including when
aligning additions at the same original position. If both budgets are exhausted, show a bounded
replacement from the original with a notice. Do not infer shared edits from text found elsewhere
in the file. An unknown payload is not an empty version: distinguish an absent file from content
the daemon did not send. Retained windows must remain separated and missing changes must be named.
If their correspondence cannot be recovered, say that the comparison is unavailable.

Git's merge remains the source of the per-file statuses. `divergence` is part of every comparison:
equal trees merge to either tree, and a merge-tree failure fails the comparison like any other git
failure. merge-tree writes its trees and blobs into the canonical repository as unreachable
objects; the same inputs give the same OIDs, and gc prunes them.

Bound comparison work across review requests and end-of-battle utilities; both share the
runtime with contestants. A deadline or metadata limit must fail the comparison instead of
presenting partial evidence as a complete result.

While the contestants work, each pane reads its thread with inline activity groups, controlled by
`toolCallDetailLevel`. Once a contestant finishes, fold the work before its final text into one
collapsed row, such as **Read 1 file · Ran 1 command**, so the pane ends on the answer being judged.
Some models write the full answer, run one more check and sign off with a short line. When the
final text is that kind of closing line after a much longer text with little work between them,
the longer text is the answer and the fold stops above it (`answerSegmentIndex`).
Opening the row restores the updates and work; questions and subagents keep their own rows in place.
Follow-ups keep completed exchanges folded. Replies share the chat's Markdown renderer, including
local images and file links. After a vote, the applied side reads those files from the chat's
workspace; a removed side cannot read its old worktree. Images larger than 25 MiB show as
unavailable so a reply cannot pull an unbounded file into the window. The battle is one card
(`packages/app/src/arena/battle-view.tsx`). The chat's reading-width preference controls collapsed
summaries. An expanded battle keeps its own width limit, twice the default reading column, and runs
edge to edge below that limit. On wider panels it is a bordered, rounded card centered at that
width. Everything in the battle shares the card's width — the two threads and the Changes
review — so the page has two widths: the chat's reading column for the prompt and the
composer, and the card for the battle. Inside the card, sections separate with
one top border each, the way rows in a settings card do, and text starts on one rail. A and B each
occupy half the card, split by a divider; below 520px of available card width, they stack.
A pane grows with its thread, from no minimum up to a maximum height (55% of the window, at least 360px), and then
scrolls internally, running or finished. A fixed height while a side ran left a short answer above
an empty box, and the two panes share a row, so the finished side was stretched to the running
side's height too. Scrolling away pauses following; reaching the bottom or choosing
Jump to latest resumes it. Opening or closing activity also pauses following in the pane and holds
the row's position in the chat (`agent-stream/hold-position.ts`), keeping it under the pointer as
the pane grows or shrinks. A reply to the battle brings the panes it went to into view, on send and
again when those runs finish, and never sends the chat to its end: the reply shows in the threads,
and the chat ends on the review below them. Scrolling the chat or choosing Jump to latest after the
send cancels the return, and a vote while the panes are still in view goes back to the chat's end.
Each agent header has an
expand button beside its worktree control to give that thread the full card width; restore returns
to the split. Both are
pane chrome at the ghost `xs` tier, borderless and the same height. Headings have no status
indicators; the status text below each heading reports progress. In the thread, the work summary
rows (`Read 3 files · Ran 4 commands`) match the 14px prose they follow and hug their icon, so a
muted summary never outranks the text. A work row sits as far below its text as the next text
sits below the row, measured between glyphs (13.5px in the pane); with nothing between them it read
as glued to the text. One tool is a row of its own, opening onto its output; only two or more make
a group, drawn with the stack icon. Changing the view keeps both panes mounted, preserving reading position and permission UI. Keep
the active battle open and its threads height-limited so the prompt and composer remain
reachable. The card has no link back to the history: the conversation is right above it.

Hosted pre-vote replies have two seven-day allowances across the account’s battles: one for replies
to A or B alone, and a larger one for replies to both, which keep the battle a comparison. Each
reply's model calls carry `x-arena-follow-up-target` (`one` or `both`) so the control plane charges
the right one; older desktops send no target and count as `one`. Each allowance refuses only its own
target: the turn keeps the refused target in `followUpTargetLimit`, its segments in the target control
go disabled, and the notice names the target that still takes replies. Once both are refused the turn
gets `spendingLimit` and every reply waits for the vote. Each battle also has its own limit on
pre-vote follow-up spend. Both contestants can finish or retry their opening answers even when
follow-ups require a vote.
When either limit is reached, keep the notice below the answers. Checking the allowance when voting
opens, or reopening a finished battle, shows only this notice. Show the dialog when the user tries
to send a blocked reply, or once voting opens if the allowance cut off a reply they sent here. An immediate refusal keeps the reply in the composer. If the selected
contestant accepted several replies before the allowance cut it off, restore its unanswered replies
in order after voting. Keep tool work and its prompt in the chat. If the composer already holds a
newer draft, wait until it is free, even if sending that draft starts another battle.

The composer stays available while a running or completed contestant can accept a reply, the vote
included: the decision floats above it rather than replacing it. Putting it away behind an Ask a
follow-up button at the vote hid the way to reply to a contestant before choosing. Who it
goes to is a `Both | Agent A | Agent B` segmented control (`Both | A | B` on a compact composer)
at the composer's leading edge (`reply-target-control.tsx`), replacing the disabled Battle
toggle during an active battle, so the target is visible before typing rather than hidden in
a menu by the send button. Both is the default and the common case; A and B take their side's
tint, the colour of that pane's Choose button. A side that cannot take a message right now is a
disabled segment, not a missing one. Both stays enabled while both runs can take a message,
including when one has finished and the other still works: the engine resumes the finished side
and steers the working one with the same message, so Both is not cleared each time one contestant
finishes first. Keep the selection per turn in `reply-target-store.ts`, including across chat
navigation and app restarts: a retained draft must not silently acquire a different recipient.
The placeholder names the target
and the verb (`Steer Agent A`, `Ask both a follow-up before choosing`) and the send button carries
the verb. If the selected target stops being valid, keep the draft, clear the selection, and
require another pick instead of rerouting it. If a reply fails, restore the draft and show its
error once in the composer. A steer can be refused just as the last side finishes. Keep the
error visible in the decision bar until the composer returns for the vote. Reserve the battle's
"Battle action failed" banner for other actions. Prompts and replies carry attachments (see
**Attachments** under [A turn](#a-turn)). While a battle is unresolved, send saved inline review
comments through the composer chip and its Both, A and B targets. Changes offers no direct
Send feedback action until resolution: a canonical chat send cannot reach the contestants.
Comments added while a send is pending stay as drafts for the next message. Steering waits for
the current tool call or response to finish, so until the next model request includes a message,
show it as queued at the end of that contestant's thread, never as sent: a one-line bubble, a line
naming its images and files, and under the queue one muted line with what it waits for
(`Sends when the current command finishes`) and **Send now**. An open question is the running tool,
and it finishes only when answered, so its line reads `Sends after you answer the question`. A
dismissed question ends the prompt the way an answer does, and the side then answers the waiting
message rather than filing it unanswered. A file's contents never show in the queue. Each queued message has its own delete, always visible because a hover-only one went
unnoticed; it removes that message without interrupting the current work. **Send now** interrupts
the running work and resumes the stored messages; unlike Stop, it must not submit them again or
finish the contestant's battle run. Paseo's ordinary queue waits for an entire run, so the battle
owns delivery. OpenCode 2 keeps a queued steer in the session inbox, not the transcript, until a step
boundary delivers it under the same ID, so the run's thread, delete, and Send now read both
(`steerTranscript` in `arena/service.ts`). The app shows as queued only the IDs the run's
`queuedMessageIDs` names, read from that inbox. Do not infer delivery from the thread: no answer names
a delivered steer until the model streams its first event, and a queue read that way offered a delete
that could only fail. The stream sends the thread as live changes and the rest of the run as
controls-only reads, so those reads carry the list too. Delete cancels its messages together and
fails, cancelling none, once one was delivered; that refusal carries `arena_steer_delivered`, and the
app shows no error because the message is about to appear in the thread. Core stamps a delivered steer with the delivery time; the thread and
the daemon's chat timeline (`opencode/v2/timeline.ts`) show the send time (`ARENA_SENT_AT`), which
`lastTurnStart` also needs to tell a steer from a new prompt.
A steer can arrive as a side's answer ends, after the runner's last boundary check. The side's
prompt fiber closes its turn under a per-run gate only when no steer waits and no runner works, and
otherwise answers it first; a steer is admitted under the same gate and refused once the side is
closing. The refusal carries the code `arena_side_closing` through the daemon, and the app words it
(`arena/steer-refusal.ts`) and keeps the draft. A steer still queued when Stop or an early choice cuts the run off
is delivered as an unanswered message so the thread and a kept side's history agree. So is one
queued behind a step that fails without a retry: Core starts a new execution for queued input as
soon as the failed drain ends, before the side's prompt returns, so the side's failure handler
(`runtime.ts` `onRunFailure`) closes the side and delivers the queue first. The final retry decision
in `engine-runtime/plugin.ts` runs it; Retry then answers the steer from the thread. Some failures never
reach the retry decision: an exhausted retry schedule, or a summary cut off at its output limit. They
leave the queue to Core, which starts the next run with it, and that run decides how the side did (see
"The session's latest run decides" below).
An engine restart leaves it in the inbox: the interrupted run's archive shows it, and Retry delivers it.
The toolbar stays on one row.
When its own available width is narrow, shorten the target labels, show tool permissions as a
status icon, and use the send arrow; retain the target-specific placeholder and accessible labels. Tool permissions use a quiet
status menu: `Auto Accept` or `Ask before tools`. The choice applies to the chat, or to both
contestants during a battle, and becomes the default for new chats; other chats keep their own. The
carry-over is intended, so the menu says so. Its descriptions also explain that enabling Auto
Accept accepts pending requests; explicit deny rules still apply. If an answer loses its connection
or acknowledgement, answer the same card again without reloading. Retrying an accepted answer
must not grant or run the tool twice.

`Ask before tools` does not ask about work inside the project: OpenCode's agents allow it. It asks when
a tool leaves the project through `external_directory`. OpenCode documents ask as its default, but
its upstream rules allow it. Agent Duel restores the documented default in
`schema/src/agent.ts` and the built-in agent rules (`arena/engine-runtime/outside-project.ts`). Keep
this rule on the agent so existing chats, subagents, and agents defined in user config all get it.
A user's configured rule and a contestant's sandbox come later and win. Directories the agent's own
work fills never ask: long tool output, background command output, plans, skills, and uploads.

OpenCode's shell tool checks only `cd` and its working directory, so the plugin
checks the shell call outside a battle. Literal writes outside the project ask through command
wrappers and symlinks too, including files that do not exist yet. After a conditional directory
change, a write asks if any possible location puts it outside the project. Ordinary project writes
stay quiet. The short reader list is unchanged. Temp never asks: `/tmp`, `/var/tmp`, and the system
temp directory are allowed, including their real paths.

Inline shell commands such as `sh -c` are checked; inline interpreter text can still produce a
false card. See [Gotchas](#gotchas) for paths the scan misses. Ask mode does not confine arbitrary
code. Asking for every shell command would also ask about work inside the project.

Always allow cannot save a glob in a directory path, the root, home, or a directory above home,
including aliases through symlinks or case (`tooWideToSave` in `core/src/permission.ts`, an Agent Duel
edit to vendored core). Unresolved paths that look that wide are refused too. A card with nothing
savable offers only Allow once and Deny. One false match must not end every later ask for the project.

The vote lives in a centered sticky pill above the composer: `Choose A`, `Tie`, and `Choose B`.
They are one control (`ArenaChoiceGroup`): the sides' solid buttons at its ends and `Tie` a plain
label between them, because as three separate buttons Tie read as a third answer. Anchor it over the transcript above the composer, with a gray surface inside the pill and a
transparent, click-through area around it. It stays reachable while reviewing either thread or
the diff. A stopped battle uses the same pill for `Choose A`, `Discard`, and `Choose B` (`Accept A`
for a side that failed, as at the vote); an early
choice while the battle runs sits there too. While neither result is selectable, show one `Stop`
button. When one result becomes selectable, the row becomes the same gray pill as the vote, with
`Stop` in the middle and each side's place holding what applies to it: `Choose A early` or
`Choose B early` on the finished side, and the working side's status (`Agent A is still working`,
with its colour dot) on the other, as the pill's quiet part, where `Tie` sits at the vote. A working
side stopped for a question or permission says so there instead, and pressing it brings that pane's
question into view, both in its thread and in the chat. The
running row and the vote then read as one control in two states. In every such pill both sides
share a width, the wider side's (`ArenaBalancedChoiceGroup`), so its middle, `Stop`, then `Tie`,
then `Tie` with the models' names around it, sits at the exact centre and never moves. A hint line above the buttons
left the status unattached to either side, and a separate status chip looked like neither a button
nor part of the row. The answers scroll behind the pill, so everything in it is opaque. While both
run, keep `Stop` alone; there is nothing to put on either side. At the vote the pill reads `Choose A`, `Tie`, `Choose B`.
Once a choice is made, the pill stays on the decision just made with the revealed models in place
of `Choose A` and `Choose B`, each with its logo, the one taken filled in its side's colour with a
check (`ArenaPastDecision` with `identities`). A side not taken keeps a plain gray fill, here and
in Show battle's footer: left blank beside the filled one, the pill read as a toggle's state, an
input still to set, rather than a result. The held pill opens as the vote's buttons, still dimmed
from sending, and turns into the decision: each side's label gives way to its model while the side
not taken fades to its gray. An instant switch read as a flicker, and the vote's buttons blinking
out between the two read as one too. It holds while the result is applied and for at least
five seconds (`ARENA_DECIDED_HOLD_MS`): the vote is when the models are revealed, and the pill is
where the eye already is, while the battle folds into the chat around it. Only a decision seen
being made holds; a chat opened on a decided battle shows none.
`Tie` shows only when both results can be chosen. A failed side shows `Accept B` in its Choose's
place when its result was saved, and nothing when it was not. Discard is not one of the vote's
choices: two results that can be chosen get a vote, so it shows only after a failure, as an
outline `Discard battle` button at the end of the line above the pill that names the failure. So one failed side
reads `Choose A`, `Accept B` under `Agent B failed · choosing either won't count as a vote ·
Discard battle`, and two read `Accept A`, `Accept B` under `Both agents failed · accepting either won't
count as a vote · Discard battle`. With no saved result the line falls back to `Agent B failed ·
choosing A won't count as a vote`, or `Both agents failed · retry or discard` and `Both agents
failed`; with neither side to take, the pill is hidden and the line's `Discard battle` is the only choice. When a failed side
can go on, **Retry** sits before `Discard battle` on that line ([States and failure](#states-and-failure)). The resolved battle's
header says `Vote not counted`, and names an accepted side `(failed, accepted)`. Accept confirms first, because the work can be partial. Choosing early stops the other side, so it confirms first. The confirmation belongs to that turn's
running state; close it when the turn changes so it cannot cover the normal vote. Discarding a battle also requires
confirmation, which offers an optional reason (`Both wrong`, `Changed my mind`, `Other`). Action failures remain on the battle until another attempt; the normal
action controls provide the retry so a destructive operation is never retried automatically.
`Choose A` and `Choose B` carry their side's colour as a tint, the blue and amber of the diff's
column headings, so the vote reads as picking that column; two choices of equal weight mean
neither can be the accent. `Tie` and `Discard` stay plain. While the battle runs, `Stop` and the
early pick share one neutral outline, and the early pick takes its side's tint only on hover. An
uneven pair, one filled or brighter, read as a switch already set to that side, since the reply
target fills its selected segment with the same tint, and voters felt pushed to take it before
the other side finished. Transitional and recovery
states use the **decision bar** (`packages/app/src/arena/decision-bar.tsx`) in the composer's
slot, except setup and application progress, which stay in the conversation.

Keep identities hidden until resolution so the vote judges the output. Tool-call ID shapes can
reveal a model too; [Blinding](#blinding) covers each boundary.

Product decisions that are settled, so they do not get relitigated per feature:

- The pool is fixed and small. Choosing models per battle is not a goal.
- Both results are kept until the vote; nothing is auto-selected.
- A vote is final. There is no rematch on the same prompt. Discarding both sides ends the battle
  the same way; the voter sends a new prompt.
- The loser's files remain on a Git ref. The UI offers no action to restore them; archived threads
  remain readable.
- Contestant text stays prominent. The newest activity block shows its latest tool or reasoning,
  even after it finishes. An older unfinished task must not replace newer activity. Animate only
  the displayed activity while it is running. Show thinking when the next model request has started
  without content. Once newer conversation content puts a block into history, show its aggregate
  work summary without animation. Tool details remain available by expanding either row. A row
  never shows a daemon, temp or worktree path; the full command stays one level down.
  Thinking content stays hidden, including inside expanded activity and subagent rows.
  Give each subagent a static, named, expandable heading with its latest activity on an indented
  line beneath it. Animate only the activity text. When the subagent ends, replace that activity
  with its final status on the same indented line, even while its parent or siblings keep working.
  A background launch acknowledgement does not mean the child has finished. Keep its transcript inside that group so
  concurrent agents cannot replace each other's current tool.
  Use the activity row for thinking and the pane heading for elapsed time, without a second
  thinking control or timer below the transcript. That time is time worked: the clock holds while
  the side shows **Waiting for your answer** or **Waiting for permission**, and the applied turn's
  **Worked for** and the battle summary leave those waits out too. Core keeps no time for a pending
  question or permission, so the engine records when each is asked and settled (`userWaits` on the
  run). Core withdraws an interrupted permission without an event, so Send now and the end of the run
  settle whatever is still open.
  A sleep of the machine is left out too, in the live clock and the settled duration. The engine
  notices one by the gap it leaves between two reads of the wall clock and records it on every
  pending run (`sleeps`, `arena/sleep-watch.ts`). It cannot compare that clock with the monotonic one,
  which counts the sleep on Windows. With the lid closed macOS wakes every few minutes for up to 46
  seconds; a wake under a minute between two sleeps of a run counts as part of the sleep. A sleep while the
  engine is not running is not recorded, and a battle resumed after a restart counts the whole time the
  engine was gone.
  The app leaves a sleep out of the live clock before the engine's record arrives, about a second
  after waking, and that record then replaces its own timing (`arenaRunSleptMs`). The desktop's main
  process records each suspend and resume from Electron's `powerMonitor` for as long as the app runs,
  so a reload or a sleep with no battle open keeps them (`packages/desktop/src/system/sleeps.ts`). The
  renderer also checks whether the wall clock moved further than the monotonic one, while a running
  battle's heading is mounted. That check is the only one in the browser harness, and it misses every
  sleep on Windows. A sleep both see counts once, as `powerMonitor` reported it.
- A battle chat reads the way its panes do, so a winner's transcript keeps its shape after the
  vote, and so does every later turn of that chat, single-agent ones included. Work before a
  turn's first text sits beneath it (`orderArenaChat`, `projectArenaActivitySegments`), unless that
  text is the last thing the turn shows: a final answer is never followed by the work that led to
  it, which users read as a stray `Reasoned` after the answer. For the same reason, once a turn or
  run has ended, reasoning written after its last text with nothing after it (some providers send
  it after the answer) moves above that text; while it runs, it stays where it came, since the
  text may not be the last yet. Reasoning joins the work it leads into
  instead of standing as its own row; and a subagent is a row of its own, a heading with its status
  beneath, that opens its transcript in place, inline at full height as in the pane (`ArenaChatSubagent`). Rows carry the pane's words
  (`arenaChatWorkLabel`, `Reasoned`) and its proportions at the chat's 16px: rows take the prose's
  size, their icons too (`labelSizedIcon`), and sit flush, so one rhythm runs down the turn
  (`getArenaGapBetweenStreamItems`): a work row sits evenly between the text that led into it and
  the next text, and every other block starts one gap down. Measure a change against the pane; every gap between blocks there is
  the same. Task checklists stay inline, where they were written. Other providers' chats keep
  Paseo's order and spacing.
- Show automatic context compaction as an inline status, including inside subagents. Keep its
  internal summary and synthetic continuation prompt out of the conversation; they are not
  messages from the voter. Resume the contestant's visible work after the status.
- Questions stay in the conversation after submission, with each answer beneath its prompt.
  Keep the exchange outside folded activity and between the work before and after it, including
  in archived battles and the applied winner's conversation. Interrupted questions remain visible
  as unanswered.
- An open question or permission stands out by depth, not colour: its card is raised like the
  composer, the thread before it fades until the pointer is on it, and the waiting status reads at
  full strength (`packages/app/src/arena/waiting-card.tsx`). Blue, amber, green, red and violet each
  name something in a battle already; an amber card read as Agent B's. The sidebar dot stays amber,
  since there it means waiting in every row.
- Battle notifications are for a voter who is elsewhere. Announce each completed agent, the pair
  once its summary settles, and an agent each time it stops for a question or permission, since it
  does nothing until answered. Requests open at the same time are one stop. Desktop notification
  settings let the voter disable each category independently; sound has its own setting. Sidebar and Dock readiness do not wait for
  the summary or depend on these preferences. Watching that chat suppresses the alerts.
- Focusing an app window clears Dock attention. Keep the sidebar's pending decision until the
  vote, and show the last known decision when disconnected rather than treating it as complete.
- Task checklists belong to one contestant in one battle. Keep their updates in that contestant's
  activity and pin their latest progress below its scrolling transcript while it runs. When the
  run ends, keep the final checklist at the end of its transcript. A finished or stopped run can leave tasks
  unfinished; preserve that record without presenting it as ongoing work or carrying it into the
  composer's next turn.

Follow [the agent guide](../CLAUDE.md#critical-rules) for the boundary on inherited Paseo changes.

## The canonical spine and contestant environments

A workspace maps to one arena **chat**, which owns three things that move together: the developer's
canonical Git checkout and ref, a canonical OpenCode session, and a hash of that session's
transcript. Every battle starts from that spine and exactly one contestant is applied back to it.
Forking a chat clones that canonical OpenCode session through the selected provider message. A
same-worktree fork creates another workspace in the source chat's project, backed by the current
`cwd`, including when that directory is a worktree. A new-worktree fork atomically creates a
branch-off worktree and workspace. Both open the forked chat directly. The copied messages
remain native transcript history; they are not flattened into the first battle prompt.
The copy gives every message a new ID, while the battles that wrote them stay recorded in
the source chat, so the fork records where it came from: the source session and each copied
message's new ID (`ForkLineageDocument`, written by the fork route through `recordFork`). A chat's
history then starts with the decided battles it copied, moved onto its own message IDs
(`inheritTurns` in `arena/fork-lineage.ts`), through forks of forks; without that the fork showed
every copied battle answer as the plain agent's. Show battle on a copied battle opens the source
chat's battle. A fork made before lineage was recorded has none and stays that way.
Core names each copy `<fork message ID>_<seq>`, in forked chats and in contestant forks alike, so
copies stop sorting as strings past the tenth (`…_13` before `…_9`). Order copies by transcript
position, or in the app by `compareMessageIds` (`packages/app/src/arena/message-order.ts`); a string
comparison let a fork count the turn after an inherited battle, such as a conflict-resolving agent,
as part of that battle.
A battle needs Git 2.39 or newer, and a send refuses an older or missing Git with the command that
fixes it (`requireBattleGit` in `arena/git.ts`). Many Macs still run Apple's Git 2.39 from older
Command Line Tools, so the engine's merges pick their base by parenting wrapper commits on it rather
than with `merge-tree --merge-base`, which needs 2.40. Raise that floor before using a newer Git
option.
A battle needs a `HEAD` to freeze and cut contestant worktrees from, even before any files exist.
New directory creates the repository with an empty first commit before registering the project. For
an existing folder with no Git or no commit, a battle send asks first ("Agent Duel needs a commit")
and then adds the same empty commit; the folder's files and staged changes stay uncommitted, and
contestants still see them through the frozen base. The commit uses the user's `user.name` and
`user.email` when both are set, else `Agent Duel <agent-duel@localhost>`; a new repository takes
`init.defaultBranch`, else `main`. It is made with plumbing and hooks pointed away, so signing,
hooks, and the index cannot block or change it (`packages/server/src/server/project-git-service.ts`).
A folder counts as having no Git only when Git says "not a git repository" (asked in English) and
the folder's own `.git`, if any, is empty. A broken `.git` gets that same message and may still hold
history, which the bootstrap's rollback would delete. A folder the daemon can't read (macOS privacy
settings on Desktop, Documents and Downloads) fails the check with how to allow it, and any other
Git error, such as a repository Git refuses to open (another user's, an unknown extension) or a
folder inside one, fails it with Git's own message.
OpenCode caches each directory's project as Git or not for the life of its server, so the daemon
reloads that directory's OpenCode instance after the commit, and `Worktree` reloads a cached non-Git
location once when Git appears later (for example from a terminal or single-agent chat); without
that, a folder opened before Git existed refuses battles with `WorktreeNotGitError`.
The checkout is the one the workspace was created in. The new-workspace screen's Isolation control
decides which: Local runs in the source checkout, switched to the picked branch, and New worktree
cuts a worktree at the picked ref with a detached HEAD, seeded with the checkout's ignored content
the way a contestant is. That worktree lives at `<project>/.agent-duel/worktrees/<id>`, in the same
excluded directory as the contestants, so deleting the project deletes everything it produced.
No branch is created or checked out, so the ref can already be checked out elsewhere; "Create branch
here" in the workspace menu gives the worktree a branch once its work is worth keeping.

The trunk branch follows the developer. Between turns they can rename it or cut a new branch at the
same commit, so a ready chat re-reads the branch on every canonical inspection rather than keeping
the name it was attached with. A head that moved is a different checkout than the chat's history was
built on; only turn completion and the blocked-checkout restore record that. So when another chat's
vote moves the shared checkout to a new branch and commit, this chat's branch answer keeps
disagreeing with its record, and the stream poll runs the full inspection once per new answer, not
every second. Unarchive is the exception: it records the name git answers with even when the head moved,
because Restore files can bring the worktree back detached or on a branch that moved meanwhile, and
the header would otherwise keep naming the old branch.

Chats in the same checkout share its index, so a read must never take `index.lock`: the
lock it holds is the one another chat's vote or prompt needs at that moment. `--no-optional-locks`
covers `status` and `diff`, but `write-tree` always locks the index, so the checkout's index tree is
read from a copy of the index file (`readIndexTree` in `arena/git.ts`).

Contestant worktrees are kept between turns. A chat owns a small pool of **slots** under
`.agent-duel/worktrees/<chat>/`: a linked worktree plus the bare host repository it is registered in
(`<dir>.git`). In steady state the pool holds three: the next turn's pair and the retained winner.
A kept slot keeps its files, so preparing the next turn rewrites only what differs from the new
frozen base. The pool is read from disk, not stored: a slot belongs to a run until
`worktreeRemovedAt` or to the chat's current warm pair; otherwise it is free. Only Arena's own worktrees are slots: a `.git` link into the host beside it, whose entry
names the directory back (`isPoolWorktree`). Every contestant sees the pool as `..`, and an agent's
`git worktree add ../x` also leaves a directory with a `.git` link there, one into the contestant's
host. Taken for a slot, it stayed as the pool's spare and every later contestant could read it. So
anything else in the pool goes to the trash, when a pair is prepared after a vote and again before
a turn's contestants start (`sweepSlotPool`), since a retained winner answering a follow-up can
leave one after the pair was prepared.

A slot loads its checkout's OpenCode config, never its own or the pool's (`slots` in
`routeOptions`, `opencode/src/server/server.ts`). A contestant can write an `opencode.json` or a
`.opencode/plugin` into its worktree, and the engine would load it mid-battle and run the plugin in
its own process. Both sides load the same config. The user's own OpenCode config never reaches the
engine; the daemon imports what a battle can use from it
([imported plugins](agent-plugins.md#what-gets-imported)).

On macOS, Arena and the daemon set the `com.apple.fileprovider.ignore#P` extended attribute on
`.agent-duel` whenever they create or reuse it, so iCloud Drive and other File Provider sync clients
skip the pool. Synced, the pool's renamed slots and re-cloned ignored files came back as numbered
conflict copies (`.env 2`, `generation-2-a 2.git`), and the provider removed objects from a host
under a running contestant. Ignore rules can miss numbered copies, including `.env 2.save` when
only `.env` is ignored. Keep these copies out of snapshots and contestant worktrees when an ignored
original beside them has the same bytes (`excludeSyncConflictCopies` in `arena/git.ts`); otherwise
`add -A` would carry the secret into a result and on into the checkout. A nested directory left
with only its ignored original still prepares; it needs no public placeholder file. Already tracked
files with similar names stay part of the battle.

Windows has no such attribute. OneDrive syncs a project in Desktop or Documents, often without the
user knowing, since Windows backup moves both into it. Every battle then writes and deletes
thousands of synced files: git fails with EBUSY and EPERM, saves take minutes, and OneDrive asks
about mass deletes. So the app warns instead, in a sidebar callout while such a project is on
screen, asking the user to move it (`packages/app/src/arena/cloud-sync-callout.tsx`). "Continue
anyway" hides it for that project. The engine asks `CfGetSyncRootInfoByPath` through `bun:ffi`
(`util/cloud-sync-root.ts`), which covers every OneDrive account, SharePoint library and other
Cloud Files client; a failed call shows nothing. The engine starts only once the user signs in or
adds a key, so until then the app gets an error and asks again the next time the project is on
screen. The card tells the user to quit Agent Duel before moving: on Windows the daemon holds every
registered project folder open, so moving one while the app runs fails with "access denied" and
can leave a half-copied folder behind. Moving `.agent-duel` out of the project instead was tried
and dropped: a state folder whose place depends on the project changes how contestants
reach the main repository, outlives a deleted project, can fill C:, and needs a migration with many
edge cases. Moving the project also stops its own `.git` from syncing.

A slot serves one generation at a time, at that generation's path, `generation-<n>-<side>`. `n`
counts from 1 so the directory reads as the turn number the UI shows; turn indices stay 0-based in
the documents and on the wire. Taking a free slot for the next turn renames it to the new path, so
everything keyed by directory (the OpenCode instance, preview routes and port banks, the service
owner token, terminals) sees a new directory, and a path printed in an older transcript does not
lead to the next contestant's tree. A rename keeps every file's inode, so the index the slot keeps
stays stat-clean.

Taking a slot (`Worktree.adopt`) builds a fresh host for it: a copy-on-write clone of the checkout's
git directory without Arena's private refs (`refs/battles/`, `refs/heads/agent-duel/`,
`refs/agent-duel/`), with the slot's index moved in. Volume clone and hardlink support are cached per
device (`util/copy-tree.ts`), so volumes without copy-on-write (`ext4`, `NTFS`) skip `cp --reflink`
probes. There the host hardlinks immutable pack and loose files under `objects/` (skipping locks and
`tmp_*` files) and copies the rest of `.git`, sharing existing object bytes without `alternates`. The
host uses the developer's exact branch name,
or a detached `HEAD` when the developer is detached. The fresh host is what keeps config, hooks,
refs, reflogs and stash equal to the checkout's, whatever a previous contestant did to its
repository. During a battle, `origin` keeps its fetch URL but gets a disabled push URL in each
contestant host. Fetch still works. Both vote buttons stay neutral. Once the vote is recorded
and the winner is applied locally, a dialog appears if that contestant tried to push its
committed tip to one or more named branches. A tie applies Agent A’s work and offers Agent A’s
requested actions under the same conditions. The dialog shows the commit, the push destinations,
and the head and base branches of any requested PR. It survives a reload. If applying the winner changes its commit, there is no publish offer.
Run the listed actions together or cancel. Cancel dismisses the dialog and preserves the vote. A multi-branch push is atomic so a rejection
on one branch leaves the others untouched. A supported `gh pr create` attempt appears after the pushes when its head is one of the requested destinations.
Only publication from the developer checkout can push the verified winning SHA. A failed push
leaves the commit local. A PR failure after a successful push can be retried without pushing again.

Arena shows a separate note below each contestant’s answer when it blocks a push or PR.
The winner keeps its full answer in chat. The note lives outside the conversation transcript.
A contestant that only attempted a push proposes only that push. A PR attempt alone, a dry run,
a losing contestant’s push, or an early pick does not open the dialog. The origin and CLI
guards cover normal Git workflows; contestant processes still have network access.

Adopt never follows the slot's `.git` link to find the old host, since a contestant can
rewrite it. The copy still holds every object the checkout has, including earlier turns' losing
results and other chats' results: dropping the refs hides them from `git log --all`, not from `git
cat-file --batch-all-objects`. None of them is the other side of the battle the host serves, which
is what a host must never reach. So do not point a host at the checkout's objects through
`alternates`: a side's result is imported into the checkout while the other side still runs, and
`git fsck` in the other side would show it.

The import must leave out the files the checkout already has (`snapshotFetch` in `arena/git.ts`). Git
skips the files of a commit both repositories hold only when a commit being sent has it as a parent,
and no result descends from the snapshot of the developer's uncommitted files. Without the extra
commits that function asks for, a project with nothing committed is sent back whole on every save.

The slot's files are then brought to the frozen base and checked (`syncContestantState` and
`verifyContestantState` in `arena/git.ts`): HEAD and branch identity, index flags (a leftover
skip-worktree or assume-unchanged bit hides a missing file from every other check), index tree,
working tree, exact name case (APFS ignores case, git's index does not), no nested `.git`, one
registered worktree, no private refs. The kept index is trusted only for files whose stat still
matches what the last sync recorded; any other entry loses its stat data first, so git rewrites the
file instead of vouching for bytes a previous contestant left under different checkout rules. Ignored content is re-synced per root (`planIgnoredResync`,
`arena/copy-snapshot.ts`). A root is kept only when neither the checkout's copy nor the slot's
changed since it was cloned: an unchanged root identity on both sides, and an unbroken filesystem
watch on both sides (`arena/environment-watch.ts`), because a root's own identity misses an edit deep
inside it. A directory root written on either side is patched in place when both watches covered the
whole window and named every path written under it (up to `PATCH_PATH_LIMIT` for both sides together,
counting a path under another named path as part of it). Each named path is written again from the
checkout as it stands, whatever the event said, because parcel's event types accumulate flags and
cannot be trusted: a contestant's edit is undone, what it added goes, what it deleted comes back. A
path below a symlink, a file, or a directory one side lacks is written from its nearest ancestor that
is a plain directory on both sides. Either root may move for a patch, since a child added or removed
moves it, but not its inode or mode. The worktree's root must also have changed last through its
entries (ctime equal to mtime): a contestant's root moved away and back, written through its other
name, reports only its return, and the rename moves the ctime alone. A patch never writes into a name
the worktree still holds; if one answers (a name APFS matches but no fold here does), the patch fails
and the root is cloned. Everything else is re-cloned whole too: a write a watch could not name (the
root moved or deleted, an ancestor moved, an event on the root itself), too many paths, a failed
patch. Ignored paths the checkout does not have go to trash. Where the volume cannot clone, package
dependency roots (`node_modules`, `.venv`, `venv`, `__pypackages__`, `.pixi`, `Pods`) are staged
from a two-lane store in `.agent-duel/dependency-store/` (`arena/dependency-store.ts`) rather than
linked to the checkout itself: the two sides of a battle take separate lanes (`lane-0` and
`lane-1`), and a side that adopts a worktree keeps the lane it came with unless its opponent took
that one, because moving it links every package again while the user waits. On NTFS a hard link costs
as much as a copied file, so the worktree that needs a lane first takes its fresh copy whole
(`handOverFreshTree`) and the lane is linked back from it behind the battle. That lane is not there
yet when the engine quits in between, and the next worktree copies again. Anything that renames or
deletes a slot goes through `holdLinkedBackTrees` or `abandonLinkedBackTrees`, because Windows will
not move a folder while a file in it is being linked. Each lane refreshes from
the checkout and heals any file a previous contestant rewrote in place before reuse, workspace
symlinks and Windows junctions are retargeted into the slot, mutable lock manifests and native
`.node` addons are plain-copied, and transient bundler caches (`.cache`, `.tmp`, `.vite`, `.turbo`,
`.parcel-cache`) stay out (`linkDependencyTree` in
`util/copy-tree.ts`). Core's file write and append tools replace a file whose link count exceeds
one (`core/src/environment/local.ts`), so a contestant tool write never mutates a shared file in
place. User-owned Paseo worktrees (`seedWorktreeIgnoredContent`) use plain copies on those volumes
instead of the battle store, keeping dependency roots exempt from the battle byte cap. Hardlinked
roots count zero bytes toward the plain-copy limits (`ARENA_COPY_DEFAULTS` in
`arena/copy-policy.ts`: 64 MiB per file, 512 MiB total, configurable under `worktree.arenaCopy` in
`paseo.json`), and their scan digests omit regular files' `ctimeNs` so link-count updates from
seeding or trashing sibling slots do not mark an untouched root stale.

The per-slot records, journal marks and tracked-file keys live only in the engine process. After an
engine restart the first sync of each kept slot re-clones every copied root, file roots included,
and rewrites every tracked file. Without a watcher backend (Windows) a ready pair is also sealed: once
its instances are booted, the store gets both slots' records plus stat digests of each worktree
outside its copied directory roots and of its host outside `objects/`, the checkout rules, and the
release that wrote them (`sealWarmPair`). A restarted engine trusts the pair again only when the seal
was written by this release for this generation and copy, no process works in either slot, both are
still pool worktrees, and every digest matches (`restoreSealedPair`); the records then become this
process's, and the send checks the pair against the checkout as it would one prepared here. Anything
else, an unreadable seal included, drops the seal and leaves the pair to the refresh below. A watch
ends with the process, so a pair a watch vouched for is never sealed. The send forks again rather
than reuse a restored pair's forks: their port bank was reserved only in the previous process. A
seal goes whenever its chat's warm record is written or a send takes the pair. A record still pending
at startup is cleared, a finished turn's too, since release and eviction wait while any record is
pending (`clearInterruptedWarmPair`). A turn that has not finished keeps its record for recovery.
Clearing an earlier turn's record keeps the seal, which describes the next pair, and the forked
sessions that turn's runs took over (`unusedWarmSlots`). Discarding a battle clears its own refresh
record still pending the same way (`finishDiscard`), since nothing finishes that refresh after the
discard.

To keep the refresh off a send, startup recovery takes the most recently updated chat and, when it is
idle with a ready pair and no single-agent pass since its last battle, trusts the pair from its seal
or else prepares it again in the background (`rewarmLatestPair`), adopting the same two worktrees in
place under the start lock. A send that arrives meanwhile waits for it and then reuses the pair. A
prompt to the chat's agent that arrives before the build claims the two worktrees makes it stand
down, since the agent's edits would leave the pair stale. Every other chat's pair is checked against
its seal at its next send and refreshed when that fails: an older chat is less likely to be sent to
than to hold up, while its host copies take the repository lock, a vote or a prompt in the chat the
user is in. Background cleanup (checkout eviction, its release, and environment release) leaves
`updatedAt` alone, so the chat cleaned up last is not taken for the chat worked in last. A slot that
cannot be verified is retired and a new one created.

The loser's slot is released after the vote, and the retained winner's at the next send: services
stopped, sessions and the OpenCode instance disposed, the run marked `worktreeRemovedAt`. The files
stay until the next warm preparation adopts the slot. A free slot that any process still works in (a
terminal left open in it, for example) is retired instead: a rename would carry that process into
the next contestant's tree. Processes are listed a second time half a second later when the first
listing finds one in a free slot, because a released side's services can still be exiting. Failure
paths and discards still remove worktrees; archiving the workspace, evicting its checkout, or
releasing an idle chat's environments (see the cleanup below) removes the chat's whole pool. Archive
and release delete the pool's trash before they answer, waiting for deletes a removal started in the
background, and then remove the empty pool, because the engine can stop right after and a
background delete stops with it; startup finishes what an interrupted eviction, archive, or release
left. Release deletes after it lets go of the chat's start lock, so a send to the chat does not wait
for the deletes, and leaves the pool to a send that is building in it.

Archive also sets the chat `archived`, and the engine refuses every send to it, battle or single
agent; the battle refusal reads `Arena chat already has an active battle`. Unarchiving brings the
chat back as a release leaves one: ready, with no warm record, so its next send builds a pair from
nothing (`unarchiveSession`). The daemon archives the chat from the workspace archive handler, but
unarchives it from `AgentManager.unarchiveSnapshot`, which every surface that unarchives an agent
(the app, the CLI, MCP) goes through. It calls the engine after the agent's record is unarchived:
the app resumes the agent while the engine answers, and an agent resumed while its record still
reads archived is removed from the app's lists, which turns the open chat into a blank draft.

OpenCode keeps a snapshot repository per worktree path (`snapshot/<project>/<sha1 of the path>` in
its data directory), and a slot moves to a new path every turn, so each released side leaves one
that nothing opens again. The engine deletes a released run's repository once nothing is at its path
(`discardSnapshotRepositories`): after a pair is prepared, after a pool is retired, and for every chat
at startup. It hashes only run worktrees, so a standalone OpenCode's data in the same directory is
never matched.

A step names the files it started from by a tree ID, and the tree is in the repository of the folder
the step ran in. The graft moves the winner's messages to the chat, so it also copies the trees they
name into the checkout's repository (`arena/rewind-trees.ts`). "Rewind conversation and files" reads
them there after the winner's own repository is gone. A battle voted before that copy existed can be
rewound with its files only when the checkout's Git holds the same trees.

A chat's pool directory carries Time Machine's sticky exclusion attribute (`arena/backup-exclusion.ts`):
its slots are copies the next battle can build again. Spotlight already skips `.agent-duel`, whose
name is hidden. Worktrees the user works in, under `.agent-duel/worktrees/<id>`, stay in backups.

A ready chat with no open stream for five minutes unloads its OpenCode instances
(`watchChat` in `arena/service.ts`). Its warm pair stays trusted and its retained winner keeps
running services. The next send reloads the instances. The app streams only its current chat,
so an open stream marks use. Warm sides have no services until needed. Human or agent environment
transitions stop retained services and expose retained, warm, and trunk status.

Services are found by working directory, so a terminal opened in a side worktree would look like
one. The sweep skips the process that opened a terminal session — it holds a controlling terminal
its parent does not — and stops what runs inside it as usual. That is what lets a contestant
terminal outlive the turn it was opened in; see [side-panel.md](side-panel.md).

Warm preparation runs once the vote has been applied. Preparing a chat's first pair when the chat is
opened is off by default; `OPENCODE_ARENA_INITIAL_WARM=1` turns it on. The engine cannot tell a
battle chat from a single-agent one, its host copies take the repository lock that normal prompts
also take, and the draft composer sends too soon to use the pair. When it is on, the record lives on
the chat as `initialWarmPreparation` until the first send consumes it, it waits a second before
taking the chat's start lock, it is skipped while the chat's agent is working, and a failure backs
off before the next try. Warm preparation adopts two free slots, or creates one when the pool is
short (the first battle creates a spare in the background while it waits for the vote), and syncs
both at once. Only the pool scan, the host copies, and the final mirror of the hosts take the
repository lock; the file sync, the instances, and the forks run outside it under the chat's start
lock, so a vote, a send, or a prompt in another chat of the same repository does not wait for them.
Those holds and a spare's claim take the lock as background work
(`withBackgroundRepositoryMutation`): one at a time, and only while no send, vote or chat opening is
waiting on it. The lock is otherwise first come first served, and on Windows each host copy holds it
for one to three seconds, so a vote queued behind two spare claims waited 3.6 s. Filling the package
folders of a spare or of the next pair runs outside the lock but shares the disk, so it also pauses
while a send prepares its sides (`holdBackgroundTrees`). Work on a store lane that a send waits for
does not pause.

A new chat has no pool to adopt from, so its first send claims two worktrees and copies every
ignored root into both. With a copy-on-write clone that is cheap; where the project volume has none
(Windows NTFS, Linux ext4), a 14k-file project took 8.7 s per side. On those volumes a repository
also keeps a spare pair for its next new chat in `.agent-duel/worktrees/_spares/`
(`ensureProjectSpares`): a battle reaching its vote builds it in
the background when it is short, synced to that battle's base, and a new chat's first send adopts
it, so the scan keeps the ignored roots instead of copying them (4.0 s per side). This pair and a first
battle's spare start building only once the difference summary's Git step is done: on a slow Windows
disk, copying alongside it held that step past its time limit and the summary failed. A project gets its
pair before its first battle too: adding it makes the daemon call `/arena/projects/prewarm`, and the
engine builds both spares at once from the checkout's index (`prewarmProject`). The app opens a chat
only when its first prompt is sent, so this is the earliest moment the engine can start. A first
send that arrives while that build runs waits for it before taking the repository lock, which the
build's claims need; it began earlier, so it finishes sooner than the send's own copy would. The
records that let the scan keep a root belong to the process that built the spare, so the first build
in a process retires whatever an earlier one left there, and after a restart the repository of the
latest chat that battled gets its pair again, from that chat's last turn, once the latest pair is
re-warmed. `OPENCODE_ARENA_PROJECT_SPARES` turns spares on (`1`) or off (`0`) on any platform; tests
run with them off.

Arena runs no project start command and no `paseo.json` hook in a slot, so a created slot and an
adopted one start identical. Warm preparation also allocates each successor's port bank and forks
the canonical session into it, paths retargeted, so the send has no transcript to copy. A send uses
that fork only when the pair is trusted in this process and the canonical session, its transcript
hash, and the port bank are unchanged; otherwise it forks then and disposes of the warm one. The
bank is reserved only inside this process, so the send first checks that no other program has taken
one of its ports; a taken port means a fresh bank and a fork at send. The send itself overlaps the
assignment draw with the freeze.

A send reuses the pair when it is trusted in this process and nothing moved since warm preparation:
the checkout's HEAD, branch, index and working tree, its ignored content, the git metadata a host
copies once (config, hooks, `info`, and the stash, notes and replace refs the ref mirror skips), and
both slots. Otherwise it adopts the same two slots again in place, which rebuilds their hosts and
rewrites only the difference. The watches answer whether the ignored content moved
(`warmPairIsUsable`). A `.DS_Store` or other file-manager metadata at an ignored root never counts as
a move. Without a watcher backend (Windows) the digests a scanned sync records for each
copied directory root, in the checkout and in the copy, answer it instead (`scannedPairIsUsable`):
the pair is reused while both still match, which took a second message from 4.0 s to 0.7 s. A copy
records the checkout's digest from the walk that measured the root for the copy manifest
(`sourceTree` on its entries) instead of walking it again. A resync deciding whether to keep a root
reads the checkout's digest afresh, because a warm pair's manifest is reused at a later send; the two
sides resyncing at once share that walk.

Trust is process-local. Reuse a pair only while the checkout's HEAD, branch, index, working tree,
ignored content, copied Git metadata, and both slots remain unchanged. Otherwise adopt those slots
again, rebuilding hosts and rewriting differences. Reuse its forks only while canonical session,
transcript hash, pruning boundary, and port banks still match. Ports are reserved only in memory:
a send must check for another program taking one and allocate a new bank and fork if needed.

A cold or refreshed side waits for its base checkout before the model starts. Its path is known
before staging (the planned slot, or the warm slot it refreshes in place), so the side forks its
session first and keeps it at the canonical checkout while the slot is an empty reservation.
Staging (claim or adopt, git sync, ref mirror) then runs, the session moves into the staged
worktree, and only then is the first prompt sent. OpenCode 2.0 binds a whole drain, every tool,
the shell's working directory, and each child agent's location to the session's saved location,
and applies a move only at a step boundary. Prompting before the move lets the whole first step,
including writes and children, run in the canonical checkout. Follow this ordering after a restart
too, when neither pair is trusted.

Tools follow a two-phase guard (`session/tool-execution-gate.ts`). Before the base checkout exists,
only tools with no filesystem dependency run: questions, task tracking, web access. Skills wait for
the copy. After it, reads of tracked files, searches outside pending roots, and a short read-only
shell allowlist run while ignored content finishes syncing (Git listings of ignored files, such as
`ls-files -i`, wait); calls that could touch a root being copied, replaced, or removed wait for
the sync. Every filesystem tool, snapshot and diff runs in the contestant's own instance. Nothing
opens an instance at the path before the staged worktree is there: one opened on the empty
reservation would treat it as a directory without git. A refreshed pair keeps
both guards in place until its environments pass the pair comparison. Result finalization waits for
preparation too, because it writes Git state even when the model used no tools. A fully matching
warm pair needs no guard.

The two sides of a pair copy the checkout at different moments, and one can keep a file the other
copies again. A log, local database or build output written, locked or removed meanwhile then reaches
them in two versions, or only one of them. The pair comparison (`matchCopiedContent`) never reads the
checkout again, which would race the same program: it copies what differs from the side that holds a
complete copy, as its sync left it, to the other, side A first. The engine log names the paths. Setup
fails, naming them, only when neither side holds such a copy. The research snapshot of side A is
frozen after this, since evening out can change side A. File-manager metadata is never compared.

A copied file is compared by its content. Inside a copied folder, two files of one size and
modification time count as equal, and only the others are read, because reading a dependency tree on
every refresh costs seconds. `treeDigest` cannot answer this: it covers inodes and change times, which
two copies never share. A cold send is compared only by what each copy left out, since its sides open
their tools independently, so it can still start with two versions of a file that is being written.

Stop does not wait for the copy. It aborts the copy between file operations or `clonefile(2)` calls, the worktree
loses its sync record so its next sync clones every root again, and both sides finalize at once as
stopped sides that can still be kept. A side whose preparation fails is different: tools that passed
the guard before the failure are refused before they run, both sides stop, and the failed side is
marked `blocked` so the stop resolution cannot keep it. Its tree came from an environment that never
became usable and can hold edits no contestant made.

The checkout's ignored content is followed by a journal of FSEvents streams that lives as long as the
chat. Parcel drops a chmod, xattr or owner change on a path its native watcher has already
reported, so the journal renews every stream right before each mark (`renewStream`,
`arena/environment-watch.ts`). Without that, a file made executable in the checkout stays
non-executable in both kept slots, and the pair comparison passes because both sides match.

Each kept slot is followed by its own watch from the end of one sync to the start of the next.
FSEvents replays the last few milliseconds before a stream starts, so a root cloned immediately
beforehand arrives as an event on the root itself; the slot watch counts such an event only when the
root's lstat identity changed since the watch began. The replay also leaves parcel remembering the
root's mtime, and a root moved away and straight back keeps its mtime, so parcel then drops the move.
A slot watch that let a replay through therefore takes a new native watcher a second
later (`REPLAY_MS`).

Release the retained winner in the background at send, but wait if any of its ports still accepts
connections: an old preview URL in history must not reach the previous environment. Put this
transition and any skipped copy paths (`copyOmissions`, first turn included) in the UI report, never
a contestant prompt. A failed release marks `cleanup_failed`
and retries on the next send.

A losing or discarded run whose cleanup failed also stays `cleanup_failed`. The next send stops its
services first and fails if one will not stop: it could still answer on a project port. Removing its
worktree runs in the background, again on a backoff timer, and never fails the new battle, which uses
its own worktrees.

Location services and initial snapshots start with the first prompt. The V2 adapter's
`SessionPrompt.prepare` is a no-op (`arena/session-runtime/index.ts`); do not assume warm
preparation has booted those services.

Arena keeps snapshots for recovery but skips OpenCode's automatic per-step diff summaries.
A branch switch can make a JavaScript diff block both contestants for minutes. Snapshot
patches use native Git with time and output limits; battle review owns its separate comparison.

Every turn receives a fresh port bank. Proxy routes are keyed by turn, side, and service and use
`.localhost` hostnames; old URLs must never reach a later process. Allocate banks sequentially from
20000–29999, below OS ephemeral ranges, skipping occupied ports and well-known defaults
(`sequentialAllocator` in `arena/preview.ts`). The persistent cursor prevents reuse until wraparound.

The canonical chat keeps the winner's literal ports and preview URLs so the reader sees what
worked. A contestant's fork retargets them to its own bank (`arena/port-retarget.ts`). Match only
the producing run's bank, using the winner's canonical message range from `canonicalUserMessageID`
through `canonicalLastMessageID`; older grafts without the end marker count until the next battle.
Battle-off messages and conflict-resolution messages outside those ranges stay unchanged. Apply
replacements in one pass so a new port equal to an old one is not rewritten again.

Answers, reasoning and tool calls share the standalone-number rule. Names, versions and paths stay
literal, as do user messages, attachments, metadata, IDs, binary data, data URIs, base64, long hex,
UUIDs and JSON over 2,500 characters. Preserve file content read or written by file tools: an edit
copied from history must still match disk. Reasoning with metadata stays untouched; Arena saves
reasoning without that metadata (`arena/privacy.ts`). Shell output follows the common rule even
when it prints file content, so the prompt tells contestants to reread files before editing them.
A PID, size or line number equal to a port can change too. A list of port-shaped expressions missed
real ports in socket tuples, LAN URLs and compound commands; do not reintroduce that allowlist.

User messages, file content and long JSON can still name an earlier round's port. The native Arena
shell wrapper refuses commands that spell out retired bank ports or preview hostnames, including
commands from descendants (`arena/ports.ts`). The refusal names this round's ports and preview URLs.
Only bank ports with a recorded listener retire; a project's own fixed ports remain available.
A command that reads a retired port is refused too. A port hidden in a script or config file is
outside this check, and a failed ownership lookup refuses nothing.

Expand `$ARENA_PREVIEW_URL…` in finished answer text for the reader. Leave port variables as written.

The transcript hash is what lets the engine refuse to start when git and the transcript have drifted
apart independently — the sign that something edited the checkout behind Arena's back.

### Automatic workspace cleanup

Settings → Storage shows the two limits apart because they guard different things: a parent
worktree from New worktree holds the user's own work, and a contestant slot holds only a battle's
attempts, whose chosen result is applied to the checkout.

The daemon keeps a soft target of materialized, app-owned parent worktrees across projects:
`worktreeRetention`, fifteen by default, `null` to keep them all. Chats sharing a checkout count
once. Original source checkouts are outside this policy.

A chat's contestant slots (warm pair, retained winner, free slots) have a limit of their own, since a
chat in the source checkout has no parent to evict. The daemon keeps them for the
`arenaEnvironmentRetention` chats with the latest battle activity (five by default, Settings →
Storage, `null` for every chat) and releases the others' at most once a minute, or at once when the
limit changes (`arena/environments/trim`). Release takes what archive takes and keeps the chat
ready; its next send builds a pair from nothing, as its first battle did. A chat keeps its slots
while a battle or agent turn is in progress, a pair is being prepared, its retained winner has files
its recorded result does not hold, a terminal is open in one of its slots (`terminalOpenUnder`,
checked before anything is stopped), the app shows the chat (an open stream, as for unloading
above), or a send to it is waiting for its start lock. The last two are checked again before the
release stops anything and before it removes anything, so a chat opened or sent to meanwhile keeps
what is left. Only a ready chat is released: a blocked chat's trunk is unavailable until it comes
back, and a failed chat can only be archived, which takes its slots. Otherwise the release stops the
servers the agents left running, as the next send would: winners often leave a preview running to
check their build, and it would hold the chat's largest copy for as long as it lived. It then
disposes the pool's OpenCode instances, which take a language server the engine started with them,
and keeps the slots only if a process still works in the pool. Free up in Settings → Storage
releases every idle chat's. While an open project's volume has less than 10 GB free, only the latest chat on
that volume keeps its slots, whatever the limit says (`LOW_DISK_BYTES`): they can be built again, and
a full disk fails the git writes every battle and vote depends on. Chats on other volumes keep the
limit, since releasing them frees nothing on the full one. The Storage page shows the fullest
volume's free space and says when this applies.

A battle waiting for its vote, or for a decision after Stop, is outside that rule, and users leave
many there for weeks. Once one has waited 72 hours since it entered that state or its chat was last
closed (`unvotedReleaseMs` in `arena/unvoted-release.ts`), each trim deletes its worktrees' files
under the same checks as a release, whatever the limit, and its chat takes no place in the limit
after. It keeps what the vote, a reply and a retry read: each side's result under `refs/battles/`,
the contestant sessions the vote grafts, and each worktree's `.git` link and host. Do not rebuild a
released side's host from the checkout: the checkout holds the other side's result from finalize,
and a reply would let the contestant read it. The run records `filesReleasedAt`, and the app hides
the side's terminal, files and worktree menu (`worktreeActive` is false). A reply, a retry or a
resume first writes the side again from its recorded result and the checkout's ignored content
(`restoreReleasedRun`), and restores the result refs its next finalize advances. Ignored files the
contestant wrote, such as installed packages or a build, and its running servers are gone. After a
vote, the released slots are adopted for the next pair like any free slot. A side that did not
record its whole result keeps its files, and so does one whose reply or Retry was not saved, or one
whose worktree has what the result does not: an unfinished merge, or files the system refused to read.

Servers the agents left running stop sooner, since each can hold hundreds of megabytes. Once a chat
has gone unwatched for an hour (`unwatchedServersMs` in `arena/service.ts`), the engine stops both
sides' servers in a battle waiting for its vote, or the retained winner's after one
(`stopUnwatchedServers`). A battle still running keeps them, and the hour starts when it finishes if
that is later than the chat was closed. A server something else is connected to keeps running, such as
a preview open in a browser, whose hot-reload socket stays open (`servicesInUse` in
`arena/services.ts`); Windows reports no connections, so there it stops. So does everything in a chat
with a terminal open in one of its worktrees. Worktrees, files and the vote are untouched; the side's
Preview goes away, and a reply can ask the agent to start the server again. A single-agent chat's
servers run in the user's own checkout and are never stopped this way.

The limit counts only the chats a store knows, and only the store whose chat owns a pool releases or
archives it, at the path the chat recorded when it was made. Nothing updates that path. So a pool is
left for good when its store is gone (its home was deleted or reset), when its checkout was moved or
renamed and stays there (the pools travel with it, and the chat turns blocked), and when the
checkout was copied with them. After every trim, with the limit off too, and from Free up, the
daemon names every open workspace's checkouts and the engine deletes those pools
(`arena/orphan-pools.ts`, `/arena/environments/orphans`). Deleting a checkout needs nothing: its
pools go with it. A source build's dev home works in the same projects as the installed app, so a
pool no chat of this store owns can still be another home's. Each engine therefore marks the pools
of its own chats in `.agent-duel/worktrees/.owners/` with its home, and a pool marked by a home
whose `arena.sqlite` still exists is never touched. A pool marked by this home or by a gone home goes
once it is a day untouched, which leaves time to move a checkout back as its blocked chat asks. An
unmarked pool goes after fourteen days: pools from before markers, and a home on an older build,
which still renames its slots every turn it is used. A pool a process works in stays, and nothing
goes when processes cannot be listed. The sweep also removes markers whose pool is gone and clones a
stopped engine left in `.staging`.

Cleanup runs in the background, oldest chat activity first. Viewing a workspace does not update that
order. Pinned workspaces, foreground work, active agents or terminals, and unresolved battles stay
protected. If no safe candidate exists, the count can remain above the limit without blocking creation.

Before removing files, cleanup saves the exact commit, staged state, and working files, including
non-ignored new files. Git refs in the surviving source repository retain the snapshot through garbage
collection. Ignored files—including local configuration and databases—and running processes are
excluded. Conflicted indexes, unsupported repository states, and more than 100 MB of new and changed
files (`SNAPSHOT_MAX_CHANGED_BYTES`) are skipped: every saved file is a blob in the user's `.git`,
and a file that large is usually a build output or dataset that belongs in `.gitignore`. A retained
contestant with newer, unpreserved code also prevents parent cleanup. The snapshot refs live under
`refs/agent-duel/`, so `git log --all` shows them and `git push --mirror` pushes them, untracked
files included, as it does `refs/battles/`.

Archive takes the same snapshot before it removes an app-owned worktree (`preserveForArchive`,
called from the archive's directory removal). Every archive path passes that hook as
`preserveWorktree`: the app, `paseo worktree archive`, the MCP archive tool, auto-archive after
merge, and an agent's auto-archive. Keep `ArchiveDependencies.preserveWorktree` required and the MCP tool host's missing-hook check,
so a new archive caller cannot remove the directory unsaved. Paseo's restore rebuilds an archived worktree from the
branch in its workspace record and drops the uncommitted files. A New worktree records no branch: it
starts detached, and "Create branch here" or an agent's `git switch -c` does not reach the record
until it is next refreshed. Without the snapshot, Restore would start a new branch at the base and
drop the chat's work. The archived workspace then reads as cleaned up, and Restore recreates the code
as below before it unarchives the chat. If the snapshot fails, archive keeps the directory and
unarchiving opens it as it was. The app's archive says why in a toast. Auto-archive after merge has
no UI, so only the daemon log says why ("Worktree code could not be saved during archive", then
`removedDirectory: false` on the auto-archive line). The archive dialog says the work is saved for these
workspaces (`archiveKeepsWork` on the workspace descriptor).

Read transcript works after the archived chat's worktree is gone. Reading leaves the archived
agent record and saved history unchanged, and leaving the transcript releases its engine reference.
Restore opens an interactive session. Find searches loaded messages only; load earlier messages
to include them. The transcript owns its pages separately from the live chat store, which can
still hold that chat's epoch and last turn from before archive. Keep an open Archived list current
when another window removes a chat, including one absent from that window's active chat directory.

A snapshot is released (refs and manifest) once Restore files has brought it back, when its project
is removed (a project added again gets a new id, so nothing could restore it), and when its
workspace record is removed. Project removal also deletes the archived records it released, their
stored agents (with the fence, close, flush and `agent_deleted` of Paseo's delete), the agents' empty
folders, and their creation and `agent-requests/` receipts. Two projects share a worktree root when you
add an app-owned worktree's path as a project and start a Local chat there: both records name that root
and, once both are archived, one snapshot. Project removal releases that snapshot only when no record of
another project still uses it, and it removes the records before it releases the snapshot, so a failure
on the way never leaves a record without its saved code.
Keeping those records as Paseo does would allow a later relink to restore only the base commit.

Cleanup leaves the workspace and conversation available. Restore files recreates the saved code at
the same path and never overwrites an occupied directory. HEAD goes back on the branch it was on when
that branch still points at the saved commit and no other worktree has it; otherwise it stays
detached. It then seeds the
checkout's ignored content from the source the way a new worktree is seeded, so dependencies and
local configuration come back without being stored; seeding failures cost that content, not the
restore. It does not rerun setup or restart services. This is recovery from workspace cleanup, not
a backup against deleting the source repository. Both limits count directories, not disk bytes: on
APFS a slot's clones share blocks with the checkout until something writes to them.

## A turn

**Start** (`startTurn` in `arena/service.ts`). Refuses unless the chat is `ready`, no turn is active, and no
ordinary turn is in flight. Return a refused first send to New chat only when it left the workspace
empty. Use the creation receipt or a terminal engine response to distinguish a refusal from a lost
reply. Check the empty draft under the admission lock and wait for the archive to confirm before
leaving. A resolve that failed before a chat record existed leaves a session with no chat; the
engine confirms that one as empty once the session holds no prompt, and answers `null`. The daemon
takes `null` as that confirmation only from an empty-only archive, where a 404 stays a failure. A
timeout or disconnect leaves the outcome unknown even if a snapshot has no turn yet. Keep
that workspace and draft, and hand off the battle
if the engine confirms admission. The composer stays usable while that is pending: carry only what
was typed there into the chat's composer and never send it. Strip the restored prompt and leave
behind the attachments sent with it, which the battle already has (`draftBeyondLateFirstBattle`).
Keep the error and retry instruction in the scrolling setup area
until dismissed, so a long startup error cannot cover the composer. Start freezes canonical `HEAD`
together with the exact staged, unstaged, and
nonignored-untracked state in `refs/battles/<chat>/turn-<n>-<incarnation>/base`, then draws a pair.
Allocate a fresh namespace at each start. Retry, vote, and recovery use the stored base ref,
including the old ordinal-only names.

Never reuse a turn index. The logical turn ID built from it also keys the hosted pair draw, research
uploads and the leaderboard, so a reused index gets the old, possibly revealed pair back, and both
contestants fail at once. The chat's counter can lag behind what exists: a restored store keeps an
older count while later turn records or battle refs survive, and an engine stopped between a turn's
insert and its activation leaves an unactivated `creating` record. Before each start, remove such a
record and its base ref, and move the counter past every index a turn record or a `turn-<n>` ref of
the chat claims. When neither survives, only the control plane remembers the index, so the draw's
answer carries `decided` for a set an earlier battle already resolved. Keep that answer on the draw:
a separate check is a round trip every start waits for. A control plane that predates `decided`
gets the old check instead, a replay-route request for a generation that cannot exist, refused with
403 for a decided set; only those starts wait for it. On a decided set, drop the frozen base and copy
manifest, move the counter one index on, and start again (three times at most).
Both agents work from that frozen state, so later canonical movement cannot shift the ground under a
running battle.

An untracked embedded repository, a directory with its own `.git` the checkout does not track, is
frozen as its files: what that repository tracks or leaves unignored, filtered through the
checkout's ignore rules, and never its `.git` (`stageEmbeddedRepositories` in `arena/git.ts`). The
filter is there because a contestant has no `.git` in that directory and reads the files through the
checkout's rules. `git add -A` cannot be used for them: it records the directory as a gitlink to a
commit only the embedded repository holds, and fails outright on one with no commit. The vote writes
the winner's edits back into the embedded repository as uncommitted changes. A winner that replaces
its directory with a file is refused, since the write would delete the `.git`. A contestant that
commits those files makes the checkout track them once it wins. A gitlink the checkout tracks,
submodule or not, still reaches a contestant as an empty directory.

**The draw** (`arena-service/src/pool.ts`). The service draws two distinct profiles uniformly from
its pool; which one lands on side A is part of the draw. It stores the private mapping permanently
in `arenaAssignmentSets` and returns one opaque assignment id per side. The set is account- and
turn-scoped and idempotent for retries. The local turn and run records contain those opaque ids, not
model names or slugs, until resolution. Changing a pool does not change assignments already stored.
A hosted engine sends a draw or reply check once more after a 5xx or a lost answer
(`arena/assignment-client.ts`). Never add a vote, a discard or an invalidation to that. A vote token is
spent once, and the engine settles a lost decision [its own way](#the-reveal).

In hosted mode the control plane draws from its active model set.
Development is the default and uses `defaultPool` (`arena-service/src/default-pool.ts`). Production
uses the [current hosted models](../README.md#current-models). Set `OPENCODE_ARENA_MODEL_SET=production`
on the control plane to use it. The pool, its selection, and `arenaAssignmentSets` stay server-side; the local runtime never
receives model slugs or stable aliases before reveal. A BYOK build always draws from `defaultPool`
and keeps `arenaAssignmentSets` in its own SQLite store, so the mapping is on the user's machine
from the first draw.

**Attachments** (`arena/attachments.ts`, daemon `server/arena/prompt-attachments.ts`). A prompt or
reply takes the same attachments as a chat message, and both contestants get identical parts:

- Pasted images travel as bytes and context attachments (PR comments, reviews) as text. An uploaded
  file of any type travels as Paseo sends it to a single agent: a note with its path under
  `$PASEO_HOME/uploads/<id>/`, for the contestant to open with its own tools. The daemon resolves
  that path from the upload id, never from the client's path. Before each prompt and reply the engine
  opens each upload's directory to the contestant session (`allowReading`). Battle off opens the
  same directories before sending a prompt or steer, including in a resumed chat. Uploads need no
  approval card. Contestant grants come after the sandbox's rules (see **Setup**), so an upload
  stays readable wherever `$PASEO_HOME` sits. Both sides get the same path.
- Contestants take PDFs. OpenRouter prefers native file input and can parse the same PDF with OCR
  instead, so the two sides can read different renderings of the same file. See **Request** under
  [Blinding](#blinding) for the fallback when native file routing fails.
- The engine resizes each image once, at admission, to 1568 px and 600 KB, and names it
  `attachment-<n>.<ext>`. Every model call re-sends the conversation through the control plane,
  whose hosted function takes about 4.5 MB per request, so a message carries at most four images.
  The cap predates sending media by reference (below) and stays. The composer holds a battle message to that count when images are attached and refuses a send
  over it: the engine's refusal comes only after New chat has created the chat.
  An image's own file name never reaches the models, transcripts, or judge.
- Images a contestant reads with its tools are not resized, and they stay in history, so every
  later call sends them again. Vercel refuses a control-plane request over 4,494,157 bytes (headers
  count) before Arena's code runs, and the side fails on a bare 413. So a hosted request carries
  its images and PDFs by reference (`arena/media-reference.ts`, arena-service `media.ts`). The
  engine asks the control plane for an upload URL for each file it has not uploaded yet, in one
  request per call (`/api/openrouter/api/v1/arena/media-upload`), and PUTs each file's bytes
  straight to the control plane's object store. It names the file
  `arena-media:sha256:<digest>:<type>`, and the proxy puts the data back before OpenRouter sees the
  body. The PUT carries the bytes and their type and nothing else: the storage host gets no account
  session and no assignment, and the daemon does not forward it. An upload passes no hosted
  function, so a PDF can be up to 16 MB. An image stops at 5 MB encoded, with a note asking for a
  smaller file: Claude takes no more through Bedrock and Vertex, and the body limit used to keep
  every hosted image under that.
  The store sits behind the `MediaStore` interface (arena-service `media-store.ts`). The control
  plane implements it on a private store in its own repository; this repository carries no storage
  SDK. Files are at `arena-media/<account id>/<sha256>`: an account that names another account's
  digest finds nothing, and a privacy request deletes an account's files by prefix. They are apart
  from the generation-capture parts: a capture stores its own copy of what the call sent. A file
  expires 3 days after its upload, and the store deletes it no more than a day later. A file that
  expired, is gone, or whose bytes do not match its digest is missing: the proxy answers 409
  `arena_media_missing`, and the engine uploads it again under the same reference, so the prompt
  and its cache do not change.
  The control plane ships the route and its store before a desktop release relies on them. A
  control plane without the route or without a store answers 404; the engine then sends the media
  inline and sizes its requests for that, and asks that control plane again after 30 minutes: a
  deploy can lose its store and get it back. Every other hosted request is sized for references
  from its first call, so the first request after a start leaves nothing out.
  A file the storage host does not take goes through the control plane instead: a network can
  block the storage host and not the control plane. That is the route released desktops use
  (`/api/openrouter/api/v1/arena/media`), one function request per file, so it takes only a file
  under the body limit. For the next 30 minutes files go that way first. The store is paused for 5
  minutes when neither takes a file, the upload route answers 5xx, 429 or without a file's URL, a
  file is still missing right after it was uploaded again, or the proxy answers 503
  `arena_media_unavailable`. While it is paused, a request whose body fits sends its media inline
  without asking the store, so a failing store holds such a request once. A request whose body
  does not fit still asks, one file at most every 15 seconds, because each ask uploads again and
  counts against the account's upload limit. When the store fails again the step is retried and
  then fails. The engine does not leave images out to make such a request fit: that rewrites the
  prompt prefix (below), and a store that fails for an hour would break the cache of every large
  chat. An offline machine's answer (503 `arena_network_unavailable`) pauses nothing and is passed
  on, so the run waits for the network. A PUT to a host that drops packets waits up to 30 seconds
  plus the file's time at 1 Mbit/s, and the proxy gives a call's store reads 30 seconds before it
  answers 503, so no step waits until the function's time runs out. A file another request of the
  same process is uploading is waited for, not sent again: both sides of a battle send the user's
  images at the same moment. Each account may upload 2 GB and 20,000 files a day (arena-service
  `media-limit.ts`); past that both routes answer 429 until the day ends (UTC). The 429 has no
  `Retry-After`, and the engine never passes it on: a session takes a 429 for a provider's rate
  limit and waits on its hint, so the engine treats it like a store failure. Desktops
  released before the upload route POST every file to the older route; the control plane keeps it
  and writes those files to the same store. BYOK runs in process, sends media inline, and meets
  only the provider's limits.
  The provider still takes only so many images per request. Past the provider's limit or the body
  limit (`engine-runtime/request-size.ts`), the engine leaves the oldest tool images out. By
  reference an image counts about 160 bytes against the body limit, so in practice only a control
  plane without the upload route reaches it. The engine trims well below the
  limit rather than just enough to fit, with a note in each one's place; the user's pasted images
  go only as far as it takes to fit. Each removal rewrites the prompt prefix, and Claude, cached
  from one breakpoint at the end, then writes the whole conversation again; trimming only to the
  limit did that on every later step that read an image. The body size counts what the request
  sends: a streamed step stores its sealed reasoning on every part, tool calls included, but sends
  it once.
  It never drops the newest step's images to fit older ones; what does not fit
  of that step, or an image too large on its own, gets a note asking for a separate read or a
  smaller file. Canonical history keeps every image. Reasoning is sealed between calls, so an
  agent that keeps no written notes re-reads removed images in a loop; a third read of the same
  file with the same bytes is not attached, which ends it.
- Every model in both pools must read images. The control plane's catalog check refuses one that
  does not: excluding it from a draw only when a prompt carries an image would reveal the model.
- The turn keeps labels and a text excerpt, never bytes (`TurnDocument.userAttachments`). The live
  battle shows them inside the prompt bubble as attachment pills, in one row with the image thumbnails,
  the way a single agent's message shows its uploads; the judge, which reads text only, gets them listed
  with the excerpts.
- After the vote the chat's history is the winner's session, which holds the images. The daemon's
  replay keeps them with the user message, and each attachment text part carries its label under
  the `arenaAttachment` metadata key, the one text metadata `ArenaPrivacy` keeps, so the history
  shows a chip instead of gluing that text onto the prompt. OpenCode stores a message as one text,
  so the `arenaAttachments` message metadata holds where each attachment lies in it. The engine and
  the daemon each write and read that shape, so change both together. A rewind gives an uploaded file
  back from the path, type and size in its text (`withContent`), so change that text and its reader
  together. Any other attachment comes back as that text, which is what the agent was sent. A history
  page names each image
  (`imageRefs`) instead of carrying it, and the app fetches one when it shows it
  (`agent.timeline.get_image`): pages count messages, not bytes, and a long chat's screenshots made
  one tens of megabytes. Replayed images stay out of the replica cache.

**Slash commands** (`arena/command.ts`). A message whose first word is the exact name of a command or
skill runs it, for a first prompt, a follow-up and a steer. Any other text that starts with a slash is
a sentence and goes out as one. Core's commands send their own prompt, under an ID and a model of
their own, and a battle can use neither: the vote, steers and Retry are keyed on the prompt's ID, and
the draw chose the model. So Arena runs the command with a capture (`core/src/command-capture.ts`, a
vendor patch) and sends the captured text itself. The model a command names is dropped. A command that
asks for a subagent becomes a prompt that tells the contestant to start it, on the contestant's model.

Each side gets the command expanded in its own worktree, since a template can hold paths and shell
output. A command marked `portable` (`/init`, `/review`, `/goal`, an MCP prompt) gives the same text
everywhere, so it runs at the checkout when the message is sent, where a missing argument is still an
error in the composer, and any checkout path in it is renamed for each side. A skill does the same: it
goes as text and not as Core's skill attachment, which would name the checkout's copy of its files. A
template's own shell command cannot run there, because it would act on the user's files, so its failure
fails the side. An installed plugin's command is refused, whichever API it uses: it can call the engine
from outside the run that captures it.

A template can run for minutes before its side has a prompt, and no cancel reaches it there. So Stop and
an early vote end the wait themselves (`unlessHalted`), and the run keeps the unexpanded message
(`unsentPrompt`) until the side ends, for a Retry after a failure or a restart to send under its own ID. Until that message is in the side's
session, the side takes no steer, which the model would otherwise read first.

The message is stored as the typed words plus a text item tagged `command`, beside the attachment
items. The thread, the queue and the chat show the words, and the model reads both. The judge gets the
instructions too (`commandInstructions` on the turn). Rewriting a path moves what follows it, so the
graft and the fork rewrite such a message piece by piece and move its ranges (`messagePieces`).

`/compact` sends no prompt. Between battles it compacts the chat, draws no pair, and waits for the
result. During a battle a working side compacts at its next step. A finished side is reopened like a
follow-up, so its transcript is archived again and no vote can land in between.

`/goal <objective>` gives each side its own goal. The goal's rounds run inside the side's run, so the
battle waits for them, up to `BATTLE_GOAL_ROUNDS` per side. Arena owns a contestant's goal: while the
side runs, an interrupt does not pause it (`core/src/plugin/goal-hold.ts`), because Send now interrupts
and goes straight on. When the side settles for any reason, Arena pauses a goal that is still active,
and a Retry arms it again. A goal is set just before its message is sent, so a steer withdrawn from the
queue, or a Battle off prompt the session refuses, puts back the goal it replaced. `/goal pause` and `/goal clear` act at once on each targeted side that has a
goal, and are neither a message nor a steer. The winner's messages reach the chat and its goal does
not. A battle that starts pauses the chat's own goal, and `/goal resume` then needs Battle off.

**Setup** (`arena/service.ts`, `executeBattle`). Per side: a slot from the pool (see above) at the
chat/generation path, on the exact developer branch name (or detached `HEAD`), synced to the frozen
state. Nothing else prepares it — `paseo.json` lifecycle hooks and project start commands do not
run, so a contestant gets the frozen tree and the copied untracked and ignored files and no more.
Auto Accept follows the chat's OpenCode feature. The daemon sends its value when admitting a battle;
the engine applies it in each contestant worktree and updates both sides when the toggle changes.
It approves tool prompts that would otherwise ask, including pending ones. Explicit denies still
apply, including the contestant's sandbox.
The session is forked from canonical, set to provider `arena` with `contestant` as its neutral model
id, given its sandbox, and moved into the side worktree. Retarget declared file-tool paths,
attachment paths, assistant locations, literal POSIX Bash arguments, and complete old-worktree path
references in assistant text. Later turns can reuse a path the assistant printed. Bash output has two
explicit adapters: the result of a plain `pwd`, and a complete single-line `cd <literal> [&& pwd]`
command example. Shell expansions and paths crossing `..` remain unchanged; resolving them requires
runtime state.

When the winner is copied into the chat (`graft`), every string the model reads again also has its
Arena references replaced (`arenaReferences` in `arena/canonical-path.ts`): tool output of every
tool, tool inputs and errors, reasoning, and text the engine adds to a user message. A subagent's
user messages are rewritten too, since its parent wrote them with `task`. Only text the user typed
and image bytes keep their bytes. A slot of the checkout's pool, from any turn, either
side or a spare, becomes the checkout; its host repository, `<slot>.git`, becomes the checkout's
`.git`; and a contestant temp directory becomes `$TMPDIR`, since it is deleted with its run (a
refusal's `$TMPDIR (<directory>)` becomes one `$TMPDIR`). They are
matched in every spelling a tool prints: after `file://`, under `/private`, behind `../`, and from
`~` or `$HOME`. A slot is matched by the names Arena gives slots (`SLOT_PATH_PATTERN` in
`arena/domain.ts`), not by reading up to the next separator, which swallowed a sentence's closing
`.` and a JSON string's `\n` with the path. Unretargeted read headers and search or shell output send later turns back to a slot that can be
gone or owned by another side. Chats copied before the
change keep their old paths, so the fork never localizes a checkout path into `.agent-duel`: it
would name a directory inside the contestant's own worktree that does not exist.

The fork clears repeatable tool output from before the last finished turn
(`pruneToolOutputBefore` in `arena/fork.ts`, `lastTurnStart` in `arena/service.ts`). Keep the last
turn's output as recent context. Output the contestant cannot get back stays: a question's answers,
a subagent's report, a skill, an MCP tool's result, and a read outside the worktree, such as an
earlier turn's upload, which the sandbox below closes. The call and its input stay, and the model
sees OpenCode's "[Old tool result content cleared]" placeholder instead of the output. A battle
turn starts at its grafted prompt and includes its replies; a prompt written after the graft is a
single-agent turn, and a steer belongs to the turn it steered. Clearing at the fork costs no cache:
a turn draws new models and a new worktree path, so its first request never reads the previous
turn's cache. Never prune mid-turn, which would rewrite the warm prefix. Both sides have to clear
the same output, so the send reads the boundary once, from the transcript it freezes, and forks
again a side whose warm fork used another. Pruning leaves the canonical session and its transcript
hash intact, including single-agent turns that continue one model whose cache survives. Use
canonical history when you need complete tool output. Feedback context is a bounded diagnostic
copy of the daemon timeline; a cut tool field ends with a `…[truncated N KB]` marker that gives
the size removed.

Keep the winner's child transcripts available after a vote and after reloading the chat, including
nested children. Their headings must open and close on the first click in both the newly applied
turn and older history, even after the contestant releases its worktree. Hovering a heading must
keep it under the pointer while following is enabled; paced streaming text must still follow the
bottom as it grows. Inside each child, open its task prompt, commands and result without reopening
the child.
OpenCode 2.0's `subagent` calls use the same inline child view as 1.x's `task` calls.
The graft copies descendants under the chat and retargets their session references; the run's own
sessions are deleted on release. Losing contestants and earlier turns have separate session
families. `canonicalSubagentSessionIDs` records the copies for an interrupted graft's cleanup.
Rebuilding the chat's timeline drops the subagents the daemon knew of, so loading a winner reloads
them from the session's children (`reloadProviderSubagents`), including unchanged children from
earlier turns. Do not infer that a child is disposable
from a missing tool call: commands can create children without one, and a committed rewind removes
messages without deleting their children. Child sessions have no separate visible/internal
classification; narrowing retention needs a rule for which of those transcripts the chat keeps.

A contestant can read the main checkout but write only in its own worktree, host repository and
side temp directory. File tools and literal shell targets follow the same rule. Direct targets in the
checkout's `.agent-duel` and other sides' temp directories are closed to reads too. The shared temp directories
(`/tmp`, `/var/tmp` and the system temp directory) stay readable but not writable. Children inherit
the side's rules and share its temp directory, even if a child was created before the parent moved.
Background shell output belongs in that side's temp directory, and the tool result names that file.
The shared shell-output folder is closed to contestants: it can contain the user's commands and
older battles. Keep side output until the run's sessions are disposed; releasing the run removes
its temp directory. Winner transcripts retarget those temporary references before release.
These restrictions apply with either permission mode; a blocked filesystem request returns a denial
to the model without waiting for a permission card. Battle off keeps its own filesystem permission behavior.
In both modes, Agent Duel owns session names, session locations, worktree management and model
selection. Hide OpenCode's tools for those operations and their prompt guidance from the model,
including child agents. File tools, shell, child agents and MCP tools stay available through `execute`.

Web search runs on one provider, OpenRouter, set as Core's default (`arena/websearch.ts`), so Core's
form that asks which search provider to use and whether to send the query never opens: the app has
no card for it, and every search failed after a minute. Config's `websearch` setting does not change
it ([upstream sync](upstream-sync.md#opencode-features-agent-duel-leaves-off)). A search goes to `/api/arena/websearch` on the
battle backend, which sends the query to the utility model with OpenRouter's `web` plugin and no
engine, so OpenRouter picks its default engine, and returns the URL citations. The query carries no
model or side. The hosted route is limited per account; BYOK searches on the user's key with no limit.

The checkout's `.git` is readable too. A side's result is imported into it under `refs/battles/`
as soon as the side finishes, before the vote. Git objects can contain other contestants' work;
these tool checks do not filter object contents.

The shell check shares the parsed-tree walker used by Ask before tools, but distinguishes
reads from writes so a checkout file can be a copy source. A write is a redirect, an operand of a
file command (`rm`, `mv`, `touch`, `mkdir`, `tee`, ...), a copy's destination, an in-place edit
(`sed -i`, `perl -i`) or the value of an output flag (`curl -o`, `npm --prefix`, `tar -C`, `dd of=`);
every other operand is a read (`battleOperands` in `engine-runtime/outside-project.ts`). Do not count
an unknown program's words as writes: URLs, JSON bodies and `sed -n` of a log then read as paths, and
the bench refused about a dozen safe commands that way. Interpreter code (`node -e`) is not scanned
in a battle. The check reads inline shell code, and follows existing symlinks, including parents of
new files.
The walker's grammar is tree-sitter-bash, which cannot parse zsh syntax (`ls *(N)`, the shell a Mac
runs commands in) or a heredoc followed by a redirect and a pipe (`python3 - <<'PY' 2>&1 | tail`). A
battle reads such a command again with Core's scanner in the dialect of the shell that runs it; the
scanner gives each command's redirect targets through a vendor patch (`Redirect` in
`core/src/shell/scan.ts`). When neither reads a command whole, the battle still checks the parts
tree-sitter-bash reads around its error, because the shell runs what comes before a broken part: zsh
wrote `echo leak > <checkout>/LEAK.txt` and only then failed on `ls ./*(N` on the next line. Only the
part neither reads runs unchecked, and Core's own check no longer refuses a contestant's command that
Core's scanner cannot read. That part is broken shell, which the shell rejects with its own error, or
syntax both scanners miss. Refusing these as a write to `/` named a path the command never wrote, and
models rewrote harmless commands over and over (113 refusals in November 2026). Battle off still asks.

On Windows without Git Bash, commands run in PowerShell, and both checks read them by PowerShell's rules
(`engine-runtime/windows-shell.ts`). Read as Bash, `C:\x` loses its backslash and becomes a file in the
side, and `Set-Content` is an unknown program, so a contestant wrote into the checkout before the vote.
The `CMDLETS` table there says which parameter of a cmdlet it writes to; add a cmdlet to it when a write
goes unnoticed. Code handed to `cmd /c`, `powershell -Command` or `bash -c` is read by that shell's rules.
The check picks the shell as Core does without a `shell` setting. It cannot see that setting, so
`"shell": "powershell"` in a project's `opencode.json` beside an installed Git Bash is still read as Bash.

These tool checks provide no operating-system sandbox. See [Gotchas](#gotchas) for unscanned paths
and code. Programs' internal file operations also escape the scan, and searches from an ancestor
can enumerate restricted descendants. Do not claim that it confines arbitrary code.

Each side has a temp directory under the system temp directory, `opencode/arena/<root session id>`.
Shells in the side and its children export the `tmp` folder inside it as `TMPDIR`, `TMP` and `TEMP`.
The engine saves command output and push receipts beside that folder, so a side that empties its
`$TMPDIR` keeps them. Inside it, a command that emptied the folder read as having printed nothing, and
the winner's push was never offered. A side that deletes the outer directory by its full path still
loses them. The whole directory is removed when the run gives up its worktree: released for the next
pair (`releaseRunSlot`) or removed by archive, eviction or an environment release (`removeStoppedRun`).
Core's system text advises the temp folder every session shares, where a contestant may not write, so
`prepareContext` names the side's own there. A chat from before OpenCode v2.6.7 also carries the
advice in a message, which is rewritten the same way. Keep that text the same on every step, or the
side loses its prompt cache. It calls the folder pre-created, so a contestant's first tool call
creates it.
File tools read a path that starts with `$TMPDIR`, `$TMP` or `$TEMP` as that directory as well
(`battleToolInput`). The refusals below and a winner's history both name temp files as
`$TMPDIR/…`, so models pass that to file tools too. Taken literally, it was a `$TMPDIR` folder in the
worktree: a read missed what the shell wrote, and a write there joined the side's result and, through
a vote, the user's project.

Keep the shared-temp restriction out of the system prompt. A denied write names the path it refused
and the side's `$TMPDIR`, and a shared temp write says to use the same name under `$TMPDIR`: told only
to "write in your own folders", models retry the write in other forms. A denied read says other
Arena worktrees and other sides' temp directories are closed. Do not include absolute rule lists: they expose home-directory paths to
transcripts and research uploads. Shared temp writes can otherwise overwrite the other side's work.

Prepare and prompt both sides concurrently, each with its own host repository, session and worktree.
Use copy-on-write host clones where the filesystem supports them.

Contestant subagents share their parent's worktree and run in the background when the call sets
`background=true`. Give independent children separate file scopes so they can work alongside the
parent. Core can end the parent's run before its children and wake it in a new run for each result.
The side's prompt fiber therefore follows those runs (`awaitChildren`) until the parent is idle,
no child works, and every result has reached the parent. Join with `prompts.join`: `prompts.loop`
on an idle session pays to answer the last message again.

The session's latest run decides how a side did, not the first one that failed. A child's result or a
steer queued behind a failed run starts another run before the failure reaches Arena, and that run can
compact and finish the work. Arena once waited for such a run and still ended the side with the old
error, after minutes of good work (#535). So a side whose session recovers goes on, and one with
nothing queued ends and offers Retry. A second failure ends the side with its own error, and a run
that had nothing to do changes nothing (`latestRun` in `session-runtime/projection.ts`). A content
filter's refusal of the main agent is the exception: it always ends the side, whichever run it
stopped and whatever ran after it. A refused child fails like any other child: its parent gets the
error and goes on. Retry judges the run that decided from its stored error alone, so a vendor patch
stores a stream that ended early as `provider.incomplete-stream`, apart from malformed output
(`core/src/session/to-session-error.ts`).

Allow five hours before cancelling a hung child and failing the side. Store the reason in its error
and the engine log, and let the battle reach a decision. Do not show a countdown. Leave out the time
any session of the side shows **Waiting for network**, or waits for a sign-in or the terms: that is
the user's machine or account, which a side's main agent waits out with no limit. Counting it failed
a side after a child's four hours offline as "background work timed out". A session shows that wait
only between reconnect attempts, so treat the side as paused until a minute after the wait was last
seen (`CHILD_WAIT_PAUSE_HOLD_MS`), or the attempts of one outage count.

Stop, early selection, terminal parent failures, and Send now cancel outstanding children. Core
has no combined cancellation call, so `cancelRun` interrupts each child and cancels its job. Keep a
cancelled result in the parent's history: it was promised a notification, and Send now or Retry
resumes it. Hold the parent's wake (`SubagentHold.hold`) until its next prompt or loop so cancellation
cannot spend another model request after Stop. Wait for cancelled children before finalization
(`settleChildren`), or a late result can arrive after the final Git state was captured. See
[Gotchas](#gotchas) for crash recovery limits.

The contestant instruction (`contestantSystemInstruction`) rides on the user message as `system`,
and each request builds its system prompt from the latest user message. The system text heads the
cached prefix: when it changes mid-turn the provider re-reads the whole conversation uncached, and a
message without it leaves the contestant without its instructions. So a user message added in the
middle of a turn keeps the system the turn already sends:

- A child result copies the system of the parent's last user message, none included
  (`tool/task.ts`). A single-agent turn in the canonical session follows the winner's grafted
  prompt, and that prompt's contestant instruction is wrong for it.
- The follow-up after automatic compaction copies the system of the prompt the compacted request
  answered (`session/compaction.ts`). The compaction message itself carries none, since only the
  summary request reads it.
- A reply or a steer reuses the system the run's first prompt carried (`startedSystem`). A cold
  side's staging note stays after staging finishes: an instruction built again would leave it out.
  It is reused only while a fresh build, with or without that note, gives the same text. Preview
  routes live in the engine process, so after a restart the stored preview URLs can be dead, and
  the reply takes the new ones at the cost of one uncached request.

The local OpenCode HTTP server is not an Arena client API. In Arena mode the daemon authenticates
all session and orchestration calls with its private control token, while the OpenCode process keeps
only a one-way verifier. The renderer and browser QA harness continue through the daemon protocol,
and contestants receive neither the token nor an alternate prompt endpoint. Direct prompts to an
unresolved contestant or an active canonical battle session are rejected even when they arrive
from the authenticated daemon. The authoritative route policy and public exception are documented
in [Security](../SECURITY.md#agent-duel-control-plane).

The same guard (`protectedSessionMutation` in `server/server.ts`) refuses every other change to
those sessions, including an agent or model switch. The daemon reapplies the stored agent and model
on every resume, so reopening a chat whose battle waits for its vote sends both. The guard answers a
switch that names the current value with 204 and does not forward it, because upstream's agent
route appends an `agent-switched` row even when nothing changes. A stored value can still differ
from the session's: a chat migrated from 1.x has no model on its session, since 1.x passed it per
prompt. Resume then keeps the session's value and the chat opens for the vote; the daemon session
holds the refused selection and applies it before its next agent, model, or prompt action, which
the guard lets through once the battle is resolved (`DeferredSelection` in `v2/configuration.ts`).
A chat saved before chats became Arena-only stores the OpenRouter model it first ran on, and
`arenaModelRef` refuses any model but the two sizes. Resume skips that model and its variant and
keeps the session's own, or gives a session with no model Arena Medium, so the chat still opens
(`applyResumeOverrides`).
An explicit agent or model choice drops the matching deferred part when it is called, and selection
writes run in call order ([Battle off](#battle-off)), so a deferred value never lands after the
user's choice. The dropped part comes back when the newest choice for it fails, also when several
choices overlap and Arena refuses them all.
Filling a missing model is a change like any other here: the transcript projection gives user rows
the session's model, so a fill moves the canonical transcript hash. The guard refuses with 400 and a
`message`: the generated client keeps an error body only for a status the route declares, every
session route declares 400, and a 409 reached the app as a bare `UnexpectedStatus: 409`.

**Finalize** (`finalizeSide` in `arena/service.ts`). Each side settles on its own. A side waits for a
background command its contestant started, as it waits for background child agents, until the
command's result reaches the contestant, so a build or test that outlives its call is part of the
answer the user votes on. A command listening on a port is a server: it does not hold the side and
stays available for Preview under the
[contestant environment lifetime](#the-canonical-spine-and-contestant-environments). A command the
contestant started with `persistent: true`, such as a watcher or a desktop app, does not hold it
either: the contestant says it outlives the answer. The same rules cover a child agent's commands, so a child reports when its turn ends instead of holding its report
until they do (`childReportsWithoutCommands`). The side stops
waiting for a command still running an hour after it started, which may never end, and for a finished
command whose result has not arrived a minute after it exited. That minute counts from the exit, so a
command that ran past the foreground limit still holds the side while its result is delivered. The model is told it will be resumed
with the result, and builds and test suites often run past ten minutes, so the running limit is longer
than the foreground limit. The side does not wait at all for a command
that died with an earlier engine: Core keeps its job list in the engine database, so after a crash or a
forced stop (seen on a Windows dev-stack quit and a macOS kill), a resumed side still finds the job,
running or finished with its result undelivered. Nothing will end it or deliver that result: Core does
that only in its own restart recovery, which the Arena engine does not run. A job whose shell the
current engine does not have is not waited for (`pendingShellsOf`).
Stop ends session-owned shells. Once the side closes, drop
its background shell notifications; they must not change a reviewed answer or enter the winner's
history on a later turn. A contestant's foreground shell defaults to two minutes when the timeout is
omitted or zero, and an explicit positive timeout is honored up to the ten-minute limit. Core moves a
foreground command that outlives its timeout to the background, where the side waits for it like any
other.

Once a side's result is saved, the engine closes its folder (`releaseFinishedSide`), which ends the
MCP and language servers the contestant started instead of leaving them until the vote. Its dev server
runs in the process daemon and stays for Preview. A reply opens the folder again, so an MCP server
starts afresh for it and keeps nothing from before. This happens before the side is marked finalized,
which a reply waits for. Where there is no daemon (Windows), or it could not be started or reached, the
folder starts its commands itself (`Shell.hostsRunning`), so one still running keeps the folder open
until the vote. Unloading an idle chat skips such a folder too.

Terminal state and the actual Git state are recorded under the generation's private battle refs, and
numstat is stored. Every saved result is `applicable`, since where a winner's history went is the
vote's [review](#the-review): `baseIsAncestor` only records whether the contestant's `HEAD`
descends from the frozen head, and only a failed setup or an unsaved result is `blocked`. A reply
or Retry keeps the earlier attempt's result, marked `unknown` from when its contestant starts until
its own is saved: that save moves the same refs on, and the app shows the result meanwhile. Check
`hasCurrentResult` before applying a result or treating a worktree as saved. A
companion private ref transports the final index tree. Recording must preserve empty and multiple
commits, commit-plus-residual state, and the index and dirty working tree; Arena does not add a
wrapper commit to the developer-visible history. A dev server or build watcher the contestant left
running is paused (`SIGSTOP`) while the result is read and resumed afterwards: one that keeps
creating and deleting files fails nearly every `git add`, and killing it would take the preview the
voter opens. Groups with a controlling terminal keep running, since stopping a terminal's job
suspends it in its shell (`pauseOwnedProcessGroups` in `arena/services.ts`). Untracked dependency and cache folders
(`node_modules`, `.venv` and the like, at any depth) are not part of a side's result: the
contestant's own repository excludes them, because a project that ignores only its root
`/node_modules` would otherwise count a tool a contestant installed under `qa/` as its change and
apply it with the win (`DEPENDENCY_FOLDERS` in `src/worktree/index.ts`). A name the frozen base
already holds is not excluded: a committed `node_modules`, or an untracked `__pycache__` the
checkout does not ignore. The contestant is checked against the base, and in a committed
`node_modules` the exclude would drop a new package's files while its edits to tracked ones still
apply.

Two states a side can leave behind have no snapshot in Git, and a save that failed on them failed on
every Retry too. A file the system refuses to read, or a folder it refuses to open, stays
out of the result and is named in the engine log. A file of the battle base among them keeps the
version the side staged, or else the one the battle started with, the developer's unstaged edits
included: a missing or older one reads as the side's change, and the vote would take it from the
developer's checkout. An entry the side brought back to `HEAD` by unstaging does not count as staged.
Edits the side made to it without staging them are only in its worktree. Unreadable ignore rules
(`.gitignore`, `info/exclude`, a `core.excludesFile` in the project) still fail the save: without them
Git lists ignored files such as `.env` as new. Each Git command that reads the rules is checked, since a
process of the side can lock them during the save.

Windows also refuses to read a file another program has open, and Git reports both the same way. The
save opens the file itself, where the two have different codes (`refuses` in `arena/git.ts`). A file
in use is never left out, since its edit would be lost. The save waits two seconds for it, then asks
Windows which programs have it open (`arena/held-files.ts`). When the side's own commands started all
of them, by their markers, the save ends them and runs again, so a dev server that locks a file loses
its preview. Any other program may hold the developer's unsaved work and is never ended. The side
stays in its save, its run has `waitingForFile`, and the app names the program to close
(`finalizeWhenPossible`). The message names no file, as it is often one the developer never opened:
the Unity editor locks `Temp/UnityLockfile` and more like it, while Word, Excel and PowerPoint share
their documents and block no save. The engine looks every second and saves the side by itself once
the file is closed, so there is no Retry meanwhile. The finished side can be picked, and Stop ends
the wait. An engine that quits while it waits saves the side at the next start, or waits again. When
Windows names no program, or the save fails for another reason once the file is closed, the side
fails and Retry saves it again. Git for Windows also stages the tracked files of a folder it cannot
open as deleted, from its cache of folder listings, so the save turns that cache off once it sees
such a folder.

A merge, rebase or cherry-pick left in conflict is saved with its files as they are on disk, markers
included, while the index tree gets `HEAD`'s version of each conflicted file: the winner's markers
arrive as unstaged edits, not staged as if resolved. The run records the files (`unmergedPaths`) and
the pane names them. The merge itself is not part of the result. It stays open in the worktree for a
reply, and the checkout gets no `MERGE_HEAD`, which would hold up the next battle. Both rules are for
contestants' worktrees only (`unreadable`, `sideResult` in `arena/git.ts`): the developer's
checkout still refuses a battle in either state. A kept winner's worktree with something unreadable,
or a file in conflict only since the save, never counts as matching its result, so an idle cleanup leaves
it alone. The next send still releases it, and what the result left out goes with it.

When both are in, the
turn becomes `awaiting_vote` and the comparison starts in the background
(`startUtility` in `arena/service.ts`). A failed side skips comparison generation; see [review behavior](#what-this-is-for). A failed
comparison never blocks a vote.

A side's changes are measured from the base, except for a side that moved to another branch whose
history leaves the base's, such as an open PR's tip (`changesFrom` in `finalize`). That side wins as
its own branch and leaves the battle's branch alone, so it is measured from where the two histories
meet. Measured from the base, it was credited with undoing everything the base gained after the
branch forked. When the developer's checkout had uncommitted work, that start is the meeting commit
with the work merged onto it, kept under the run's `-from-` ref: `git checkout` carried the work to
the other branch, and measured from the bare commit the side was credited with it. Work that does not
merge onto that commit leaves the bare one. Files changed, the difference summary, the pane totals and the metrics use that
commit, and the summary is told which files the base changed since, so their A/B differences are
not read as edits. An opened file still shows the base as its one original. A side still on the
battle's branch or detached head is measured from the base, because winning moves that branch,
rewinds included.

## Blinding

A contestant's identity is hidden until the vote lands, and it leaks from more places than the model
field. Each layer has its own file:

- **Assignment** (`arena-service/src/assignments.ts`) — in hosted mode the model pool and
  assignment mapping exist only on the server. The desktop cannot derive the private profile from
  an assignment id, and assignment creation accepts no client-directed model exclusion because
  repeated exclusion draws form an identity oracle. Context and output limits stay private too:
  their numeric combination can identify a contestant.
- **Request** (`arena-service/src/openrouter.ts`) — the desktop can request only the neutral
  `contestant` model. It sends the assignment id and owning scope id through the daemon's
  capability-gated Arena proxy; the Arena process never receives the account session. The control
  plane authenticates the account, requires an exact unresolved account/scope/assignment match and
  then inserts the stored OpenRouter slug, price ceiling, provider policy, and `high` reasoning
  effort. For an `anthropic/` slug it also adds a top-level `cache_control`, because Anthropic
  caches a prompt only when asked. It skips requests without tools (compaction summaries and
  titles), whose prefix nothing reads back, and bodies that mark their own cache breakpoints. It
  drops `temperature`, `top_p`, and `top_k` from every request: the engine sets them without knowing
  the model, Claude and OpenAI's reasoning models accept none of them, and under the pool's
  `require_parameters` OpenRouter would refuse only those draws, which also reveals them. It sets
  `session_id` and `prompt_cache_key`, replacing any the engine sent, so the throughput sort keeps a
  conversation on the provider that holds its cache. A battle side keys on its assignment id. A
  single-agent chat draws an assignment per message, so it keys on a hash of the account and session
  that stays the same across the chat. The same refusal rule applies to both fields, and the catalog
  check cannot see it: run `probeRouting` (`arena-service/src/openrouter.ts`) on a pool before it
  ships. When a Gemini continuation replays signed reasoning, restrict it to the provider that
  issued the signature: Vertex rejects signatures from Google AI Studio. Seal the signer from the
  upstream response with the reasoning. If no replayed signature has a recognized signer, keep the
  assignment's routing policy. This also applies to envelopes issued before signer tracking. A
  history signed by both providers keeps only the newest signer's signatures and pins to it.
  Both pins leave OpenRouter nowhere to fall back: `session_id` holds a side on the provider that
  first answered, even when that provider's shared pool answers 429 for minutes while the model's
  other providers are idle. So a 429 or 503 from the provider a call went to gets one retry with
  that provider in `provider.ignore`, without Gemini signatures (`arena-service/src/provider-fallback.ts`).
  OpenRouter then holds the session on the provider that answered, so the side's later calls stay on it
  and off the busy one. If OpenRouter reports that the account's data policy excludes every fallback,
  the engine retries the original route with its usual backoff and retry limit.
  Encrypted reasoning payloads pin routing to the endpoint that produced them, and that endpoint
  may not accept file input. A request with `file` or `input_file` parts goes out with its pins,
  since most endpoints take files and the pins keep the reasoning. If OpenRouter answers
  `404 No endpoints found that support file input`, the proxy sends it again without the restored
  encrypted payloads and signatures and without the Gemini signer pin, on the assignment's own
  routing policy. If that is refused too, it asks the file parser to read the PDF with `mistral-ocr`
  (`arena-service/src/file-input-routing.ts`). Claude goes straight to OCR and keeps its reasoning:
  a tool call must get its redacted thinking back unchanged. Once a step gets an answer, the proxy
  remembers it (`arenaFileInputSteps`), so that side's later file requests start there instead of
  paying for the refused attempts again; a remembered OCR step is never replaced by the earlier one.
  The parser's `file` annotations never reach the engine, since only a side whose PDF was parsed
  gets them. Stored history keeps its envelopes, and requests without file parts keep their pins. The assigned model and attachments stay unchanged, and
  clients still cannot enable plugins themselves. Do not use this fallback for an already enabled
  OCR parser, a content refusal, or an error in model output.
  Gemini Carbon on Google AI Studio sometimes refuses a request that
  ends on plain-text tool results with a bare 400 `INVALID_ARGUMENT`, and accepts the same text in
  an object. On that exact refusal the proxy wraps each plain-text result in the pending tool batch
  as `{"output": …}` and sends the request once more, before anything reaches the desktop
  (`arena-service/src/gemini-request-retry.ts`). AI Studio also rejects a request that ends in an
  assistant answer. On that refusal the proxy keeps the answer and its signed reasoning and adds a
  user continuation to the outgoing request. An assistant with pending tool calls still needs its
  tool results. Either correction can follow a file-input retry and runs at most once.
  Resolution disables further routing without deleting the assignment.
- **Keep-alive** (`arena/keep-alive.ts`) — preserve Anthropic's five-minute prompt cache during long
  tool, permission and child-agent waits by pinging waiting sessions every four minutes, for at most
  30 minutes. An answer still running after four minutes gets the same pings: the cache counts from
  when its request started, and a 20-30K-token answer takes three to seven minutes. Finished
  sessions waiting for a user reply get no pings. The engine cannot know which
  contestant is Claude: the service forwards only `anthropic/` chat completions and returns the same
  empty 204 for every side, including a refused ping (`arena-service/src/keep-alive.ts`). Pings carry
  `max_tokens: 1`; zero is ignored by OpenRouter and runs a full answer. Keep them out of transcripts,
  generation metrics and stream progress. A failed ping gets one retry. Deploy the cloud's updated
  arena-service before desktop: a proxy without the response header disables pings until restart.
  The hosted daemon router must allow `x-arena-keep-alive` in both directions; BYOK skips that router
  and cannot prove the hosted path.
- **Response** (`arena-service/src/openrouter.ts`) — before bytes return to the desktop, the control
  plane strips model, provider, fingerprint, OpenRouter metadata, and cost, replaces the generation
  id, and collapses upstream failures to a generic error. The local proxy repeats the scrub as a
  defensive boundary. The shared service seals reasoning text, summaries, signatures, and encrypted
  provider blocks before they leave the cloud (`arena-service/src/reasoning.ts`). Each reasoning
  chunk still crosses the stream, with one neutral `Thinking redacted` marker and opaque continuation
  envelopes, so thinking does not trigger the model-idle deadline. Replay structured provider
  blocks and preserve plaintext from chunks without them. Replaying both copies of a structured
  chunk grows the request and can change the cached prefix. Tool continuation must not see the
  marker in place of its reasoning.
  With `uniformThinking`, off by default, every chat stream shows thinking in the same shape. It opens
  with the marker, leaves out chunks that show nothing, and sends an empty marker every 30 seconds while
  the provider sends only those. Each reply carries an envelope with its first output, first tool call and
  finish, compressed and padded to 8 KB for the first, 2 KB for the others, or double that until it fits.
  A step adds 14 to 17 KB of them to the later requests of its tool loop, so past 2 MB of request the
  sizes drop to 1 KB and 512 bytes. A service from before this option drops such an envelope, so a
  rollback costs the running turns their reasoning. With the option on, the
  engine's `ttftMs` times the opening marker, not the model. Turn it on only once every supported desktop
  ignores the marker in `showedOutput`; an older one counts it as output.
  Envelopes are authenticated against the account, scope, and assignment using a key derived from the
  service's OpenRouter key. The service drops an envelope that does not open instead of failing the
  request. Reasoning never carries into a later battle, even if both contestants have the same
  opaque model ID. New-assignment forks and winner grafts remove expired envelopes from their
  copies; the source keeps its state for recovery. This changes provider state in the copied rows
  and the new canonical transcript hash recorded after promotion. Do not migrate existing stored
  history or strip envelopes when saving a message.
  Keep envelopes throughout one assignment's tool loop and retries, including Retry after an engine restart.
  A running turn loses its sealed reasoning when the key rotates; cloud instances must share that
  key. BYOK sealing provides no secrecy from the user who owns that key.
  `Thinking redacted` is display text: never turn it into a reply or retain it as reasoning in a
  compaction checkpoint. Omit assistant requests containing only the redaction marker, since
  Moonshot rejects an empty assistant message. Preserve cut-stream text, interruption notes, and tool order.
  The small Core vendor patch in `session/runner/to-llm-message.ts` enforces those marker rules; keep
  it when updating the vendor. Core's compaction text has dropped all reasoning since OpenCode 2.1.
  Provider replay data lives in `native` on messages and parts since 2.1 (`providerState` and
  `state` before it); the `/api` sanitizer drops all three.
  Runtime-only usage can continue through the transport, but the telemetry copy never persists
  generation request bodies because system prompts and tool
  schemas can fingerprint the provider. It drops per-side token counts, native finish reasons,
  provider-specific reasoning metadata, identity fields, and raw upstream errors from stored
  responses, and rewrites provider-shaped tool-call ids before saving response artifacts. The
  control plane holds generation usage, cost, and finish reason and returns them only with the
  committed resolution. It also stores the provider that served each call and OpenRouter's own
  generation id, neither of which a response or the reveal returns. Usage keeps OpenRouter's account
  charge in `cost` and, when supplied, the provider's `cost_details.upstream_inference_cost` as
  `upstreamInferenceCost`; the desktop then records both in the research metrics. Local-store startup
  removes those fields and request/response artifacts from legacy unresolved battles; resolved
  history already exposes the contestants by design.
- **Session data** (`arena/privacy.ts`, `arena/v2-privacy.ts`) — keep each active assignment's
  canonical Core history intact for provider replay. Blind the native `/api` JSON and SSE boundary, the Arena recorder, and public
  transcript projections. Remove provider state and identity metadata, redact reasoning, zero usage
  and cost, flatten provider errors, and blind tool-call IDs by assistant message: some providers
  start again at `read_0` on every step. On outbound replay, keep the first occurrence of each ID
  and rename later collisions with their results, including in already-blinded history. Never run the
  native sanitizer over `/arena` responses: resolved battles deliberately reveal identities and
  costs. Stable streamed part IDs and UTF-16 delta offsets let clients assemble live updates;
  native exports do not define those stream IDs.
- **System prompt** (`arena/engine-runtime/plugin.ts`) — every `arena` session, contestant or
  single-agent, gets a fixed identity instruction. Replace upstream model branding before a request
  leaves Core. The text is static because assignment-derived instructions would differ between sides.
- **The judge** (`arena/comparison-activity.ts`) — sees each side's visible text, its developer's
  messages, and a line per action: commands with their exit codes and up to two result lines, file
  paths relative to the worktree, never a file's contents. Each assignment ID and model slug is
  replaced wherever it appears in that text (`hiddenFromJudge` in `arena/service.ts`), since a
  command, a commit message or an answer can quote them. Reasoning is excluded deliberately: it
  dwarfs the visible text and sends the comparison model after differences that exist only in
  private deliberation.

A BYOK build runs the same layers, so the UI, the stored records, and the judge are blinded the
same way. The user owns the key, routing process, and SQLite mapping, so these layers cannot hide identities
from them. Treat BYOK blinding as a UI convention, and never upload a BYOK
vote.

The comparison uses base-to-agent changes, direct A/B differences, and each side's activity: what it
did in order, computed facts, its earlier answers and its final answer. It uses the dedicated
`POST /api/arena/comparison` route, which accepts only the expected single-message payload for an
unresolved battle scope and picks the model in the service (`arena-service/src/utility-model.ts`):
Qwen 3.8 27B on Cerebras with low reasoning, and on any failure status or network error, DeepSeek
V4.1 Flash on Baseten with reasoning off. Baseten ignores `effort: low` and reasons for thousands of
tokens, so DeepSeek runs without it. The comparison record keeps the first choice in `model` and the
model that answered in `resolvedModel`. There is no generic or unassigned comparison path through
the OpenRouter proxy.

The Commit and Create PR buttons get their text from the same model through
`POST /api/arena/metadata` (`arena-service/src/metadata.ts`), never from an agent, and so do the
name the Create branch dialog offers and the title of a chat started with Battle off or whose first
battle ended without a comparison. The daemon sends the engine's `/arena/metadata` route the kind,
the file list and patch (for a branch name, its uncommitted changes, with the chat's title only when there are none; for a chat
title, the start of its first prompt), and the project's own instructions from Project Settings; the
service builds the prompt around them, so the route is not a general model endpoint. It takes at
most 60,000 characters of changes and 1,000 of instructions, caps the reply, folds a branch name
into the slug the desktop accepts, and allows each hosted account 60 requests an hour of each kind,
so branch names never use up commit messages; a BYOK build runs it on the user's key
without a limit.
Any failure, a missing control-plane route included, gives a fixed message such as `Update 3 files`
(`git-metadata-generator.ts`), so a commit never waits on the model; the branch dialog stays empty.
Deploy the control plane with the route before the desktop release that calls it.

Keep complete small changes grouped by agent against the base. Do not collapse shared work
or add a third A/B view when both base patches fit: extra directions can reverse attribution.
For large changes, keep base-to-result changes alongside direct A/B differences. The base
establishes who changed what and exposes shared mistakes; A/B differences keep a small divergence
visible beside large generated files. Over the budget, files share it by weight (tests half,
lockfiles and snapshots a quarter), a file that needs less leaves the rest to the others, and a
cut keeps changed lines over context and whole lines from both ends. An even split once cut both
agents' implementations to their first and last lines while four test files took two thirds of
the evidence; with only git activity left to compare, the report compared commits and pull
request checks. A later turn also gets the request before it and the answer it accepted: a prompt
such as "sounds good, do it" names nothing, and the plan it follows does. A side's activity and answers never establish who changed what: from the
second turn on, each contestant's history holds the earlier winners' work as its own, so its text
can recap code it never touched, and a judge that read the recap as an edit credited that side
with the previous winner's work. A later turn's request therefore names the files the chat
changed before it and neither side touched in it, computed from the first turn's base, so a
recap meets a fact about that file. It repeats the attribution rule after the sides' sections,
because they come last and end on each side's own account of its work. Compare complete JSON before
budgeting, preserving numeric tokens and duplicate keys. Match array records by id only when both
arrays have unique scalar ids; otherwise retain positions. A missing excerpt is unknown. File
equality and equal record counts do not prove correctness or preservation against the task. A
complete computed comparison can establish file-specific facts without sending the raw contents.
Summarization alone is not missing evidence: warn on live and archived summaries only when
comparison details were omitted. Preservation claims must stay scoped to the file and side
actually verified. Use one utility request; increase evidence quality before adding model passes.

## Resolving

- **Vote** at `awaiting_vote` applies that side, and only a side whose result can be chosen
  (`canVote` in `arena/domain.ts`), so a failure is never voted for. A vote while the other side
  failed still applies the chosen side, but it compares a result with a failure, so it does not
  count: the turn and its battle metrics carry `voteDiscardedReason: "contestant_failed"`, the
  metrics row has `won` false on both sides, and the research upload carries both
  (`voteDiscardedReason`). Analysis and the leaderboard drop any battle where a side
  failed. The control plane's resolve route records only `select:<side>`; it takes no other field.
- **Accept** at `awaiting_vote` is the vote for a failed side, sent with `acceptFailed` so a window
  that has not heard of the failure cannot apply unfinished work with a plain vote. It is open for a
  side that ended in error with its result saved (`canAcceptFailed`): its worktree and transcript as
  they stood at the failure. A side whose setup failed can hold edits no contestant made, and a side
  whose result could not be saved has at most an earlier attempt's commit. It applies like any
  winner and carries `voteDiscardedReason` too, so it does not count. The turn and metrics also name
  the side in `acceptedFailedSide`, because `voteDiscardedReason` alone also marks a vote for the
  finished side. While the other side still works, the same result is reached through Stop and Keep,
  which sets the same field, asks the same confirmation, and says first that it will not count.
- **Early vote** while still `running` claims the resolution, then cancels the loser in the
  background until it reports terminal. Ties are rejected here — a tie needs both results. The
  early choice asks before sending one, since the other side's work is gone the moment it lands.
  Send the revision shown for votes, Keep and Discard. Retry or a reply can reopen a side before
  the click reaches the engine, even without a state change. A normal vote never cancels a run.
  If the other side finishes during the reveal, record the same choice as a normal vote.
- **Tie** applies **A**, deterministically (`voteResolution` in `arena/domain.ts`), so it needs two
  results that can be chosen (`canTie`). Over a failed run it would record a vote for a failure
  and put that run's unfinished work in the checkout.
- **Discard** is open at every vote and after a stop (`canDiscardBattle`); the app offers it at the
  vote only once a side failed (`canDiscard` in `packages/app/src/arena/decision-state.ts`). The control plane records
  `discard`, not a vote, and the checkout is left as it was. A discarded battle reads the same in
  `resolution` wherever it happened, so the turn and its metrics row carry `discardStage` (`vote`,
  `stop`, `recovery`, `archive`) and, when the voter gave one, `discardReason`. The last two stages
  are not the voter's verdict on the results; drop them when reading discards as one. A discard
  writes its metrics row at once. A comparison that finishes keeps its report. One the service refuses,
  because it already holds the battle as discarded, reads as `skipped` rather than as a failure to
  retry. A discard grafts nothing, so the chat's session never holds its prompt: the history item
  carries it, and the app shows it as a prompt row with the discarded card under it
  (`projectDiscardedArenaPrompts`). The next battle's agents do not see the discarded turn.
- **Stop** moves to `awaiting_stop_resolution`, where the choice is discard, A, or B (`stop` in
  `arena/service.ts`). The engine records a side chosen there as `stopped` with `apply_a` or
  `apply_b`, but the app never shows the difference: the pill reads `Choose`, the result `Won`, as
  at the vote. The owner wants a battle that was stopped to read like one that ran to the end; only
  a discard reads differently. Do not bring back `Keep` or `Kept`. Stop acknowledges the durable
  claim before canceling agents; a repeat returns the current state. That claim skips comparison
  in the same write, so the decision never promises a report and a restart cannot offer to retry it.
  Keep “Canceling agents” in the stopping bar until the prompts settle. Core acknowledges an
  interrupt before its runner has unwound: `cancelMs` measures the calls, `cancelWaitMs` the wait
  after them. Neither is part of the time spent saving the result. After ten seconds, offer Discard
  and keep it available if the watchdog moves the stop to recovery. A side whose prompt has not
  settled ten seconds after the cancel is cut off: Stop runs the watchdog's recovery at once
  (`OPENCODE_ARENA_STOP_SIDE_GRACE_MS`), which keeps a side that had finished. A command the cancel
  cannot end, such as an ssh that outlived its kill on Windows, otherwise held the stop for the
  watchdog's two minutes while the app offered only Discard. Stop bounds cancellation and lets
  each side's result save run to completion. Saving can take minutes on a slow drive. Once the
  watchdog is due and both prompts have stopped, it offers the existing Choose action for a saved
  side while the other side keeps saving. Choosing or discarding interrupts the outstanding save.
  Startup resumes unfinished saves in the background so another chat can open while Git waits.
  Keep the existing bounds on recovery probes and worktree cleanup. If opening a folder times out,
  leave its Git discovery running. A timed-out read that records the folder as outside a repository
  would leave it in that state until the engine restarts. Keeping a side
  when the other had already failed, rather than merely stopped, carries the same
  `voteDiscardedReason`, so metrics do not file it as a win.

  A worktree removal that fails (for instance on a Git timeout) leaves the run marked
  `cleanup_failed` and schedules a background retry (`scheduleFailedCleanupRetry`) with backoff
  under the background repository lock, so the folder is removed once Git works again instead of
  waiting for a restart or the next send.

  The watchdog and Discard wait two seconds for the fibers they interrupt, then recover without
  them. A fiber wedged past that is marked abandoned (`TurnWork`), and every store call and Git
  step it reaches afterwards ends as an interrupt, so it cannot write over recovery. Fork a turn’s
  work with `forkTurnWork` so it carries that mark.

  The app waits two minutes for a Discard. At 90 seconds the engine cancels a Discard still
  queued behind recovery. Once the engine starts saving the request, keep the ballot closed
  and let the discard finish in the background even if the client stops waiting.

**Applying** starts with a durable choice. A regular vote records the resolution and enters
`applying` in one compare-and-set. Acknowledge votes, kept sides, and review answers after that durable claim
(`applyInBackground`); Git work can exceed the client's wait. The feed carries progress and failures,
including `application_failed` and `canonicalization_failed`.

Keep the battle open during application, then collapse it to the kept answer. Every answer in an
Agent Duel chat sits after an avatar column and opens with a head (`ArenaTurnHead`, placed by
`arenaTurnHeads`): its author's avatar in the column and the name beside it, 16px above the answer.
A kept answer's avatar is the winning model's vendor mark, alone, with only its name beside it. The
battle's result closes the answer instead, at the right end of its footer on the chat's right edge
where the prompt ends (`ArenaBattleResult`, keyed by `arenaTurnHeads`' `ends`): `Claude Opus 5.5
[Won] vs GPT-6.1 Sol · Show battle`, the tag tinted in the kept side's colour, or `Tie` or `Chosen
early`. A side chosen at a Stop shows `Won` too, with nothing about the Stop (see **Stop** above).
A side kept after the other failed shows `Won`, with `Vote not counted` when the vote was discarded. Every kept side gets it
(`battleKeptSide`), on the footer of the kept answer's last text, so replies sent inside the battle
share one result. An answer stopped before it wrote any text has its footer on its last run of work,
so the result goes there; one stopped before it did anything has no rows, and its result stands
alone under the prompt, where a battle that kept nothing puts its own. On a narrow window it wraps
under the footer, still at the right edge. The owner wanted the head to say who answered and the
battle to show where the turn ends; the result in the head, above the answer, was turned down. A
plain turn shows the agent glyph and `Agent`, so a battle turn is told apart by its logo before a
word is read. Name both models: with only the winner the reveal was half a reveal, and the other
contestant left no trace in the chat. Two stacked avatars, and the wording `X over Y`, both read
worse in review. Rows before the first loaded prompt get no head and no result until their page
loads, since nothing yet says whose answer they are. A battle that kept no answer (discarded at the
vote, after Stop, after a restart or from the archive) is its result alone, at the same right
edge, with no avatar: **Battle discarded**, both models and Show battle (`ArenaUnkeptResult`); a
battle that could not start says so the same way with **Retry**.
Neither is a card: the boxed summary main drew read as an object dropped between turns. The chat after a battle sits on the battle's rails (`agent-stream/arena-row-layout.tsx`):
every prompt, a plain turn's and a steer's as well as a battle's, keeps its bubble at the battle's
right edge (`ArenaRow` `prompt`), and the rest
keeps the reading width from the same left edge, so nothing moves sideways when a battle closes. A rule goes above each turn's
prompt after the chat's first row, live battles' included, never between a prompt and its answer:
under the prompt it read as the previous answer belonging to the next prompt. Show battle opens the
battle in place of its kept answer (`shown-battle.ts`, `arenaKeptAnswerRowIds`), with the vote's
names in place of Agent A and B and its review under them. It ends with the decision row as it was
left (`ArenaPastDecision` in `decision-bar.tsx`): the same three buttons, the one taken marked and
a side not taken gray, as in the pill held after a vote, with Hide battle at the row's end. It also retains the transition report.

A battle chat's header names the project only, with no rule under it: the battle's prompt heads the
page. Commit shows once a battle is decided, and the editor, environment, scripts and changes sit in
the overflow, where a narrow header puts them anyway (`useArenaWorkspaceHeader`). Its Environment
item opens checkout and environment details.

Show recorded setup and application operations in the conversation. Hide panes, replies, and early
choices until setup finishes, including copying that overlaps model startup. Keep Stop available
from the running state; it aborts copying. Keep completed steps beside concurrent active steps,
show elapsed time, and reserve timeline height. Failed or interrupted steps get no completion check.
A retained winner with live services does not prove cleanup. Preserve completed transitions in the
report; ordinary background preparation stays silent while failures remain visible.

Apply the Git state captured at [Finalize](#a-turn). Include every branch, tag, and remote-tracking
ref the winner moved, its own branch included; the run's permanent ref holds its real `HEAD`.

Git leaves ignored files behind, so after the promotion the vote copies the winner's ignored `.env`
and `.env.*` files into the checkout (`arena/dotenv-carry.ts`). A contestant that wires up a service
writes its address there, and without the copy the next pair started without it ("MONGODB_URI is
not set"). A file the checkout lacks is written, unless the developer deleted it during the turn.
One it has takes the winner's changes only while it matches the turn's copy record, so an edit the
developer made during the turn stays, and only variable by variable: a contestant that wrote the
file from scratch with one line would otherwise erase every other setting. A variable the winner
dropped stays. `.envrc` never moves:
direnv runs it as a shell script nobody reviewed. Other ignored files stay in the winner's
worktree.

### The review

Plan every Git change before writing the checkout or refs (`planWinner` in `arena/service.ts`). Each
ref the winner moved is compared with the developer's repository now: what the agent did
(created, added commits, rewrote, deleted) against what the developer did in the meantime. The
rules live in `arena/branch-review.ts` and are the product decision.

Arena never removes the developer's work without their approval, and a backup does not count as
approval. It takes a proposal by itself only when nothing of theirs leaves: a fast-forward, a new
ref, the agent's commits replayed on top of theirs, or keeping their version. When it keeps theirs,
the battle card says so and names the battle ref that holds the agent's version. A remote-tracking
ref follows the agent forward or is skipped; the next fetch sets it anyway. A winner that left its
branch for a detached `HEAD` with new commits gets a new branch, the first free `arena/turn-N`.

Everything else stops the vote and parks the turn in `application_failed` with Git state `review`:

- Files where the winner meets the developer's uncommitted edits or new commits (one `@edits` item).
- A ref the agent deleted or rewrote, or a tag it moved, when that takes the developer's version away.
  A ref the agent only moved back, to a commit the developer's ref already holds, is not asked: the
  agent added nothing there, so Arena keeps the developer's ref and the card says so. The branch the
  trunk ends on is the exception, because there the rewind is likely the task ("drop the last
  commit").
- A ref both sides changed in a way that does not replay cleanly. On the branch the trunk ends on,
  Git can keep both with conflict markers (`combine`); anywhere else only an agent can combine them.
- A branch another worktree has checked out. Taking it detaches that worktree at its commit.
- A trunk that moved to another branch while the battle ran (`@switched`, asked alone before
  anything else is planned): another branch at another commit, or any other branch once the battle's
  branch is gone (renamed or deleted). The winner was built on the old branch, so measuring its
  files against the new one carries the old branch's own history along. **Apply to** the new branch
  replays only the battle's commits onto it and leaves the old branch as it was; commits that do not
  replay cleanly land as edits with conflict markers, never as the winner's whole copy of a file.
  **Switch back to** the old branch applies the winner there, as if the trunk had not moved. A gone
  branch has no way back: switching back would make it again at the winner's commit and leave the
  developer's own work on the branch they are on. A renamed branch still at the battle start takes
  the winner's commits as they are. A new branch at the same commit, with the old one still there,
  is not a switch; the trunk follows the developer as usual.
- A merge, rebase, cherry-pick, or revert in progress. This one is a wait, with its own callout.

All other items share one callout: the files, then
the branches with what happened to each, and three answers that settle every item at once. With one
item, the title, the buttons, and a bullet list of the commits an answer removes name that item. **Keep my
changes** keeps the developer's version of each item. **Apply winning changes** takes the winner's;
replaced values go under the turn's `replaced/` refs and replaced file edits stay on the safety ref,
which the card names. **Let an agent resolve** applies the winner with the developer's work kept and
conflict markers where files can hold them, then sends an agent what is left to combine
(`resolvePrompt` in `packages/app/src/arena/review.ts`), told to ask before it removes anything.
The prompt waits until that apply has settled (`heldResolveStep`), so the agent never edits the
checkout while Arena writes it, and a failed apply sends nothing.
It is always offered and is the filled button. The Battle switch is hidden while the review stands and comes back
where it was. Answers carry each item's fingerprint, so an answer given to a situation that has
since changed is asked again. Answers are stored on the turn and reused by every later plan, so the
`@edits` fingerprint names the content of each file, staged and in the worktree
(`editsFingerprint`), not only its path: a file edited again after "Apply winning changes" is asked
about again rather than replaced. A review that is still open when a single-agent turn ends is planned
again (`replanReview`), and one with nothing left applies. The winner's transcript is already in the
chat, so an agent in that turn reads that its changes are done; `unappliedWinnerNote` adds a
synthetic part to the user's message that says they are not. A system line was not enough: the
model trusted the transcript over it. The daemon keeps synthetic parts out of the chat.

Git application waits until every item has an answer. Apply the checkout and refs together,
rolling back a partial write on failure.
`holdWinnerRefs` opens one `update-ref --stdin` transaction for every other ref and stops at
`prepare`, which takes the locks and checks the values the plan saw; a ref that moved, or one
another Git process holds, fails there while nothing has changed. `promoteWinnerState` then writes
the checkout under those locks, and `commit` writes the refs. A refusal after the checkout is written
puts it back from the safety refs. If that undo fails too, the turn parks as `manual` with
`partial` set: the callout says the workspace is partly changed and offers only **Restore my
workspace** and Discard, and any retry or discard runs the undo again first (`restore_workspace`
mode of `retry_resolution`). Startup and Retry use the checkout recorded when the apply began.
A safety snapshot alone cannot tell which changes happened later. If the apply record is incomplete
or restoring a path could overwrite later work, leave the checkout and remaining refs untouched.
This includes ignored files on disk and files whose only copy is staged.

A contestant starts with a copy of the developer's ignored files, so a winner that stops ignoring
`.env` has that copy in its result, and the developer's own, in no snapshot, would read as a file the
winner adds. The apply does not write over such a file (`occupiedPaths`). It leaves the path out of
what it writes, and the index still follows the winner. The record names the paths left out, so a
restore neither removes such a file nor stops because its content on disk changed since. Where leaving
a path out is not enough, an ignored file where the result needs a folder or a folder of them where it
has a file, the apply stops before it writes anything (`write_over_ignored_files`).

The checkout branch and the switch target are never in the locked set,
which is what lets the checkout be written while the locks are held. Neither is the branch the trunk
is on when the winner moved or deleted it and then switched to another: Git locks `HEAD` along with
the branch it names, so that lock made every such vote and Retry fail on Arena's own `HEAD.lock`. It is
checked up front, and `commit` writes it with the other refs once `HEAD` has left it. A promotion that stops for any
other reason offers an agent too, with the reason in its prompt.

Copy the winner's transcript and retain its environment alongside Git application
(`promoteImpl` in `arena/service.ts`). The graft drops any partial remnant before copying, so retry
cannot append a second copy. Finish the graft before parking for review: a half-copy above later
user messages cannot safely be replaced. Use `unappliedWinnerNote` above while those files are unapplied.

A `conflicted` turn stays parked until its markers are cleared. Once application and grafting
settle, release the loser's environment, re-record the canonical transcript hash, and complete the
turn. Keep the winner's environment until its next send or cleanup.

While application is running, the composer accepts one prompt for the next turn. Send captures the
current Battle toggle, stops the retained environment as part of the human/agent environment
transition, then waits for the chat to become ready before starting that battle or ordinary
single-agent turn. A queued battle appears in the feed as Agent A and Agent B preparing, using the
same presentation as a new battle. A failed battle start restores the prompt to the composer; a
failed single-agent send stays in the queue for editing and retry.

## The reveal

`identitiesRevealed` in `arena/domain.ts` governs the public projection. Resolution reveals both
identities once either side has shown text, reasoning, or a tool call. A `Thinking redacted` marker
alone is not reasoning: with `uniformThinking` it arrives before the model answers. Two cases stay blind:

- A battle that failed during creation ends locally before the control plane answers. The chat
  shows **Battle couldn't start**; **Retry** sends the same prompt with a new pair.
- A discarded battle with no output from either side shows **Battle discarded**
  (`anySideShowedOutput`).

Resolve those assignments in the background to stop routing, without persisting their usage. For
other decisions, resolve on the control plane before recording the local choice. It accepts only
that assignment kind's decisions, and the first is immutable: a retry returns the committed
decision, which the desktop must honor. Write the resolution and revealed names together so no
unresolved record contains identities. The server retains assignments permanently, so an old
unresolved battle remains resolvable. Mask failed run text as "Contestant run failed", except for
approved neutral recovery messages. If the side's changes could not be saved, the pane says so
instead, or after that text when the run failed too. Rejected user keys have a BYOK-only message; see
[Bring your own key](accounts.md#bring-your-own-key).

Serialize decisions, Stop, Retry and replies per turn from admission through the local write or
run reset. Otherwise another window can reopen the battle while the control plane already holds
a winner. Save the pending choice without the vote token before contacting the control plane.
The engine owns the lock from that write through a client disconnect. If the response is lost,
the request can still commit after a read shows an open ballot. Invalidate its decision epoch
on the same assignment pair before reopening. The first write wins. A committed choice can be
read again without the vote token. An invalidated request cannot decide the next ballot.
Save the new epoch with the local unlock so recovery can repeat a lost invalidation safely.

On startup, check even ballots with no pending choice. An older engine could exit between the
remote decision and the first local write. Skip a battle another account started: only that account
can check it ([Accounts](accounts.md)). Reopen voting only when the control plane confirms
the pair is undecided. A recorded Discard can resume cleanup without contacting it. Offer
Retry resolution until the chat releases the turn, including when the turn already reads
`discarded`. Another turn can own the checkout after release.

An early pick still has to cancel the loser after recovering the saved decision. If both
sides are already saving their results, keep the reveal in memory so finalization can apply
the choice even if the connection drops.
Never reopen the ballot because a Git operation outlasted the client. Offer only Retry
resolution when saving a decision needs another attempt. After a crash, Discard and archive
can still meet an earlier choice. Finish it and tell the voter which side was kept. If that side's
latest result was not saved, nothing is applied (`gitApplication.state` is `blocked`) and the voter
can discard the winner. Archive waits for the result before closing the chat.

A committed `discard` has no side to honour. Every request that meets it must finish that discard
(`discardCommitted`), including after another window's Retry or reply claimed the turn back to
`running`. Stop those runs first. The discard also lands in `interrupted_recovery` and
`finalization_failed`, revealed as an aborted battle would be: the control plane will not accept an
abort over its committed decision.

`identity.name` is the profile's display name, which the app uses for vendor marks and labels.
The app receives no names before reveal.

## Battle off

The Battle toggle is per turn. With it off, choose **Medium** (the default) or **frontier**.
Medium shows **GPT Luna 5.6 Xhigh** and allows continued use without a rating. Frontier draws one
contestant from the battle pool and hides its identity until a thumbs-up or thumbs-down rating.
The question-mark control explains this before the user sends a prompt.

Each single-agent answer is headed by its model: Medium's always, a frontier model once rated, and
**Frontier** until then. The snapshot lists every single-agent turn of the chat by its prompt
(`singleAgentTurns`), the ones a fork copied included. The daemon shows a prompt it sent under the
client's ID (`paseoClientMessageId`) until it rereads the session, so the record keeps that ID too
and the app finds a turn by either; with only the engine's ID, a fresh answer stayed "Agent".

A frontier turn locks the chat composer and its settings until its completed result is rated.
Keep Stop and tool permission responses available while the agent works. When it finishes successfully, show
an in-stream rating dialog below the response, with both thumbs and no dismiss action. The disabled
composer’s tooltip points to that dialog. A failed save stays in the dialog and leaves the gate
closed for retry. The gate belongs to the persisted result, so changing the local preference,
reconnecting, or starting a battle cannot bypass it. If an older frontier result still needs a
rating, surface that result first. Background shell and subagent results, steers and notices reach
the session as messages of their own while the turn runs. They belong to the turn: its rating stays
with the prompt, and its outcome is its last answer (`singleAgentResponse` in `arena/service.ts`).
Keying the turn on the newest message left finished turns unrated with the composer locked.

A failed or incomplete response asks for no rating and leaves the composer and its settings
usable, including after an engine restart. Keep the failure and any partial work in the chat;
the contestant's identity stays hidden. Previously saved failures must not keep the gate closed.

A turn the user stops has an optional rating. The dialog offers Skip, and the next turn replaces
it. Stop also ends the background subagents the turn started, but leaves its background commands
running: they run in the user's own checkout, and one may be their dev server. Results of either
wait for the user's next prompt, command or compaction (`stopNormalTurn` in `arena/service.ts`,
`SubagentHold` in Core). Each result would otherwise wake the agent again, and the session never
went idle. A battle's Stop ends a side's commands too. The daemon sends every Stop press and ends
the turn when the session is not idle a second later (`v2/turns.ts`). Keep `stoppedAt` on the record
so analysis can separate votes on stopped turns from votes on finished ones.

[Slash commands](#a-turn) reach the engine as prompts too. The daemon marks the prompt
(`arenaCommand`, `v2/turns.ts`) and `prepareNativePrompt` adds the command's text, because the engine's
own command route sends a prompt with no assignment. `/compact` has no prompt to bring one, so it gets
an assignment that records no rating (`assignCompaction`). A goal keeps OpenCode's 50 rounds here.
`/goal pause` and `/goal clear` send no message: the engine answers the prompt with none (`data: null`),
and the daemon ends the turn itself.

Each Battle-off prompt starts a new scope and assignment. Earlier envelopes cannot open, even
when the selected size stays the same. Filter them from outgoing context before transport; retain
the canonical rows so the transcript hash stays stable. Follow the sealed-reasoning contract under
[Blinding](#blinding) within the current scope.

Both sizes use the assignment boundary, and `reconcileNormalTurn` (`arena/service.ts`) folds the
resulting Git and transcript state back into the canonical spine. A process-local reservation
keeps a battle and an ordinary turn from racing for the same session. The shared arena-service
assignment route accepts `modelSize` for single-agent turns; deploy that contract in the hosted
control plane before shipping a desktop build that sends it. A request without `modelSize` gets a
frontier assignment, because released desktop builds send none and route as `contestant`.

The size lives on the canonical session as its model, `arena/medium` or `arena/contestant`.
`beginNormalTurn` reads it at each prompt and sets the variant from the size, so a variant has no
meaning of its own in Arena. The app still sends a model change and a variant change together, and
in 2.0 each one is a separate `switchModel` on the session. So in Arena mode the daemon's
`setThinkingOption` writes nothing to the engine, and agent, model, and variant calls run one at a
time in call order (`serializeSelection` in `v2/session.ts`). A variant call that wrote the model it
had cached put the old size back, and the next turn ran Medium after a switch to frontier. A queued
write that takes longer than `SELECTION_TIMEOUT_MS` is aborted, so a hung engine call cannot hold
later changes or a prompt. The job then reads the session back and counts the write as applied when
the engine holds it, because an aborted request can still have landed. A session read that a
selection write overlaps keeps the cached agent and model and reads again once the queue settles:
it can return the size from before the write. A size chosen while a turn runs waits until that turn ends
(`DeferredSelection`): each step of the running turn reads the session model, and its assignment is
for the size it started on, so a switch mid-turn failed the next step with an Arena routing error.
The daemon reports the held size and its variant at once, and the next turn runs it. A held size
that the turn already ran sends no switch.

## States and failure

`arena/domain.ts` holds the legal-transition table and `requireTransition` for compare-and-set
call sites. Read it before adding a state.

A damaged Git object can belong to a contestant’s private copy. Before drawing another pair, Arena
checks the project’s shared object store. Linked worktrees share the result. A readable object can
hold the wrong data, so Arena verifies its contents against its ID. A missing object can be private,
pruned or still needed. Git’s connectivity check distinguishes those cases without fetching objects.

Pack checksum failures and reports without an ID need a full, read-only `git fsck`. A failed transfer
alone does not establish corruption. Two inconclusive scans can release an unconfirmed report, so a
slow repository stays usable. Confirmed damage requires a successful recheck for the rest of the engine
session. A new report during a check needs a fresh check.

Damage to the current commit or its tree can surface even earlier, when Arena checks the checkout.
The chat stays blocked until a successful inspection. Moving a folder back only helps when the
checkout really is missing. A failed inspection must still let a discard finish, including on restart.
Discard leaves the checkout untouched, so the chat can keep its last known state until Git can read
it again. Arena never repairs the user’s repository.

Failure has first-class states — `creation_failed`, `finalization_failed`, `application_failed`,
`canonicalization_failed`. The last two come after the decision and transition back into the step
they failed, so a resolution can be retried instead of losing the battle. A turn-level failure
before resolution aborts the battle at once (`abortUnresolved` in `arena/service.ts`): its pending
sides are cancelled and settled, so no pane keeps reading as working, its worktrees go, and the chat
is ready again. A turn startup finds in `creation_failed`, because the previous process stopped
while ending it, is ended the same way rather than parked for Keep or Discard, which would name the
pair. So is one it stopped in before both sides' files were in place (`battleNeverSetUp`), whatever
state the turn has reached since: an unfilled worktree saves as a result with every missing file
deleted, and choosing it once removed those files from the project. `worktrees_ready` marks the
point where both sides are filled. Never offer or apply a result from before it. The app shows
**Retry**, which sends the same prompt again. `interrupted_recovery` is where a turn lands when the
daemon dies mid-battle. Quitting the desktop stops its daemon, so a quit while an agent or a side is
working, or a decided battle is still being applied, asks first; Keep running leaves the daemon to
finish, and the next launch takes it over (`quit-lifecycle.ts` in desktop). An apply cut off in
`canonicalizing` is not resumed at startup: it waits in `canonicalization_failed` for the user's
retry.

A full disk does not end a battle (`arena/disk-space.ts`). Saving a side that meets one waits and
tries again every 15 seconds (`finalizeWhenPossible`): the contestant's work is still in its
worktree, and finalize moves the side's refs on from whatever an earlier attempt wrote. Event writes
it refused leave a gap marker, written once there is room, and the battle goes on; any other refused
event write still fails the turn. While either waits, the turn has `waitingForDiskSince` and the app
says the disk is full. A stop, a resolution or a discard ends the wait, and the side fails as it did
before.

Below 512 MiB free on the project, Arena data, or Windows system volume, the engine asks the
user to free space and retry before starting a battle. Background worktree preparation skips its copies. Windows can
fail to launch Git or terminate the engine before a write reports a full disk.

Before building worktrees, the engine estimates what they will write. Each new worktree
gets the tracked files fresh, plus plain-copied ignored content where the checkout cannot clone, and
the object store only where it cannot hardlink either. A prepared pair it reuses or refreshes counts as nothing. When the volume
would keep less than 10 GB, the daemon's low-disk line, the engine first releases other idle chats'
worktrees on it, skipping a chat whose start lock is busy so two short sends cannot wait on each
other. If it is still short, the battle starts anyway with `lowDiskSpace` on the turn, and the app
warns how much it needs. The headroom covers what contestants write, a build or an install, which
nothing can estimate.

A send is also refused when another chat's battle is still running and the computer has no memory left
for a second one (`arena/memory-space.ts`): macOS reports critical memory pressure, or Linux and
Windows have less than 1 GiB available. The engine first closes idle chats' folders, without waiting
for their usual five minutes, and checks again. A battle on its own always starts, since there would
be nothing to wait for. A send counts as running from that check until its turn is saved, so of two
sends in different chats at the same moment the later one sees the earlier. The refusal carries
`arena_low_memory`, and the app shows it as a dialog and keeps the draft.

A battle already awaiting its vote keeps its prompt, both results and vote controls after an engine
restart. Reopen the workspace after signing back in; no daemon restart is required. Sign-out and
account changes [restart the engine](accounts.md#how-the-session-travels), but the
[local store remains shared across accounts](data-model.md#who-owns-a-battle-record).

A battle still running when the engine stops reopens for Retry or Discard
(`reopenInterruptedTurn`); quitting the app records no decision. A side that had finished keeps its
result. A side that was working is committed as `interrupted`: its cut-off response is closed the way a stop closes it, so
its unfinished tool calls end interrupted and are never run again. The pill then holds only
**Retry**, its one filled choice, and **Discard** (`canResumeBattle`). Retry claims every
interrupted side at once and continues each from its cut-off response. No interrupted side
continues alone, because a side that started first would get a head start on a battle meant to be
fair (`battleRetries` offers none until `canResumeBattle`). Before continuing, each interrupted side gets the same hidden note
once per battle: “The engine restarted. Check the current state before you run a step again.” A
finished side gets no note. Exclude this reminder from the winner's canonical history after the
vote; keep other synthetic messages, including background subagent results and the stopped-shell
notice below. The reminder cannot guarantee that a contestant will avoid repeating a completed
command. Until Retry, hide review and refuse every vote, including for a side
that finished: the other side has not finished. A restart spends none of a side's model retries. Never resume
automatically at startup: it spends on both contestants before the voter returns, and a quit can
be intended to stop the work. Two cases still recover as a
stopped battle (`canReopenInterruptedBattle`): one the voter was already stopping, and one with a side
whose environment never finished copying (`environmentReadyAt`), since a resumed contestant would
work without those ignored files. Its tracked and uncommitted files are complete, so a side can
still be chosen. Engines before this parked every interrupted battle as stopped; startup reopens
those once (`reopenParkedInterruptedTurn`).

Core gives each shell its own process group, so a shell survives an engine that dies without
teardown. It would keep writing into the worktree, and a resumed contestant that runs the command
again would do the work twice. So the engine lists each running shell in
`$PASEO_HOME/arena/engine-shells/`, and the next start stops those shells before recovery commits a
worktree (`arena/engine-runtime/shell-ledger.ts`). Stop only what that list names: the list is per
home, so another home's engine is out of reach, and an entry whose engine still runs stays. An entry
names the PID and when it started, since the system reuses PIDs; a group whose leader has gone is
left alone, since nothing proves whose it is. Do not identify shells by an environment variable:
macOS hides another process's environment. After Retry, each affected side gets the same neutral
note that its background shell stopped and can be started again. A side with no stopped shell gets
no note. With Battle off, the matching engine-exit error stays in its place in the chat and reads
“The engine restarted, and a running command stopped.” in the app's language. Other exits keep their
existing text.

Payment failures belong to the service account; BYOK uses the user's OpenRouter account. Keep
billing details out of user-facing messages. The service distinguishes temporary request-budget,
credit-limit, and unknown payment failures, but Core classifies HTTP 402 as nonretryable quota
failure (`ai/src/provider-error.ts`). There is no automatic temporary-budget retry in the V2 path.
Never switch contestants or replay partial work to recover payment failures.

A content filter ends the contestant's run, also when it refuses the summary the run needs to go on.
Core would report that one as the oversized request behind it, whose Retry is refused again, so a
vendor patch keeps the refusal (`recoverOverflow` in `core/src/session/runner/llm.ts`). Keep its
partial answer and saved files available through **Accept**, without a leaderboard vote. Do not run
pending tools, retry the request or send it to a different host. A filtered stream and a filtered
complete response are detected and handled alike, and both show the same neutral reason; the
provider's explanation can identify the contestant or quote the prompt, so only the service logs it.
Record a filtered call as an error, not a completion, but keep its usage: the response ended, so its
tokens are final. The reveal returns only complete calls, so the engine's generation record is the
one that keeps a refused call's tokens. A filtered stream carries its usage on the finish; a
filtered complete response becomes an HTTP 400, so the service sends the usage beside the neutral
error and the engine proxy takes it for the record before the model call sees the error alone.

A steer queued behind the refused step starts no step; it is delivered unanswered, as for any step
that fails without a retry (see the steer rules above). The engine proxy runs the side's failure
handler before it hands the refusal to the model call. The summary of a `/compact` is the exception,
whether a filter or another failure ends it: the side goes on without the summary, so its queued
steers are answered.

The desktop lets Core budget up to 256,000 output tokens for either contestant. OpenRouter
filters endpoints by requested output length even when the call succeeds. Using the top provider's
limit alone can silently drop a cheaper or faster provider. Save the model ceiling privately at
the draw. The catalog has listed a wrong ceiling of 4,096, so a draw saves 256,000 for any ceiling
below 32,000 and the endpoints set the budget. For each attempt, use the largest output shared by
the endpoints that can serve the previous budget under that attempt's routing rules. A Gemini
signature can narrow the choice to one provider. A retry can remove that pin or exclude a busy
host, so start from the caller's budget each time and fit it to the remaining context. A previous
answer from a provider alone does not pin the next request to it. Missing catalog data and older
draws keep the previous budget of 32,000 or less on a small window. Title and other utility calls
keep their smaller budget.

Endpoints can change after the draw. If OpenRouter reports that no endpoint accepts the requested
parameters before generation starts, the service retries a larger request once at 32,000 with
the same model and routing. Keep this reduction on subsequent retries of that request. Other 404s
do not trigger this retry. Deploy the updated arena-service on the control plane before releasing
the desktop. Both sides have to allow the larger request.

A reply at its output limit continues from saved output and tool results under the same assignment. Never
replay completed tools. Leave unfinished calls unexecuted and request smaller writes or patches.
Core allows two continuations, then fails on the third consecutive `length` response while
preserving completed work (`core/src/session/runner/llm.ts`). It counts recent durable user and
assistant rows: a user message or a non-`length` assistant response breaks the streak; compaction
rows do not. Failed tool results are not a separate reset condition. This budget is independent
of transport retries.

A `stop` reply with no text and no tool call continues the same way, with a hidden note asking for
visible output. The third empty reply in a row fails the side with the neutral failure text, and Retry
counts it as the model's own failure. Before v2.6.7 the side ended with no answer.

OpenRouter can report a truncated tool call as `tool_calls`, even in its native finish reason.
Check incomplete arguments against the actual outgoing limit in the service, including usage arriving
after the finish chunk. The desktop can also recognize a cutoff at the old service's fixed 32,000
while the control plane is being upgraded. A complete call at the cap stays valid.
Normalize before the SDK flushes arguments, or incomplete JSON can become an executable empty object.

The OpenRouter SDK ends a tool call as soon as its arguments parse as JSON and sends a delta for each
later chunk of that call. Qwen 3.8 Max sends an empty chunk after the closing brace, which Core treats
as a defect that kills the run. Core also starts the tool at the call, so `{}` followed by the real
arguments would run it with `{}`. `arena/engine-runtime/tool-stream.ts` holds each ended call until the
model finishes, as Core's native routes do, and passes everything the model sent. Late text other than
whitespace fails the JSON parse, so the tool does not run and the model is asked to send the call again.
Tools therefore start when the model's response ends, not when their arguments end. A stream cut
before then leaves the call unexecuted, with the provider or cancellation error. Complete arguments
stay in the failed call's history, so the model can see what it tried to send.

Other retryable Arena failures use Core's ten-retry allowance per logical step: eleven attempts
including the first. There is no wall-clock limit. Request time is additional to the
backoff, so repeated broken streams can take five minutes or longer. Provider retry hints can
lengthen the waits, up to fifteen minutes per hint. Cancellation and permanent errors stay
terminal. A completed step starts a new allowance. Model timeouts have the smaller limit below.

An offline machine spends no retry. When a contestant request cannot reach the network at all (DNS
fails or there is no route), the daemon's runtime proxy in a hosted build, or the in-process service
in a BYOK build, answers 503 `arena_network_unavailable`. The hosted proxy answers the same in
these connection failures: the control plane refused the connection (`ECONNREFUSED`), or the connect
timed out (`UND_ERR_CONNECT_TIMEOUT` or `ETIMEDOUT`), so runs wait out a restart. It also answers 503
when the connection broke before any answer: a reset, a closed socket, or a TLS handshake drop
(`contestantWaitsForNetwork`). The control plane can have started the model call by then, and each
attempt can start another, as Retry did before. As 502s they spent the two-minute window instead: on
a network that reset a quarter of the connections, a side failed whenever enough resets lined up. A
headers or body timeout is the control plane taking the request and answering slowly, so it stays a
502 that spends the retry budget. So does any other failure, a certificate that fails validation
included: a wrong clock or a proxy that intercepts HTTPS fails every attempt the same way, and as a
wait it would show **Waiting for network** forever instead of an error. An HTTP error from the control plane passes through. On a 503 the contestant
waits with backoff capped at 10 seconds for as long as the network is gone, shows **Waiting for
network**. These persistent waits have no wall-clock limit. A closed lid is the common
case: macOS wakes briefly for Power Nap before Wi-Fi reconnects, and the window's monotonic clock
stops during sleep, so without this each wake spent one retry until the run failed. The control
plane never sends this answer; its own outbound failures are not the user's network.

A stream that ends without a finish reason or `[DONE]` is broken too (`endsResponse` in
`arena/proxy.ts`). The control plane's function time limit ends a response cleanly, mid-thought;
accepted as a finish, the step has no tool call and the run completes with no answer. Each cut
spends one of the step's ten retries; request duration does not reduce the count.

Core keeps interrupted replies and completed tool results so recovery does not replay their side
effects (`core/src/session/runner/llm.ts`). An Arena idle timeout with no text or tool call uses
`IDLE_RESTART`: there is no partial reply to continue. Keep its stored row for recovery accounting.
A partial reply uses `IDLE_CONTINUE`; other broken streams use Core's continuation prompt.
A declined or interrupted tool prevents this automatic continuation
(`core/src/session/runner/step.ts`).

If that side wins, graft its half answers, continuation notes, and completed answer in order
(`messagesToGraft` in `arena/session-runtime/projection.ts`). The next model must read what the
winner read. The chat shows separate blocks and can repeat text because models often restart a
line after a cut; synthetic notes stay hidden. Do not join, edit, or deduplicate stored pieces:
text rules can lose content inside reopened JSON, HTML, or SQL blocks. Improve the display without
rewriting the rows.

A run that fails after the budget can be retried by hand, or its saved work accepted as it stands. A
failed run cannot be chosen or tied (see [Resolving](#resolving)). The battle has one **Retry**, and
the voter never picks how a side goes on: there is one button, not one per pane or per kind of
failure. It sits on the line that names the failure, also while the other side still works, and
among the choices after a restart. It never takes a side's place in the row, which holds Choose
early there. Retry claims every side that can
go on together, each the way it can (`battleRetries` in `arena/domain.ts`, used by the service and,
through the turn's `canRetry`, by the app). A side that finished is left alone, so with one failed
side only that side runs again:

| The side                               | Retry                                                                      |
| -------------------------------------- | -------------------------------------------------------------------------- |
| Stopped by the content filter          | Never: the same prompt is refused again                                    |
| Failed for any other reason            | Continues from its last finished step (`prompts.loop`)                     |
| Cut off by an engine restart           | Continues its cut-off response, only with every other cut-off side (above) |
| Answered, but its result was not saved | Saves it again with no model call (`prompts.join`)                         |
| Its folder was deleted                 | Never: the pane says its files were deleted                                |

A side's folder is inside the project, so Git run in one that lost its `.git` finds the developer's
checkout and reads or changes that. Deleting `.agent-duel` while an agent works leaves that folder
behind, empty, on Windows. Check `hasOwnCheckout` (`arena/git.ts`) before Git or an agent works in a
side's folder again. A side's own commands get `.agent-duel` as `GIT_CEILING_DIRECTORIES`
(`gitCeiling`), so an agent still running then gets "not a git repository" instead.

Retry adds no visible message, so the battle stays blind. The pane and the applied turn's
**Worked for** footer show the winner's active time across attempts, excluding the wait before
Retry. Retry first removes the run's half answers and the notes after them (`abandonedAttempts`),
because the new answer starts over and none of them is part of it. A half answer that ran a tool
stays, because the tool's work is in the worktree. A side the background wait limit stopped gets
one hidden note that its background work was stopped (`backgroundWaitInput`). The other side keeps
working, and the turn finalizes again once both have settled, as after a reply. A save failure
parks the battle in `awaiting_stop_resolution`, so Retry claims it from there too, unless the voter
stopped the battle.

Each side gets two retries of failures the model caused (`MAX_MANUAL_RUN_RETRIES`, counted in
`modelRetries`): every retry is paid for, and a failure that keeps repeating is answered by the other
side or a new prompt. A failure from outside the model spends none, because Retry succeeds once its
cause clears: payment, a rate limit, an outage, the network, an exhausted model timeout, or an
engine error. A provider holding back OpenRouter's own account is an outage: it hits every user of
that model, so the hosted proxy answers it as a 503 (`providerTemporarilyUnavailable`). That covers
a suspended model (OpenRouter's 403 with `provider_error_code: model_access_suspended`) and a
provider refusing the account (OpenRouter's 502 with `provider_error_code` 401 or 403, as Google
answered Gemini calls for ten minutes on 2026-12-15). `settledFailure` in `arena/service.ts` sorts each failure as the run settles and stores
it in the run's `failure`, which a later save failure does not overwrite. Runs from before that
field are sorted from their error (`runFailure`).

An Arena model request that gets no response headers for 150 seconds fails with `Response headers
timed out`, and one that gets no SSE event for 330 seconds fails with `SSE read timed out`. Keep the
silence limit above 310 seconds: Gemini writes a large tool call in one piece and sends only
keep-alives meanwhile, a slow call and a dead one look the same on the wire, and Google ends a dead
one itself after about 310 seconds with a 502 the engine retries (`arena/model-idle.ts`). Pre-header
and mid-stream timeouts keep separate budgets (`engine-runtime/idle.ts`).

A mid-stream `SSE read timed out` uses the continuation policy above, shows **Continuing after
model timeout** until the recovery stream ends, and recovers three timeouts in a row
(`MAX_RECOVERIES`); the fourth fails the run with only the neutral `IDLE_EXHAUSTED` text, and
completed work stays. The label stays until the run settles, so the pane goes straight to Failed.
A new prompt, the end of the run, or a response whose SSE finish reason is `stop` or `tool_calls`
starts the count again. A `length` cutoff or an error event inside the stream does not. A normally
finished response resets the count even if its tool failed: the fetch layer cannot see tool results.

A pre-header `Response headers timed out` never spends the mid-stream recovery budget, sets no
continuation note, and shows **Waiting for network** during Core's normal retry backoff (not a
persistent wait). Five consecutive pre-header timeouts are retried (`MAX_HEADER_TIMEOUT_RETRIES`);
the sixth fails the run with the neutral `HEADER_TIMEOUT_EXHAUSTED` text, which **Retry**
continues without spending a model retry. Any 2xx response, a new prompt, or the end of the run resets that count. Only
the contestant's own model requests count toward either budget; title and compaction requests
neither count nor end a recovery. Both counters live in memory and reset after an engine restart;
continuing an interrupted battle still requires Retry.

Both deadlines are ours (`headerDeadline` and `streamDeadline` in `engine-runtime/idle.ts`). The chunk
deadline moves on every parsed SSE event, so chunks that carry only OpenRouter `reasoning_details` keep
a long thought alive, and keep-alive comments do not, so a stalled model still times out. Since
OpenCode 2.6 an SDK request goes out through the AI package's executor: the HTTP hooks, then the
provider's transport. The engine plugin registers Arena's transport for its provider
(`AISDK.registerTransport`, a vendor patch, since provider settings must stay JSON): the deadlines
around the credential-bearing proxy, so the proxy's telemetry sees which deadline aborted a request.
The executor's own deadlines are off for Arena, since its chunk deadline moves on any bytes, comments
included. The budget count wraps the SDK's fetch instead (`idleBudgetFetch`), above the executor: an
exhausted budget then fails with its own message, which the executor would otherwise report as a lost
connection. When the runtime abandons a request, the daemon's Arena proxy aborts its control-plane
request too; otherwise the hosted function keeps streaming, and billing, until its own time limit.

The control plane owns model-specific compaction limits (`arena-service/src/openrouter.ts`), since
only it knows the contestant's context window and output cap. `X-Arena-Compaction: auto` marks a
request whose history can be summarized. The service returns neutral 413 `arena_compaction_required`
at that profile's savings threshold for marked requests, or at the endpoint's hard context edge for
any request. Thresholds and limits never cross the boundary: their numbers can identify the model.
The savings threshold is at most 272K and otherwise 85% of the input room after reserving a reply.
Keep the reserve separate from the catalog maximum. Some models allow nearly their whole context
as output, so reserving it all would compact almost every prompt. The full-body estimate
uses the assignment's latest measured prompt size; calibration samples expire after 30 days through
the control plane's TTL index (`request-calibration.ts`).

The native Arena plugin offers compaction to the control plane and translates its neutral 413 into
Core's checkpoint-and-retry path (`arena/engine-runtime/plugin.ts`). The engine has no separate
savings threshold or fallback for an older control plane. A savings refusal still fits the window,
so the plugin marks it `compaction: "requested"` and Core summarizes the conversation as it is,
keeping its prompt cache (`SessionCompactionRequest.overflowReason`). When the request does not fit
the endpoint either, or the provider itself refused the context, the service marks its 413
`overflow: true` and Core sends the summary as shortened text. Sealed provider state is replay metadata,
not prompt text; counting its duplicated envelopes makes reasoning-heavy chats compact too early.
Core still checks the contestant's context window. A first request or one still too large after a
summary ends with the neutral request-too-large explanation instead of repeatedly paying for
summaries. Automatic compaction must be enabled for Core to create a checkpoint.

Keep a new user message and its attachments intact while summarizing earlier history. First
messages, the step immediately after a summary, and summary requests must not be marked for savings
compaction: they have no older history to shrink. A summary may exceed the savings threshold but
must fit the provider's context window. The V2 runner retains its own checkpoint and shrinking
summary behavior (`core/src/session/compaction.ts`); the legacy rolling-batch summary path does not
configure it.

Never replace history with an idle, truncated, or empty compaction summary: a completed checkpoint
hides earlier history from the next request. Core retains the history on failure
(`core/src/session/compaction.ts`). Transport failures use its retry policy; an output-limit summary
fails immediately. A reply missing the required summary headings, including an empty reply, gets
one reminder before failure. If the summary is still empty, the pane says “The agent could not
summarize its context. Retry to continue.” Retry compacts again from the retained history on the
same assignment and spends one of the side's model retries. When both summaries failed, Retry
continues both; the vote rules stay unchanged.

A connection can also die without closing. On some mobile networks the hosted function finishes the
response while the desktop never receives another byte or a close, and only the 330-second silence deadline
ends the wait. The control plane writes a heartbeat comment into any contestant stream that is quiet
for 10 seconds and says so with `x-arena-heartbeat-ms`; the engine's proxy treats three missed
heartbeats or a failed stream read as a dead connection (`arena/proxy.ts`). It ends that request and fetches the same
generation from `/api/openrouter/api/v1/arena/replay`. The control plane records the bytes of every
stream it sends, without heartbeats, for 15 minutes, and a replay of one still streaming waits up to
two minutes for it (`arena-service/src/stream-recovery.ts`). The engine skips the data lines the
model call already received, so the model call sees one uninterrupted response and nothing is paid
twice. With nothing recorded, the stream fails as a retryable break. A response without the header
gets no deadline, and the BYOK service turns recovery off: nothing sits between it and the engine.
The control plane deploys the replay route as its own function, and the daemon's runtime router
allows it by path.

Use `$PASEO_HOME/engine.log` for the V2 engine's INFO diagnostics. The daemon selects this file
through `OPENCODE_LOG_FILE` in both source and packaged launches. Without that hook, the Arena
host keeps its console logging. The file keeps the existing 50 MiB bound and trims to about
25 MiB in place; crash reports attach its tail. Process command payloads are omitted from this file.
Direct console warnings still go to the daemon log.

Diagnose deadlines with these logs and the proxy's `streamProgress` timestamps
(`arena/proxy.ts`). Compare chunk receipt, response end, artifact saving, and closure: a stream
that ended but never closed stalled inside the engine. Correlate its `generationID` with the control
plane's `arenaAssignmentGenerationMetrics`, which keeps one row for every contestant call, with its
`outcome`: `complete`, `cancelled` when the client stopped reading, `failed` when the upstream broke
or the fetch was refused before an answer, or `error` for an OpenRouter HTTP refusal, which keeps the
`status` and the `provider` the refusal names. Rows written before `outcome` existed are complete.
Only complete rows reach the reveal. A complete row has usage; a content-filter refusal is an `error`
row that also keeps its usage, since the response ended. A row keeps the `provider` and
OpenRouter's `upstreamGenerationID` when the stream showed them; an early end also keeps `quietMs`,
the silence since the last upstream data event, so a stall is measurable after the runtime logs
expire. A Stop or a vote also ends open streams as `cancelled`, so count stalls by a `quietMs` near
the 330-second idle deadline. The proxy's `stream ended early` log follows the same split: an error
for those and for `failed`, info for any other cancel. A `complete` row without `finishReason` is a stream that closed before
its finish, often a provider cutting it. The legacy `arena model response idle` log is emitted by `session/llm.ts`; the V2 fetch
adapter does not emit it.

A request OpenRouter refuses reaches the contestant as the same neutral error, and only the service
sees why. It logs `[arena-service] OpenRouter refused a contestant request` with the battle ID
(`scopeID`), assignment, generation, model, status and OpenRouter's answer. For a hosted build that
line is in the control plane's Vercel runtime logs, which keep about a day:
`vercel logs --query '"<battleID>"' --since 1d`. A BYOK build writes it to the daemon log.
An assignment request the service refuses logs `[arena-service] Arena assignment request failed` in
the same place, with the status, the error, and the action, kind and scope ID the request had. A 400 is
a request the caller got wrong, a 500 is the service's own failure. A refusal given while the caller is
identified doesn't write this line. On the user's machine, the daemon of a hosted build logs `Arena
control plane refused an assignment` with the same request fields, the status and the first 500
characters of the answer. It covers both kinds of refusal, except any 401 and those the app names
itself: a terms, update, payment or allowance refusal.

`No recent activity` means the run has had no event and no part of its model stream for 90 seconds;
it is not proof of a stalled process. Count every stream part, as the engine's idle deadline does
(`engine-runtime/tool-stream.ts`): sealed reasoning streams deltas with no text, which reach no
transcript event, and a model that reasons for ten minutes must not read as quiet. Explicit retry and user-input waits take precedence. A tool call that is still
running reads `Running a command` or `Running a tool` instead: a long command emits nothing until it
ends, the same reason the engine's deadline pauses for it. Time that label from the call's own
start as well as from the run's last event (`run-liveness.ts`): queuing or deleting a steer is a run
event too, and must not put a long command back to `Working` for another 90 seconds. A shorter call
stays `Working` so the label does not flicker from call to call. That UI label alone must not stop
or restart a contestant.

## Guard against an accidental 1.x build

Stay on OpenCode 2.0 after the switch. Do not ship a 1.x rollback to people who already run 2.0.
A released 1.x engine has no version check and would hide every turn since the upgrade. The fence
makes it refuse the database instead. Installing 2.0 again keeps the work since the switch.

The upgrade makes no pre-upgrade database copy. Reserve space for a second copy of the chat data
inside the engine database during import: a 25 GB engine database can grow to about 50 GB.
Reclaiming that space needs one compacted engine copy beside the database,
plus 64 MiB of filesystem headroom. Keep that free space on the engine database's volume.
There is no way back to 1.x without a new migration.

Only the default `~/.paseo` home may upgrade the packaged engine's legacy database in
`~/.local/share/opencode/`. Every other home must keep its engine database inside `PASEO_HOME`,
including when `OPENCODE_DB` overrides its name. The engine refuses an outside path before opening
it. The repo's dev commands select an owned engine database without extra
environment; see [Development](development.md#paseo_home) for the default and override paths.
For a custom second-home launcher, set `OPENCODE_DB` to an absolute path inside that home's
`PASEO_HOME`, or set `XDG_DATA_HOME` inside it before the first start. Setting `PASEO_HOME` alone
outside the repo's dev launch path does not isolate OpenCode's database. Do not point a dev stack
at a packaged database to get its history.

After import, the fence renames the old `session` table to `_arena_v1_session`. A 1.x engine then
refuses to start with `Database is not empty and has no session table`. The same start removes the
duplicated old chat tables before listening or running battles, when every source session and
projected message has a V2 counterpart and no source rows were skipped. A durable deletion event for
the same session explains an intentionally removed chat; an absent row alone does not. Completion checks coverage and retries missing sessions,
including imports already marked complete by an older build. Older 2.0 imports receive the same
audit. A count mismatch or skipped row keeps all old chat tables and logs counts
without chat content. Do not delete those rows by hand: they may be the only copy of work the
import could not convert.

Removing the tables keeps the 1.x refusal: `session` remains absent. At each OpenCode update,
check migrations against a database without `session`, `message` or
`part`. Fresh 2.0 databases lack these tables too.

Cleanup uses VACUUM INTO after the drop, then atomically replaces the database with the checked,
synced copy. An interrupted copy leaves the complete source; an interruption after replacement
leaves the complete compacted database. The next eligible start removes a leftover temporary copy.

Arena holds a shared file lease while using the database; maintenance needs an exclusive lease.
An idle connection from another process also postpones cleanup. Keep external database tools
closed during startup: SQLite's own locks do not protect a close-and-rename operation. If the
lease or holder check is unavailable, cleanup is skipped. Low disk space also defers the copy.
A failed or interrupted copy waits at least a day before retrying, so it cannot delay every launch.
An ordinary start after successful cleanup does not copy again.

Interrupted audit work keeps its saved cursor; if V2 changed between starts, the audit starts
again. Cleanup and waiting for the import share a deadline eight minutes after engine spawn,
including module loading and schema migrations. Maintenance stops at that deadline, leaving two minutes
of the daemon's ten-minute allowance to reach readiness. A copy whose estimated duration does not
fit the remaining window waits for a later start.

Import and cleanup run in maintenance children before the runtime opens SQLite. A connection held
across replacement would keep writing to the old file. If cleanup is deferred, a later start resumes
it before opening the runtime. Windows still imports; cleanup requires file leases and is skipped
there. Fresh and finished databases spawn no maintenance child and print no upgrade line.
An interrupted import continues from its saved cursor, keeping the import order.

Before schema migrations or other database maintenance, an unfinished upgrade announces itself to
the daemon. During import and old-table cleanup, the sidebar says "Upgrading your database. Keep the app
open until this finishes. This can take a few minutes." It stays across both steps until engine
readiness. An existing chat waiting for history says "Upgrading your database. This chat opens when the
upgrade finishes." It loads automatically at readiness. New-chat composers remain usable. Both notices
currently use English in every locale. A first send waits for readiness too; its pending state can last
through the upgrade. Initial import, resumed import and cleanup use the same spawn-relative ten-minute deadline; ordinary starts keep their 30-second limit.

If the shared eight-minute budget runs out before import completes, the engine logs the fallback and
stops the import child, then starts listening while the runtime resumes import in the background.
The sidebar notice stays until that import ends. Imported chats and new chats remain usable. A chat
whose load fails with "Session not found" shows the same upgrade pane message while import continues.
It opens automatically when its history becomes available or import ends. Other load errors keep
their usual presentation. A failed import or stopped engine clears the background notice and lets
remaining load errors show. Restarting does not retain the previous engine's import state.
Background import does not extend startup or send deadlines. Old-table removal waits for a subsequent start.

If recovery needs a new migration, stop the app **and its daemon** before preserving the affected
home's current engine database, `arena/arena.sqlite`, their WAL and SHM files, and `arena/artifacts/`.
Quitting alone can leave the daemon running, when the quit kept running work. Never delete a WAL:
after a crash, it can hold committed tables and turns that have not reached the main file.
Keep using 2.0 while recovery is investigated; recreating a `session` table does not make 1.x safe.

## Gotchas

- Both sides are prepared concurrently, directory claims included.
- `TurnDocument.setupTimings` records where a send spent its time. Read it before guessing.
- `RunDocument.firstToolAt` records the model-emitted tool part's start time, before any environment
  guard. Tool completion controls `toolCount`.
- A tie always applies A, so it is offered only when both results can be chosen.
- An early vote cancels the loser, so its transcript stops mid-run and its diff is whatever it had
  reached.
- Review recording starts when the first side settles, not when both have, so an early vote has a
  review too. Compare early and late votes on `msFromFirstResultToVote`: `timeToVoteMs` counts from
  `awaiting_vote`, which an early vote never reaches.
- Generation-scoped battle refs preserve the contestant results. Nothing prunes them.
- The winner's hydration sends no turn completion, so the chat's stream keeps the end of that
  turn in its live head until the next canonical event; before a new chat's history loads, the
  whole turn is there. Anything placed against the chat's turns, such as summaries and the
  pending prompt, reads tail and head together (`arena/summary-anchor.ts`).
- Contestant worktrees are reused across turns. Never assume a run's directory is fresh or that it
  is removed after the vote; `worktreeRemovedAt` means the run released its slot.
- Never give a host `alternates` to the checkout's objects; see the contestant environments above.
- New turns use a fresh port bank and never retarget old `.localhost` routes.
- The production pool lives only in the control-plane package; never import it from the engine.
  The engine bundles `defaultPool` for BYOK, and a hosted runtime must never read it.
- A child agent running during a crash does not continue after restart; the desktop engine does not run Core restart recovery.
- A background child of a shell can survive Stop.
- Shell paths in variables, computed paths, scripts on disk, code piped to an interpreter, and the part of a
  battle command that neither tree-sitter-bash nor Core's scanner reads get no check.
