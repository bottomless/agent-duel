# Manual desktop releases

Merging to main runs CI; it does not publish an installer. The Desktop Release
workflow only runs manually on main. It builds the exact commit captured when
Run workflow is clicked and creates a draft GitHub release after verification.
It builds a signed Apple Silicon (arm64) app, a signed Windows x64 installer,
and an unsigned Linux x64 AppImage and deb, and the draft is created only when
all three succeed.

## One-time setup

Create a GitHub environment named `desktop-release`. Restrict it to main and
configure a required reviewer where your GitHub plan supports this. Store these
secrets in that environment:

- `MAC_CSC_LINK`: base64-encoded, password-protected PKCS#12 (.p12) containing the
  Developer ID Application certificate and its matching private key.
- `MAC_CSC_KEY_PASSWORD`: the .p12 password.
- `APPLE_ID`: the Apple account used for notarization.
- `APPLE_APP_SPECIFIC_PASSWORD`: that account's app-specific password.
- `APPLE_TEAM_ID`: `LGVJP2HNM2`.

The certificate must be Developer ID Application: Bottomless Supply Inc
(LGVJP2HNM2). Keep the private key and a secure backup outside the repository.
Creating an Apple app-specific password and uploading credentials to GitHub are
separate setup steps; this workflow does not provision them.

Windows releases use Azure Artifact Signing. In the same environment, add
`AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, and `AZURE_CLIENT_SECRET` as secrets. The
client secret is its value, not its ID; replace it in Azure and GitHub before it
expires. Give the release app the Artifact Signing Certificate Profile Signer
role on the certificate profile only.

Add these environment variables:

- `AZURE_SIGNING_ENDPOINT`: `https://eus.codesigning.azure.net`
- `AZURE_SIGNING_ACCOUNT`: `agentduelsigning`
- `AZURE_SIGNING_PROFILE`: `agentduelpublic`
- `WINDOWS_PUBLISHER_NAME`: `CN=Bottomless Inc, O=Bottomless Inc, L=Seattle, S=Washington, C=US`

Copy the publisher from the profile's certificate subject preview, including all
of its components. The workflow checks the app and installer's signatures,
publisher and timestamps, and the app's update-verification publisher before
creating a draft. Missing signing configuration fails the Windows job before
dependencies are installed. Local Windows builds remain unsigned unless signing
is configured explicitly.

Both jobs add the hosted extension from a `bottomless/agent-duel-cloud` release. Store a
fine-grained token that can read that repository's contents as the `HOSTED_EXTENSION_TOKEN`
secret, and the release tag as the `HOSTED_EXTENSION_TAG` variable. The private repository
documents when to change the tag.

## Start a release

1. Update every workspace version with the existing version command and merge
   its release commit to main. For the next beta, run
   `npm run version:all:beta:next`; use `npm run version:all:promote` for a stable
   release. Push the commit without the local tag: Desktop Release creates the
   remote release tag after verification. Ensure CI passes on that commit.
2. Open GitHub → Actions → Desktop Release → Run workflow.
3. Select main and enter the version produced by the command without a leading
   `v`. Root and desktop package versions must match the input.
4. Approve the environment deployment if required. One approval starts both
   builds; the job that creates the draft needs no second one. The workflow
   builds, signs, notarizes, and verifies the app and DMG, verifies the
   Windows installer, and launches a bring-your-own-key build of the unpacked
   Linux app under Xvfb, before creating a draft release.
5. Download the DMG from the run's `signed-macos-arm64` artifact and test it on a
   Mac as a fresh download, the installer from `windows-x64` on Windows, and
   the AppImage and deb from `linux-x64` on an x64 Linux machine.
   Check launch, sign-in, and a normal battle.
6. Open Releases, review the draft's assets and notes, and click Publish release
   only after testing. Leave "Set as a pre-release" off, including for betas.

## In-app updates

