# Accounts

The official build requires an account. Nothing in the app renders until one is established, and the
local daemon refuses unauthenticated WebSocket connections and API calls. A source build without a
control plane has no accounts and runs battles on your own OpenRouter key; see
[Bring your own key](#bring-your-own-key).

The official build supports three sign-in methods: email magic link, Google, and GitHub. Agent Duel
is an Electron client with a local Express daemon and a remote control plane, so no web-framework
auth library fits; the control plane implements the flow below.

## Where it lives

The hosted control plane, in a separate private repository, owns the public auth routes, OAuth
exchange, email delivery, session issuance, revocation and rate limits, and holds every provider and
session-signing secret.

`packages/server/src/server/accounts/` owns the loopback `/api/auth` surface used by the app. It
proxies sign-in operations to the control plane, redirects callbacks to its public origin, and
verifies returned session tokens locally. The daemon has no database driver or provider secrets.

No account storage code ships in this repository or the desktop app. The account id also owns battle
records; the daemon passes the locally verified user to
the Arena runtime when it resolves a session into a chat.

## Personal leaderboard

The hosted account's “My leaderboard” page reads its cross-device research history through the
daemon. The control plane owns eligibility, ratings, and the live contestant pool. Keep account IDs
out of the client request; forward the signed-in session and desktop version. BYOK builds have no
hosted vote history, so hide the sidebar entry there.

The endpoint returns both early-vote datasets in one response. Keep the toggle out of the query key
and request parameters so it switches immediately, including while a refresh is pending or fails.
Deploy the control-plane endpoint before shipping this desktop feature.

## Terms acceptance

The hosted sign-in screen starts with an unchecked agreement to the Terms of Service and an
acknowledgment of the separate Privacy Policy. All email, Google, and GitHub sign-in actions require
the checkbox. It sits once below every sign-in button, and the buttons stay enabled: pressing one
unchecked shows an error at the checkbox and focuses it. Disabled buttons below the "or" divider
read as broken, because nothing ties them to a checkbox inside the email form. Links and document versions come from `GET /api/auth/methods`, not a build-time URL.
The accepted version pair travels with the sign-in flow and is saved on the authenticated account
with a server timestamp when that flow is claimed.

An existing account without current acceptance sees a blocking modal before the app shell mounts.
Escape, the backdrop, and swipe dismissal cannot bypass it. The user can read both documents,
accept and continue, or sign out. `POST /api/auth/accept-terms` saves the current version pair and
returns the updated account. Pending saves disable duplicate actions; failures stay visible for
retry. Account JSON includes `legalAcceptance: {termsVersion, privacyPolicyVersion, acceptedAt}`;
missing records are never treated as acceptance. Both free and paid hosted accounts use this flow.

When the terms block a first send, New chat restores the draft after the host confirms the empty
workspace was archived. The terms screen can close before the archive finishes. Only the New chat
opened for that draft can retry it, once, in the original session and with the same project and
checkout. The terms screen replaces New chat, so keep the latest branch selection with the
draft. Changing the branch or mode, editing the draft or signing out leaves sending to the user.

If the account refresh succeeds but the document request fails, the cached versions may still
match the account. The error stays visible because the battle cannot start until the user
accepts the terms. **Try again** reloads the account and documents. Only accepting on the
terms screen resumes a pending send.

`GET /api/auth/session` refreshes account metadata from the control plane because acceptance may
change while the same 30-day signed token remains valid. WebSocket signature checks remain local.
During an outage, a previously accepted, persisted account can continue local work; a user without
an acceptance record cannot bypass the gate. The control plane independently requires current
acceptance for work-data uploads and hosted model processing, including requests from older builds.
BYOK source builds without hosted accounts retain their existing no-sign-in behavior.

The control-plane deployment must publish final, versioned Terms and Privacy Policy URLs before
enabling this flow. Agreement to Terms and acknowledgment of the Privacy Policy are not separate
optional consent for personal-data uses that require it.

## The sign-in flow

All methods share one flow because the browser that completes sign-in is not the client that needs
the session. Electron opens the system browser, and an email link may be opened on another device.

1. The app opens a flow through the daemon and receives a `flowId` and secret from the control plane.
2. The browser completes OAuth or opens the email link on the public control-plane origin.
3. The control plane mints a session and attaches it to the flow.
4. The app polls the daemon with the flow secret. The daemon claims the token, verifies its
   signature, and returns it to the app. The control plane answers the same claim with the same
   token for a minute after the first, so a claim whose answer was lost or given up is asked again.

Desktop flows include a temporary loopback return address owned by the initiating Electron window.
The control-plane success page links to it as **Open Agent Duel**. Use a link, never a form: Safari
warns about a non-secure form whenever an HTTPS page submits one to the loopback address, even with
`method="get"`. Builds released before the listener accepted a link answer only a POST, so the
control plane still gives them the form. The desktop answers both with No Content, which focuses the
window and leaves the browser on the success page. Returning this way avoids an OS protocol link,
which could launch another installed build during development. The address carries no account
credentials. Browser-only flows keep the manual return instruction. If the return fails, the app
still claims the finished flow on its next poll.

OAuth `state` is stored on the flow rather than in a cookie, so the callback can land in a browser
that shares no cookie jar with the app.

## Session tokens

The control plane issues Ed25519-signed tokens with a 30-day expiry. The private key exists only in
the control plane; the matching public key is embedded in the desktop release and passed to its
daemon. Every mode fails closed when either key is missing; a daemon without a control-plane URL
needs neither, because it is a BYOK build. Hosted development has no built-in key pair: the dev
scripts generate one pair per checkout, keep it in the gitignored `.dev/session-keys.json`, and pass
it through the same variables.

The raw token is returned to the app's claim of its sign-in, and again to a repeat of that claim
within a minute, and is then held by the client. Electron persists the signed session through
`safeStorage`, which uses the operating system's protected credential facility, and removes the
legacy renderer `AsyncStorage` copy during hydration. Linux without a keyring (no libsecret service
or KWallet) has no such facility, so the session and OpenRouter key files are encrypted with
Electron's built-in key: only their 0600 mode protects them, and anyone who can read them can
decrypt them (`packages/desktop/src/features/encrypted-storage.ts`). The token exists in renderer and daemon memory
while the app is signed in; it is not persisted as plaintext browser storage by the desktop build.
The browser QA surface continues to use `AsyncStorage` and is not a production session boundary.
The control plane stores only a SHA-256 hash of each session token once the sign-in's flow has
expired, and claims each magic-link token once.

The local daemon verifies signature and expiry without contacting the control plane. This keeps
ordinary local agents available to previously accepted accounts while the internet or control plane is unreachable. Opening a new
session requires the network, as do OpenRouter requests and selected research uploads. Arena
history and recovery remain local.

The control plane checks both the signature and the live server-side session for every OpenRouter and
research request. Signing out therefore revokes cloud access immediately, with one exception: a
battle whose uploads are still queued keeps a battle key that sends only that battle's uploads, for
up to 14 days ([arena.md](arena.md), "Battle keys"). A disconnected daemon cannot
learn about revocation; its locally verifiable token remains valid until the app removes it or its
30-day expiry is reached.

Sign-out always succeeds on this computer. The daemon forgets the session, then asks the control
plane to revoke it for up to 12 seconds and only logs a failure. Do not hold sign-out back or warn
while the control plane is unreachable: hosted battles cannot run then anyway, so signing out costs
only a later sign-in. A revocation that never arrived leaves the server-side session live until its
30-day expiry.

## How the session travels

The daemon password and account session are separate credentials; a remote client presents both.

- HTTP uses the `x-paseo-session` header (`SESSION_HEADER` in
  `packages/protocol/src/accounts/schemas.ts`).
- WebSocket uses a `paseo.session.<token>` subprotocol alongside `paseo.bearer.<password>`.
- The daemon holds the account token in memory. It creates a random, revocable loopback capability
  for each Arena child and sends only that capability, the daemon's `/api/arena-runtime` URL, and
  a SHA-256 verifier of the loopback OpenCode control token through the child's one-time stdin
  startup pipe, tagged `"mode": "hosted"`. The child consumes and closes the pipe before starting
  services. None of these credentials is installed in environment variables or command-line
  arguments. The runtime must reach the daemon over numeric loopback. Use the bound loopback
  address or, for a wildcard bind, the loopback of the same address family. Looking up `localhost`
  again can select the other family. A daemon bound only to a LAN address, socket or named pipe
  cannot start hosted Arena. Browser previews keep their per-side `.localhost` hosts.
- The daemon's Arena runtime proxy accepts that local capability only on an explicit allowlist:
  assignments, comparison, commit, pull request and branch name text, research upload, and assigned
  OpenRouter chat/responses. It exchanges the
  capability for the account session when forwarding the request. Account changes, signing out the
  account's last usable session, child exit, and daemon shutdown revoke the local capability.
- The control-plane OpenRouter route replaces the account session with the server's real OpenRouter
  key. The Arena process and its contestant subprocesses never receive the account token or provider
  key.
- Every daemon request to the control plane (accounts, the Arena runtime proxy, feedback) carries
  the headers from `clientHeaders` in `packages/server/src/server/accounts/config.ts`: the daemon's
  package version, OS, OS release, a readable OS name (`ubuntu 24.04`, `macOS 26.6.2`,
  `Windows 11 26100`; left out when it cannot be read), CPU type, timezone, CPU model and core
  count, and memory in whole gigabytes. Keep it to coarse build and machine facts; never add the computer name, user name,
  paths, network addresses or device identifiers. The control plane keeps the latest values on the
  account; the private repository's `scripts/db/app-versions.ts` counts them. Builds before
  0.4.0-beta.14 send none.
- Crash reports travel without the app: the daemon sends them itself as feedback with
  `source: "crash"` and the session the app installed for Arena (`readArenaCredentials`). Each one
  waits in `$PASEO_HOME/crash-reports/`, where the desktop app writes its own crashes too, until a
  session is installed and the control plane has it. A control plane that does not accept that
  source answers 400 and the reports keep waiting, so deploy it before a release that sends them.
  The code is in `packages/server/src/server/crash-reports/`.
- A report carries what it found in the feedback context's `log` lines, since the crash schema is
  strict: the machine as the crash was recorded (`system-state.ts`), the caller's sections such as
  the engine's last stderr and memory or Electron's memory and GPU (`packages/desktop/src/crash-report-electron.ts`),
  then the log tails. A full disk is the usual cause of `STATUS_COMMITMENT_LIMIT`: Windows cannot
  grow its page file, and every process that asks for memory then fails at once. So no report is
  recorded while a disk the app depends on has less than 512 MiB free (`isDiskNearlyFull`): the
  machine failed, and the app restarts what died once the user frees space. A healthy Mac keeps
  a few hundred MB free, so its free memory says nothing and the report reads its memory pressure
  and swap instead (`describeMacMemory`). The desktop log is
  in local time and the daemon's in UTC, so the report records the UTC offset. Entries a process
  logs on a timer would fill a tail in a quiet hour, so a tail keeps only the newest of each
  (`store.ts`). Name a disk by what the app keeps on it, never by its path. A report recorded on the
  next start, such as an unclean shutdown, describes that start.
- On Windows, native code that calls `abort()` ends the engine with `0xC0000409` and prints
  nothing. Bun's crash handler never runs, and JavaScriptCore's own assertions end the same way.
  Bun also starts with an error mode that keeps Windows Error Reporting from recording the crash,
  so the engine turns reporting back on and prints its memory to stdout every 30 seconds
  (`arena-backend/packages/opencode/src/arena/crash-diagnostics.ts`). Windows holds a crashed
  process while it writes the record, about 3 seconds by default, so the engine asks for a queued
  report without a window: 1-2 seconds, and no "stopped working" dialog on any machine. For an engine exit with a
  Windows crash status, the daemon waits up to 15 seconds for Windows to file its record and adds
  the faulting module, offset and fast-fail code from the Application log
  (`windows-error-report.ts`) beside the engine's newest memory sample. Together they tell a machine
  out of commit from a bug in Bun or a native module.
- The daemon reports the same crash once a day and counts the repeats into the next report
  (`reporter.ts`). The last report's time is kept in `crash-reports/repeats.state`, so a
  restarted app does not report it again. An engine that cannot start fails on every try, and the activity poll asks for
  it every second: one beta.18 install sent 24,000 reports in 12 hours. The engine manager also
  waits longer between failed starts, up to 5 minutes, until a shutdown such as a key change
  (`OpenCodeServerManager.recordStartupFailure`).
- Only the app's own failures go without asking: an exception, an exit code, or a crash signal such
  as `SIGSEGV`. When something outside the app ended a process (found gone with no exit of its
  own, killed by a signal like `SIGKILL`, a Windows daemon terminated with exit code 1, or
  Electron's `killed` reason), nothing in the log explains it. Windows has no kill signal:
  TerminateProcess from Task Manager, `taskkill /F` or another program ends a process with exit
  code 1, and only a terminated daemon leaves its marker with that exit (`isExternalMarkerEnd`). The report waits for the next launch, where the app asks whether to send it and
  takes the user's account of what happened as the feedback message
  (`packages/app/src/feedback/crash-report-review.tsx`). The control plane must store that
  message before a release sends it; an older one drops it without an error. Electron's `killed`
  reason also covers a process the app ends itself, so a caller that does must say so: the macOS
  compositor watchdog announces its GPU restart before it kills (`noteGpuRestart`), and that end
  is not reported. Every later report lists those restarts (`describeGpuRestarts`), and a window that
  three of them did not bring back is reported once.
- Chromium starts a new GPU process when one ends, and the app carries on. The first GPU exit after
  the app's first minute goes only to the desktop log; one sooner, a second, or one after which no
  new GPU process starts (`launch-failed`) is reported (`GPU_EXIT_STARTUP_MS`). Its message has no
  numbers, so a GPU that fails on every start reads as one crash. On macOS and Linux Electron's exit
  code for a child is a raw wait status, not the code (`childExit`). A child process's exit stays
  `process: "app"`: the control plane answers 400 to a value its schema does not know, and the
  reports keep waiting.
- A daemon killed after it began a requested shutdown is a normal exit. Quitting the desktop app
  kills a daemon that is still stopping after 5 seconds, so the worker marks its running marker
  as stopping (`recordMarkerStopping`) before anything that can hang. A Windows shut down, restart
  or sign out skips `before-quit` and ends the app and the daemon without a signal. Only the app's
  windows hear of it (`session-end`), so the app marks every marker then (`recordSessionEnding`).
  The boot-time check in `claimRunningMarker` misses it: a shut down with Fast Startup keeps the
  uptime. Ending the daemon's process tree, by `taskkill /T /F` or by Windows, can end the engine
  a moment before the daemon, so the daemon records an unexpected engine exit 2 seconds late, with
  the time it happened, and a daemon ended with it records nothing (`ENGINE_EXIT_REPORT_DELAY_MS`).
- The control plane counts each sign-in step anonymously per day, so the drop between installing and
  signing in can be read. Each app window load reports once through `POST /api/auth/opened`, from
  the screen it shows: `signed-in` or `signed-out`, `first` or `repeat`, and whether this install
  has held a session (`returning`) (`packages/app/src/accounts/app-opened.ts`). Spinner, update,
  unreachable and disabled screens report nothing. `first` goes only to an install where no earlier
  build ran: the desktop checks at startup whether `desktop-settings.json` exists, before its own
  first settings read creates it. `returning` starts with the build that sets the mark, so an
  install that held a session only under an older build and was signed out when it upgraded reads
  false. The control plane answers a first launch only once it is counted, and the daemon passes a
  refusal on, so a first launch whose count was lost is sent again on a later window load. Any
  other open is answered at once, counted or not. A count that lands after the daemon's 5 s
  timeout is sent again too, so a slow control plane can count one first launch twice. A flow request names
  the button that opened it (`method`) and whether the install has held a session. Both requests
  carry the usual client headers (`clientHeaders` in `packages/server/src/server/accounts/config.ts`);
  the counts keep only OS, version and build. A source build sends
  `X-Agent-Duel-Build: development` so its counts can be left out. BYOK builds send nothing, and the
  browser harness reports no open. Never add anything that tells installs or people apart. The private
  repository's `docs/accounts.md` owns the steps and the report.
- The control plane can refuse builds below a minimum version or on a blocklist. It then answers
  `/api/auth/methods` with `updateRequired: true`, and the account gate shows the update screen
  (`packages/app/src/accounts/update-required.tsx`) in place of sign-in, terms and the app. The
  private repository's `docs/accounts.md` owns the settings.

`DaemonClient` reads the token through `getSessionToken` on every connection attempt rather than
capturing it at construction. A client rejected while signed out is already reconnecting when the
user signs in, so its next attempt must carry the new token.

Switching accounts, or signing out the account's last usable session, invalidates pending launches
and restarts the Arena child, which interrupts every running battle. Another session of the same
account replaces the forwarded token in place: Electron and the browser harness hold different
sessions, and each of their requests would otherwise restart Arena. When the active session signs
out, the daemon forwards the most recent remembered session of that account that still verifies. It
remembers a few, and forgets them when the account changes. A signed-out session is never forwarded
again, though it still verifies locally and another tab may still present it: the control plane has
revoked it. Ordinary non-Arena agents are not restarted.

A battle records the account that drew its pair (`TurnDocument.userId`). The control plane keys
the pair by that account, so another account cannot decide, verify or continue it, and its
verification would draw a stray pair under the new account. After a switch the engine refuses a
vote, reply, Retry, discard, summary retry or archive on another account's battle before it sends
anything (`arena_battle_other_account`). The app words it on the battle's own actions; a workspace
archive passes only the engine's English text. Startup leaves its ballot unchecked and asks for
neither its reply allowance nor its summary. The battle waits until that account signs in again;
only a discard that account already saved can still finish its local cleanup, and a battle that never
started still closes locally, whose remote close then fails as before. A
bring-your-own-key engine has no account, so it refuses every signed-in account's battle. Battles
recorded before the field have no owner and are not refused.

Contestant inference requires both a scope ID and an assignment ID owned by the authenticated user
and still unresolved. The server selects the model and provider from that assignment and stops
authorizing it after resolution without deleting its permanent identity
record. There is no unassigned OpenRouter route.
Comparison uses a separate endpoint with a
fixed server-selected model and an unresolved battle scope. Commit, pull request and branch name text use
the same model through their own endpoint, which builds its prompt from the changes it is sent and limits each
account's requests. Alternative model lists, presets,
provider overrides, server-side tools, and query
parameters are rejected.

These controls close the reported arbitrary-model request and keep the account session outside the
Arena process tree. They are not an operating-system sandbox: software running as the same desktop
user can inspect or manipulate that user's local processes and files. The remote control plane must
therefore continue treating the local runtime as an untrusted client and enforce assignment, scope,
lifecycle, and payload checks itself.

## Bring your own key

A daemon with Arena configured (`PASEO_ARENA_BACKEND_ROOT` or `PASEO_ARENA_BACKEND_EXECUTABLE`) and
no control-plane URL runs in BYOK mode (`resolveArenaAccessConfig` in
`packages/server/src/server/accounts/config.ts`). It has no sign-in middleware, answers
`GET /api/auth/methods` with `{enabled: false}`, which the app reads as "no sign-in", and mounts no
feedback routes. The build decides the mode; one build never switches between hosted and BYOK.
`npm run dev:desktop -- --byok` starts the daemon without a control-plane URL; see
[development](development.md).

The key travels from Settings to the engine without touching an environment variable,
command-line argument, or plaintext file. Contestants run unsandboxed as the same user, and
`ps eww` shows another process's environment.

1. You paste the key in Settings, in a section that appears only when the daemon reports BYOK mode
   (`packages/app/src/byok/`). Electron encrypts it with `safeStorage` in its own file beside the
   account session and keeps no renderer copy; the browser QA harness keeps it in `AsyncStorage`,
   which is not a protected boundary. The section shows whether the daemon holds a key and never
   reads the stored key back.
2. The app sends it over the authenticated WebSocket with `arena.byok.key.set.request`; `null`
   clears it. The key belongs to the computer, so a save or removal goes to every connected host.
   `arena.byok.status.get.request` reports whether the daemon is in BYOK mode (`available`) and
   holds a key (`configured`). A daemon with a control plane refuses the key.
3. The daemon keeps the key only in memory (`accounts/byok.ts`) and writes it to the Arena child's
   stdin startup pipe as `"mode": "byok"` with the same control-token verifier. The engine calls
   OpenRouter itself, so the daemon issues no runtime capability and `/api/arena-runtime`
   authorizes nothing. The engine still strips `OPENROUTER_API_KEY` from contestant environments,
   and the daemon redacts a key request from its raw-payload error log.

Saving a key keeps the daemon running. A replaced or cleared key restarts the Arena child the way
an account change does, which interrupts every running battle, so Settings confirms a replacement
or removal. The first key starts no replacement child, and sending the key the daemon already
holds changes nothing. A failed engine start still needs its startup error resolved; saving a key
does not change database paths. The daemon forgets the key when it exits, so the app hands the
stored key over every time a host comes online, and a restarted daemon receives it alongside the
requests that reopen the app's chats. Those requests start Arena, and the handover must not stop
that start, or the reopened chat stays on "Failed to load agent":

- The first key restarts nothing, since Arena cannot run without one.
- The opencode provider reload after a key change never forces its load. A forced load replaces
  the Arena server under every request waiting on its start.
- A connecting client sends `keyHandover: "pending"` with `arena.byok.status.get.request` before
  it reads its stored key, and `"none"` if it has no key. Until each announcing client hands a key
  over or says `"none"`, a keyless daemon holds Arena starts instead of refusing them
  (`expectKey` in `accounts/byok.ts`). A client without a key releases them within a few dozen
  milliseconds; 10 seconds bound the wait for a client that never answers.

Without a key, Arena refuses to start the same way it does when nobody is signed in. Before a
battle starts, the app checks for a key instead of letting that refusal surface: it hands over the
stored key, or stops with a message that points to Settings. The check never replaces a key the
daemon already holds; two clients with different keys would otherwise restart Arena under each
other's battles. If OpenRouter rejects a configured key with HTTP 401, each failed contestant pane
reads "OpenRouter rejected your key. Check the key in Settings." The message names no contestant
or serving provider and includes no upstream text. Hosted builds keep their existing failure
message because the key belongs to the service.

BYOK battles are blinded the same way, but nothing enforces it; see [Blinding](arena.md#blinding).

## Refused versus unavailable

The client must distinguish an invalid local session from a control-plane outage.

| State                                    | HTTP | WebSocket close | App behavior             |
| ---------------------------------------- | ---- | --------------- | ------------------------ |
| Missing, invalid, or expired token       | 401  | 4402            | Clears it, shows sign-in |
| Control plane unavailable during sign-in | 503  | N/A             | Keeps the flow, retries  |

A valid signed session remains locally accepted during an outage; there is no network cache or
grace timer in the daemon.

The daemon's 503 says which outage it is: `control_plane_unreachable` when the control plane gave no
answer (offline, DNS, a refused, blocked or timed-out connection, or a page that is not JSON, such as
a captive portal's or a proxy's block page, whatever its status) and `control_plane_unavailable` when it
answered with a 5xx, with JSON this build does not understand, or not before the request's own
timeout (`CONTROL_PLANE_*` in `packages/protocol/src/accounts/schemas.ts`).
The gate's unreachable screen tells the user to check the daemon only when the daemon itself did not
answer; otherwise it names Agent Duel's server, and for no answer, the user's connection or VPN
(`packages/app/src/accounts/unreachable.ts`). A screen that blamed a healthy daemon sent users to end
it from the task manager, and each end then arrived as a crash report.

A session the control plane revoked or expired still verifies locally, so the daemon learns of it
only from a forwarded Arena request (`accounts/arena-runtime-router.ts`). A 401 there is not enough:
the control plane passes a model provider's own 401 through unchanged. The daemon asks the control
plane's session route, and rejects the session only when that refuses it too. Then:

- The daemon stops forwarding the token and answers Arena requests with a neutral
  `arena_session_rejected` 401 itself, research uploads included.
- A contestant waits on that answer with the status "Waiting for sign-in", as it waits for the
  network, and continues once a new session is forwarded.
- Arena requests that start model work are refused, and a request whose control-plane call was
  refused fails with the RPC code `account_session_rejected` (`arena/account-session.ts`).
- Arena keeps its credentials instead of restarting, so a new sign-in of the same account replaces
  the token in place. Another remembered session of the account is used instead only after the
  session route accepts it.
- A 401 for a token that a newer sign-in replaced is sent again once with the new token.

The app rechecks `GET /api/auth/session` on that code or that status, in place, without dropping
the app shell. A 401 there shows sign-in with a "Your session expired" notice. An accepted session
clears the daemon's rejection and is forwarded again. Drafts live in the persisted draft store.

Other control-plane answers to an Arena request get their own RPC codes
(`accounts/control-plane-outcomes.ts`). A 403 `terms_acceptance_required` becomes
`account_terms_required` by the same counting, because terms hold for the whole account: the app
reloads the account in place, and the terms show. With Battle off, the send request has already
answered when the engine asks for a model, so a terms or session refusal arrives as the failed
turn's error, and the app knows it by its fixed text (`useAccountRefusalCheck`). During generation
the contestant waits while the app opens the same terms dialog. Accepting lets the pending model
request resume. A 403 `app_update_required` (this build is no
longer supported) becomes `app_update_required`, counted the same way, with the control plane's
text, which carries the download link. Any other failed assignment answer (not 402) can name a
contestant model, so the runtime proxy logs its text and replaces it with fixed text that carries
a mark. The request whose own error has that mark fails with `arena_control_plane_failed`; a
failure elsewhere at the same time does not change it. An assignment request that got no answer at
all (`controlPlaneGaveNoAnswer`) carries its own mark instead and fails with
`control_plane_unreachable`, so a battle start or a follow-up says to check the connection or VPN.
The comparison and metadata routes fail with their status only. Every other refusal reaches the app
in its own words.

When the session check itself gets no answer (a 5xx, a timeout), neither side signs out: the
daemon answers a contestant's 401 as "Waiting for network" and checks again after a backoff
(2 s, doubling to 60 s). The app rechecks while a run waits for the network too, repeating every
2 s to 10 s until the control plane answers, so sign-in shows soon after it is back.

## Two ordering traps

- **The endpoint cannot come from a registered host.** A host is registered only after a successful
  connection probe, and the probe fails while signed out. `accounts/endpoint.ts` falls back to the
  configured daemon (`EXPO_PUBLIC_LOCAL_DAEMON`, or the initial connection hint).
- **The probe needs the session too.** It builds its own `DaemonClient`
  (`utils/test-daemon-connection.ts`), so it must present the same credentials as the app.
  `AccountGate` reruns `bootstrapConfiguredConnection()` after sign-in.

## Configuration

Release builds embed these public values, which default to the hosted control plane; a BYOK build
leaves both unset (see [deployment](deployment.md)):

| Variable                   | Effect                                                      |
| -------------------------- | ----------------------------------------------------------- |
| `PASEO_CONTROL_PLANE_URL`  | Written into the packaged desktop deployment configuration. |
| `PASEO_SESSION_PUBLIC_KEY` | Ed25519 SPKI public key embedded for local verification.    |

At runtime the desktop passes the URL as `PASEO_CONTROL_PLANE_URL`, points the packaged daemon at the
bundled Arena executable, and passes the public key. Source-based development can attach an
external control plane the same way; see [development](development.md#running-the-dev-server).

A sign-in method with missing credentials is omitted from `GET /api/auth/methods`.

## Public route boundaries

OAuth callbacks and magic links cannot attach the daemon password. The daemon bypasses bearer auth
for its auth routes; each callback instead carries a single-use OAuth state or hashed magic-link
capability. The control plane validates those values before issuing a session.

The research, Arena assignment, comparison, metadata, and OpenRouter routes accept only an account session. They verify
the signed token, confirm its live session on the server, and scope research records and assignments
through the owning account. No shared upload token, contestant catalog, assignment mapping,
or OpenRouter key is shipped in the desktop app.

Relay connections remain out of scope because sign-in needs a plain HTTP origin, which the
end-to-end encrypted relay does not provide.

## Testing

- `arena-backend/packages/arena-service/src/*.test.ts` covers assignments, OpenRouter streaming,
  comparison, and commit, pull request and branch name text against an injected caller.
- `packages/server/src/server/accounts/routes.test.ts` covers the daemon proxy, local token
  verification, Arena credential installation, sign-out, and unavailable-versus-rejected behavior.
- `packages/server/src/server/accounts/config.test.ts` covers choosing hosted, BYOK, or no Arena;
  `byok.test.ts` and the `Arena BYOK RPCs` cases in `session.test.ts` cover holding, replacing, and
  clearing the key, when that restarts Arena, and reloading providers without forcing them.
- `packages/app/src/byok/key.test.ts` covers where the app stores the key, handing it over on
  connect, saving and removing it, and the check before a battle starts;
  `packages/app/src/runtime/host-runtime.test.ts` checks that every connection hands it over again.
- `packages/server/src/server/accounts/arena-runtime-router.test.ts` checks that a local capability
  reaches only the allowlisted Arena routes and that the daemon substitutes the account token.
- `packages/server/src/server/agent/providers/opencode-server-manager.test.ts` covers private stdin
  delivery in both modes, missing credentials, pipe failures, account changes during startup or
  shutdown, the restart on a BYOK key change, and a reopened chat's Arena start surviving the key
  handover or waiting for it.
- `arena-backend/packages/opencode/test/arena/credentials.test.ts` checks bounded startup parsing;
  `runtime.test.ts` checks authenticated research uploads and refusal to use legacy environment keys.

See [testing.md](testing.md) for the repository-wide test rules.