Release builds check the published GitHub release when they start and every 30
minutes, download a newer version in the background and offer Install in the
sidebar. An update the user does not install is applied when the app quits or
the next time it opens, except on Linux, which installs only from Install. The
Mac reads `latest-mac.yml` and the ZIP from the release; Windows reads
`latest.yml`, the Setup exe and its blockmap; Linux reads `latest-linux.yml`
and the AppImage or deb.

- On launch the window shows "Updating to v…" instead of the workspace while a
  newer version installs. The check, the download and the install each have a time
  limit (`packages/desktop/src/features/launch-update.ts`); past it, or on any
  error, the installed version opens and the update goes on in the background.
  Each version gets one install attempt on launch, so a machine that cannot
  install it does not repeat the attempt every time it opens. The update waits
  when a daemon kept running after the last quit is still working, and when the
  launch was asked to open a project or an agent, which the reopened app would
  not know about.
- On Windows the updater cannot report a failure once the app has quit for the
  installer. On launch the app therefore quits only after the installer has run
  for a moment, so a blocked or broken one opens the installed version. After a
  click on Install & restart such a failure leaves the app closed until the user
  opens it.
- The Windows installer cannot replace a file in the install folder that another
  program holds open. It shows an error, keeps the installed version and opens it
  again (`customUnInstallCheck` in `packages/desktop/build/installer.nsh`).
- Publish is the rollout. A draft is invisible to the app, so test the draft's
  DMG first. A published release reaches every running copy within about half an
  hour, and there is no downgrade: fix a bad release with a newer version.
- The default channel only follows GitHub's latest release, which excludes
  prereleases. A release marked as a pre-release reaches nobody.
- Builds before 0.4.0-beta.10 have updates off, and so do Windows builds made
  outside this workflow. Their users install a newer build by hand once; later
  versions arrive by themselves.
- The update's code signature must match the installed app's, so only the
  signed Developer ID builds from this workflow can update each other. A local
  build can check and download an update, and macOS rejects the install.
- Previously published unsigned Windows builds skip update signature checks.
  Signed Windows builds record the publisher in `app-update.yml`, so every
  later build must be signed with the same publisher name.
  `latest.yml` holds the exe's sha512: never rebuild or re-sign the exe after
  the workflow writes it.
- The Windows installer is one-click and per user, in
  `%LOCALAPPDATA%\Programs\Agent Duel`: no pages and no UAC, so an update installs
  silently. An assisted or per-machine installer would ask again on every update.
- Linux installs an update only when the user clicks Install. The AppImage's
  install-on-quit path can hang after the running file is replaced, and the
  deb's would hold the quit or the launch on a root prompt. The AppImage's name,
  `Agent-Duel-x86_64.AppImage`, has no version, so the update overwrites it in
  place and shortcuts and the `paseo` CLI link keep working. electron-builder
  embeds the AppImage's blockmap in the file, so the release has no
  `.blockmap` for it. The deb installs the next release's
  `Agent-Duel-<version>-amd64.deb` with `dpkg`, which asks for an
  administrator password through pkexec or sudo.
- Both Linux packages need `git`, `lsof`, `procps` (`ps`) and libsecret at run
  time. The deb declares all of them, so apt installs them; AppImage users
  install them themselves. libsecret lets Electron keep the stored session's key
  in the desktop keyring.

The workflow fetches the complete tag history and refuses a version that is not
newer than the highest canonical `vX.Y.Z` or `vX.Y.Z-beta.N` tag. Stable versions
sort after beta versions for the same base version, and beta numbers use numeric
ordering. It also refuses an existing GitHub release version. The workflow never
publishes a release automatically. It does not deploy the hosted backend, publish
npm packages, or create Linux arm64, Intel Mac or Windows arm64 installers.
A failed build creates no draft release; retained artifacts may help diagnose
failures after installer verification. Retry before a draft exists, or use a new
version after a draft has been created.
