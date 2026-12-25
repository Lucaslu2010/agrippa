# Agrippa

[First conversation](../README.md) · [Desktop and CLI](native/desktop/README.md) · [Website](https://agrippa.wh1spered.com)

Windows, Linux and macOS can each host Agrippa work conversations. The [shared interface](native/desktop/GuardianUI/) talks to a desktop host, which runs the bundled agent and manages device connections. Start with a model in **Local only** mode. Registration is only available on the website. Sign in under **Settings → Connection** for same-account chat and synchronization.

An online desktop shares chat with devices on the same account by default. Choose **Turn off chat sharing** in **Settings → Connection** to stop access for this account on this computer. File recovery still requires approval from a device that holds the archive keys. Back up archive keys before upgrading and check compatibility of X-Wing archive grants and AES-256-GCM encryption.

To [copy model access to another desktop](docs/model-sync.md), open **Settings → Connection → Your devices** and click **Sync models** next to the destination. Choose providers and confirm your Agrippa password on the source. The other computer adds new providers automatically and keeps its current model selection. Both desktops and the account service need 0.3.1 or later.

Desktop work chats and side tasks support [local file and photo previews](native/desktop/README.md#attach-files-and-photos). Each draft keeps its own cards. Sending passes the paths along with the text.

## Download and use Agrippa

Visit the [official Agrippa downloads page](https://agrippa.wh1spered.com/#download) for available desktop applications and standalone CLI packages. For the CLI, extract the `-cli` archive, add its `Agrippa-CLI` directory to your PATH, and open a new terminal in your project:

```sh
agrippa
```

Use `/setup` and `/settings` to configure the local agent in a package that supports it. Older published CLI packages may only support remote chat. See the [desktop and CLI guide](native/desktop/README.md#run-the-local-agent) for prerequisites, platform details and remote chat. Check the download page for published versions; not every source-supported package is necessarily available there.

## Build the clients

Run commands from this directory. Check out the full `agrippa-runtime/` source, use Go 1.26 or newer and install the build tools for the selected platform. A single-platform build does not require the other operating systems.

| Target | Source build | Package contents |
| --- | --- | --- |
| Windows x64 | [PowerShell and Go](native/desktop/README.md#windows-x64) | Desktop ZIP with `Agrippa.exe` and `agrippa-cli.exe`, plus an optional standalone CLI ZIP |
| Linux x64 | [Go and Python](native/desktop/README.md#linux-x64) | Desktop tarball with `agrippa` and `agrippa-cli`, plus an optional standalone CLI tarball |
| macOS 14+ on Apple silicon | [Xcode and the Python framework](#apple-silicon) | Desktop ZIP containing `Agrippa.app` and an optional standalone CLI ZIP |
| iPhone and iPad | [Xcode project and simulator tests](native/ios/README.md) | Development build for iOS and iPadOS 17+ |

For desktop packaging on Windows or Linux install Node.js 22 or newer, Python 3.13 with pip, curl and the locked JavaScript dependencies. The terminal agent uses the same locked Node dependencies. Install Go 1.26 or newer and Python 3.13. Choose `macos`, `linux` or `windows` for `--platform`. This command cross-compiles the Go CLI and creates its archive and checksum without invoking Cargo.

```sh
npm ci --prefix native/desktop --ignore-scripts
python3 -B scripts/package-agrippa-release.py --platform macos --kind cli --out build/macos-cli
```

### Apple silicon

With Xcode and the Python.org 3.13.3 framework installed, prepare a fresh environment. Use the current [wheel lock](native/macos/requirements-0.3.1.lock), which includes the Anthropic Messages client and the cryptography update for archive key grants.

```sh
export AGRIPPA_BUILD_VENV="$PWD/build/agrippa-python"
./scripts/setup-macos-runtime.sh
./scripts/build-macos-app.sh
python3 -I scripts/check-agrippa-recovery.py build/Agrippa-macos-aarch64.zip
build/Agrippa.app/Contents/MacOS/agrippa-device chat --en
```

The build uses a local signature by default. A distribution build needs an existing signing identity. Set `AGRIPPA_SIGNING_IDENTITY` and `AGRIPPA_REQUIRE_SIGNED=1` to require it. Software signing and Apple notarization are separate steps. The archive check runs local conversation and recovery tests. Use trusted build outputs only.

### Optional cross-build

With Go, Python and the desktop JavaScript dependencies installed, build either x64 client from the same checkout. Choose fresh output directories.

```sh
npm ci --ignore-scripts --prefix native/desktop
python3 -B scripts/package-agrippa-release.py --platform windows --out build/windows
python3 -B scripts/package-agrippa-release.py --platform linux --out build/linux
python3 -B scripts/build-agrippa-go.py central --target linux/amd64 --out build/server/agrippa-central
```

### Runtime setup application

The optional setup application uses [Agrippa’s setup page](native/desktop/installer/index.html), the shared desktop styles, and the Go installer. It runs pinned runtime install scripts and delegates updates to the installed runtime’s hand-off script. Build on macOS with Xcode or build the Windows executable from either host.

```sh
python3 -B scripts/build-agrippa-go.py setup --out 'build/Setup/Agrippa Setup.app'
python3 -B scripts/build-agrippa-go.py setup --target windows/amd64 --out build/Setup/Agrippa-Setup.exe
```

Set `AGRIPPA_RUNTIME_OWNER` to the trusted runtime fork owner when running setup. Set `AGRIPPA_BUILD_PIN_COMMIT` when building an installer tied to a specific runtime revision.

### Combined downloads

The [build workflow definition](.github/workflows/build-artifacts.yml) describes separate native builders. It lives under `guardian/`, not the repository-root `.github/workflows/` directory, so GitHub Actions does not discover it there automatically.

| Target | What runs |
| --- | --- |
| `windows` or `linux` | Only that platform's desktop and standalone CLI. The Linux job also tests recovery with a local account service. |
| `cli` | Windows, Linux and Apple silicon terminal packages with checksums. The jobs build the Go client. |
| `macos` or `ios` | The Apple silicon package or the iOS simulator checks. |
| `all` | Full build, interoperability checks and combined downloads. |

If configured and run, the workflow produces artifacts; a pushed version tag is needed for its publishing path. To assemble the client archives from a directory of verified build outputs, run the following commands on Linux.

```sh
python3 -B scripts/package-agrippa-release.py --archives build/archives --out build/downloads
(cd build/downloads && sha256sum --check SHA256SUMS)
```

The packaging command validates archive layout, CPU architecture and runtime files. The standalone packages embed the shared host, agent source and dependency locks in the Go executable. See [Run the local agent](native/desktop/README.md#run-the-local-agent). The desktop packages include the Go device helper with the same terminal command. The output contains the packages, individual hashes, `SHA256SUMS`, `releases.json` and the two CLI installer scripts. The manifest distinguishes `desktop` and `cli` for each platform. The account server stays outside the downloads directory. Website deployment is separate from client packaging.

## Verify the clients

```sh
npm ci --ignore-scripts --prefix native/desktop
npm test --prefix native/desktop
./scripts/check.sh
./scripts/check-agrippa-clients.sh
# Also check the download page against the locally assembled package metadata.
AGRIPPA_TEST_DOWNLOADS=build/downloads node scripts/test-agrippa-portal.cjs
```

On Windows, run the npm commands and [native package validation](native/desktop/README.md#verify-the-packages) in PowerShell. The workspace gate includes the Unix account service. The browser checks require Chrome and the locked `playwright-core` dependency in `agrippa-runtime/node_modules`. Linux and macOS exercise the local website, shared desktop host and interactive CLI with disposable peers. Apple hosts also check Swift interoperability. The native package tests verify the shipped runtime, the UI and both CLI executables on Windows or Linux.

## Accounts and compatibility

[agrippa-central](crates/agrippa-central/README.md) provides account management, device enrollment, signalling, the companion relay and synchronization. A signed-in computer can explicitly share conversation text with the web, mobile or CLI client. The host retains project and approval controls. Back up keys and verify protocol compatibility across devices before an upgrade.

Historical directory names, profile paths and credential identifiers remain for compatibility. The [upstream MIT license](agrippa-runtime/LICENSE) and attribution ship with the runtime.

---

## Legacy GAP reference

The remaining sections document the shared-key relay, hub and worker. Use these instructions only when developing that stack. The published clients connect to the account service described above.

## Roles

Three binaries. Which you run depends on what the machine is for.

| Platform | `guardian-hub` (user client) | `guardian-agent` | `gap-bus` (server) |
|---|:--:|:--:|:--:|
| iOS / Android | No GAP hub | — | — |
| macOS | ✓ | ✓ | — |
| Windows | ✓ | ✓ | ✓ |
| Linux | — | ✓ | ✓ |

The **server** relays frames but has no payload-decryption key. GAP v2 requires a
fresh connection challenge, a version/identity/capability-bound proof, and `ready`
before a connection is usable. Public clients require WSS with certificate
verification; race/reconnect selects a fully authenticated ready connection.
The relay receives only `GUARDIAN_BUS_AUTH_KEY`, never the payload passphrase
`GUARDIAN_KEY`. Group members still share trust; this is not Agrippa account-level
isolation or device-specific settings administration.

Direct frames remain encrypted until recipient ACK. Relay v2 uses bounded SQLite
stores, not whole-file JSON rewrites. `GUARDIAN_BUS_STATE` selects a dedicated
private SQLite path (default `~/.guardian/relay/bus-v2.sqlite3`). Separate archive
cursors are transport resume positions, not authenticated event order. Legacy
JSON is refused unless explicitly quarantined; v1/v2 cannot be mixed.

Hub credentials and provider administration are **local-only**. Public
GAP replies contain explicit metadata, not secret envelopes or private settings.

## Build the legacy roles

```sh
go -C go build -mod=readonly -trimpath -o ../build/gap/ ./cmd/gap-bus ./cmd/gap-probe ./cmd/guardian-client ./cmd/guardian-agent ./cmd/guardian-hub
```

### Windows relay package

On a Windows build machine, from PowerShell:

```powershell
.\scripts\build-windows-server.ps1
```

The same build can be started from `cmd.exe` with
`scripts\build-windows-server.cmd`.

Build with Go 1.26 or newer. The relay host does not require Claude or Codex.

The legacy relay has its own build artifact. The Agrippa site offers desktop applications and standalone terminal clients for Windows, Linux and macOS.

The Windows script creates `build\guardian-server-windows.zip` containing `gap-bus.exe`,
`gap-probe.exe`, `run-gap-bus.cmd`, and `allow-firewall.cmd`. The script builds Windows x64 with Go. The relay forwards encrypted GAP frames. Legacy project agents use
`claude` or `codex` from the host `PATH`. All three Agrippa desktop apps
carry their own harness.

The legacy GAP Linux build includes the worker and relay. For a graphical
Linux client or terminal chat, use the [Agrippa packages](native/desktop/README.md).

## Run

```bash
# Load GUARDIAN_KEY on clients from private secret configuration.
# Provision only its domain-separated GUARDIAN_BUS_AUTH_KEY on the relay.
# Never put secret values in plaintext command arguments/history.
export GUARDIAN_BUS='wss://a.example/gap,wss://b.example/gap'

guardian-agent           # on each machine holding projects
guardian-hub "get the screensaver tests passing"
guardian-hub             # no argument: asks out loud, listens for the answer
# Persistent client/API service (no one-shot secretary goal):
GUARDIAN_HUB_SERVICE=1 guardian-hub
```

On a relay with only its independent auth key configured:

```bash
gap-bus 127.0.0.1:9500
```

Put an operator-configured TLS reverse proxy in front; do not expose plaintext
9500. Only explicitly opted-in literal loopback development connections can use
WS (`GUARDIAN_ALLOW_INSECURE_LOOPBACK=true`), never a public plaintext exception.

## Check

Run the reproducible project gate from the repository root:

```sh
./scripts/check.sh
```

The gate checks Go formatting, vet, workspace tests, and Node and UI resources. On macOS it also runs Swift checks. Use `./scripts/check.sh --rust-reference` to include the original Rust comparison suite.

The ignored Hub forwarding/workspace process suite uses isolated loopback
processes, temporary state and synthetic keys. It needs prebuilt relay and agent
binaries (or `GAP_BUS_BIN` / `GUARDIAN_AGENT_BIN` overrides):

```bash
cargo build --locked -p gap --bin gap-bus -p guardian-agent --bin guardian-agent
```

```bash
cargo test --locked -p guardian-hub --test reply_binding_e2e -- --ignored --nocapture
```

On Unix this includes empty-file creation/truncation through a real target agent,
base-hash conflicts, mixed empty/multi-chunk counters and malformed chunk rejection.
The source is a stand-in peer; no model-backed agent task or production service is
needed for the workspace cases. Non-Unix workspace mutations still fail closed.

The public relay requires the independent `GUARDIAN_BUS_AUTH_KEY` and verifies
one-use, short-lived challenge-response proofs. It does not need `GUARDIAN_KEY`
and cannot decrypt sealed conversation bodies. Challenge-response does not
replace TLS or make a weak group passphrase resistant to offline guessing.

Hub model providers are bootstrapped once from `~/.guardian/hub.toml`; thereafter
the local profile controls active providers, endpoints and key references.
Deleting or pausing a profile entry is honored after restart, and an intentionally
empty profile is not repopulated from TOML. See the local settings guide.

The source tree includes [config.example.toml](config.example.toml) as a
starting point for the legacy Hub.

```toml
[[providers]]
id = "gateway"
base_url = "https://your-gateway/v1"
api_key_env = "YOUR_TOKEN_ENV"
models = ["fast-model", "strong-model"]   # tried in order

```

On first launch the legacy hub migrates this explicit list into
`~/.guardian/models.json`, where it becomes the user-owned global fallback
hierarchy. It is evaluated in that exact order even across providers; health
can temporarily cool an unavailable entry but never silently rewrites it.
Each Hub decision records attempted provider/model, success or failure,
latency, fallback use, and token counts when reported by the provider in the
same durable model-state file.
The legacy coordinator uses remote provider APIs for its decisions. A local agent is a
local execution process, not a local inference server.

Hub state, including its stable device identity, lives in
`~/.guardian/hub-state.json` by default. Set `GUARDIAN_HUB_STATE` or
`GUARDIAN_DEVICE_ID` only when you intentionally need a separate client
identity. Agent task records live at `~/.guardian/agent-tasks.json`; its
stable default device ID lives at `~/.guardian/agent-device-id` and may be
explicitly overridden with `GUARDIAN_ID`.

Each durable task record retains execution-attempt IDs, timing, tool/session
metadata, and terminal outcome for recovery diagnostics; result replay carries
that history into another Hub as well, along with the latest meaningful
progress message.

### Security retention and approval limits

Hub replies are authorized against the outbound request's peer, response kind,
recipient and conversation/task headers before entering task history or model
context. Unsolicited replies are not cached. Discovery is a separate, bounded,
short-lived collection; it grants no authority to answer another peer's work.

Hub and agent state remain atomic JSON snapshots, now capped at 32 MiB each.
Hub history retains at most 512 events / 1 MiB per conversation and 8,192 events /
8 MiB globally (256 KiB per event), while sequence high-water marks and relay
cursors survive pruning. Hub collections have explicit admission limits,
including 4,096 tasks and continuation receipts, 1,024 conversations, and
131,072 seen event identities. Agent task admission stops at 4,096 durable
records; captured artifacts are also capped cumulatively at 1 GiB / 4,096 objects.
These are bounded snapshots, **not an append-only storage migration**.

Replay-protection identities and accepted task receipts are never silently
expired or evicted to make room. Capacity exhaustion rejects new admissions;
old records remain available. Do not delete/reset identity ledgers to clear a
quota on a live relay: that would allow old requests to execute again. Larger
or oversized legacy state requires an explicit offline migration preserving
identities, not an automatic empty-state reset. Retained event counts describe
available history, not lifetime event totals.

Smart Approval evaluates a flagged operation's effects, scope and reversibility.
A reviewer can approve a small set of inert shell commands and isolated Python
literal output on the host. On macOS, selected desktop projects also support
one-shot Python analysis in a fresh interpreter under a read-only project sandbox
with networking disabled. Quoted inline scripts and heredocs can use this path
when the sandbox starts successfully and the command passes the existing security
checks. Persistent `execute_code` kernels retain the inert literal/pass limit for
automatic approval. The usual approval flow handles other flagged operations.

Workspace mutations use pinned Unix directory descriptors, no-follow component
traversal and descriptor-relative rename/deletion, including staging paths.
They fail closed on non-Unix until an equivalent safe implementation exists.
This prevents parent-symlink redirection, not arbitrary interference by a
hostile same-user writer (such as moving an already-open directory).


Task requests may include an explicit `artifact_paths` array (relative to the
selected project), for example `{"artifact_paths":["build/test-report.json"]}`.
The agent validates those paths, enforces per-file and per-task quotas, hashes
and copies the files into its durable `artifacts/` store, and includes portable
artifact metadata in the task result. Arbitrary absolute paths and traversal
outside the project are rejected.

Workspace applies require a device-local approved root:

```sh
export GUARDIAN_WORKSPACE_ROOT="$HOME/Developer"
```

Remote messages can name a project and relative paths, but cannot choose this
root or escape it through traversal or symlinks. Manifest-declared deletions
also require the destination file to match the shared base hash; divergent
local edits are surfaced as conflicts instead of being removed.

`SyncWorkspace` transfers empty files as one verified zero-byte chunk using the
existing workspace protocol. This creates missing files and truncates nonempty
files only when `base_hashes[path]` matches their current contents; an already
empty file is safe to reapply without a base. Successful counters include each
acknowledged empty file in `files` and add zero to `bytes`. Conflicts return an
error rather than successful counters; a sync is not a workspace-wide transaction,
so files acknowledged before a later conflict may already have been applied.

For multiple projects or devices, use
`~/.guardian/workspace-destinations.json` (override with
`GUARDIAN_WORKSPACE_DESTINATIONS`):

```json
{
  "device_roots": { "agent-uuid": "/Users/me/Developer" },
  "project_destinations": {
    "SwiftUI-App": { "agent-uuid": "/Users/me/Developer/SwiftUI-App" }
  }
}
```

The project entry overrides the generic root; neither path is supplied by a
remote workspace message.

Alternate clients use the same encrypted GAP connection and can request:

```text
SubscribeConversation / SyncConversation
ListConversations / SendMessage
ListTasks / InspectTask / TaskCancel / TaskContinue
InspectDiagnostics
ListArtifacts / InspectArtifact
ListDevices / InspectDevice
ListModels / EnableModel / DisableModel / ReorderModel
GetSettingsProfile / SyncSettingsProfile / ListProviders (metadata only)
WorkspaceManifest / WorkspaceRequest / WorkspaceApplied
SyncWorkspace (source_device, target_device, project, workspace_id, optional base_hashes)
ArtifactRequest / ArtifactChunk
SideTaskStart / SideTaskMessage / InspectSideTask / ListSideTasks / SideTaskStop
```

Clients persist relay-scoped archive cursors separately from authenticated
sender sequences. A cursor is only a replay hint, never task identity or event
authority. The relay replays opaque v2 frames without rewriting authenticated
headers and without a payload-decryption path.

`guardian-client` is a small reference CLI for these operations. It reads
`GUARDIAN_KEY` and `GUARDIAN_BUS`, then accepts an operation plus JSON body,
for example:

```sh
guardian-client list-tasks '{}'
guardian-client list-models '{}'
guardian-client sync-conversation '{"conversation_id":"...","cursor":12}'
guardian-hub settings refresh  # offline local administration; stop Hub first
guardian-client enable-model '{"provider_id":"gateway","model_id":"strong-model"}'
guardian-client send-message '{"conversation_id":"...","content":"Continue"}'
guardian-client get-artifact '{"device_id":"agent-...","artifact_id":"...","offset":0}'
guardian-client start-side-task '{"conversation_id":"...","instruction":"Review the failing test"}'
guardian-client message-side-task '{"side_task_id":"...","message":"Focus on the parser"}'
guardian-client list-side-tasks '{"conversation_id":"..."}'
guardian-client stop-side-task '{"side_task_id":"..."}'
```

`get-artifact` resumes from the requested offset and assembles all bounded
chunks into one base64 payload, validating offsets and the advertised size.
`sync-conversation` persists the latest per-conversation cursor under
`~/.guardian/client-cursors.json` (override with `GUARDIAN_CLIENT_STATE`) when
the caller does not provide one, so reconnecting clients request only missing
events.

`TaskCancel` records durable cancellation intent, not an immediate terminal
execution outcome. Its reply reports the last known task state and
`cancellation_pending`; inspection exposes `cancellation_requested_at_ms` while
intent is pending. A send/registration failure leaves that intent visible and
retryable, including after Hub restart. Repeat the cancellation request to
retry forwarding; there is no automatic cancellation retry queue. An authorized
terminal outcome clears the intent, and completion or failure may win the race.
The agent persists cancellation before signaling its existing execution watcher
or confirming `cancelled`; unknown tasks and failed writes are not success.
Agent-confirmed durable cancellation is not proof of process-tree termination
and cannot retract input already sent to an existing terminal session.

Task-status projection rejects backward execution phases while allowing skipped
forward observations and `running`/`waiting` changes. Four durable status
watermarks separate assigned-agent/coordinator and conversation-event/direct-frame
sequence domains. Only positive original authenticated sequences establish
freshness; relay cursors and synthesized local history sequences do not.
Unsequenced legal active-phase updates retain arrival-order semantics. A matching
detailed terminal result can still supplement its status with an older or absent
sequence.

Side-task startup and messages are stored in the isolated side-task record and
receive bounded-context model responses; only an explicit stop/compact
operation emits one structured result into the main conversation.
If no explicit compact fields are supplied on stop, the side agent generates
that structured summary from its own isolated messages. Completion atomically
stores one immutable result event sourced as the publishing Hub, preserving GAP
header/body authentication. Repeated stops reuse that receipt without another
summary call or event ID, even after history pruning or Hub restart. Publication
precedes the success response and request ACK; replay retries a failed publication
through the bounded completion cache. This is event-level idempotency, not proof
that every peer durably projected the event or durable exactly-once execution
for side-task startup/messages. Legacy completed sides without a stored receipt
require explicit recovery; a retry fails rather than inventing a result.

An optional mihomo instance for the legacy hub can be configured in `hub.toml`.
The hub starts and monitors its own proxy process and routes provider HTTP through it.
System proxy settings stay unchanged.

```toml
[proxy]
mode = "guardian"
route = "proxy" # direct | proxy | direct_then_proxy
executable = "/usr/local/bin/mihomo"
config_path = "/Users/me/.guardian/mihomo.yaml"
proxy_url = "http://127.0.0.1:7890"
readiness_addr = "127.0.0.1:9090"
```

`direct_then_proxy` tries the provider directly first and only retries through
the legacy hub's proxy when that direct request fails; `proxy` routes every
provider request through it.

Agents honor `GUARDIAN_PROXY_URL` when spawning Claude/Codex, injecting only
child-process proxy variables (`HTTP_PROXY`, `HTTPS_PROXY`, and equivalents).

The Windows, Linux and macOS apps connect to the bundled Agrippa runtime
through an authenticated loopback gateway. Device registration, encrypted chat
and synchronization use the Agrippa account service. The [harness notes](AGRIPPA_HARNESS_NOTES.md)
and [project overview](../README.md) cover desktop setup and current limitations.


## Speech

The legacy hub uses the macOS `say` command for speech synthesis. Non-macOS
speech output falls back to text. These hub speech commands do not apply to the iOS companion.

STT is the platform recognizer via a small native helper:

```sh
swiftc -O native/macos/guardian-stt.swift -o guardian-stt   # then put it on PATH
```

The macOS helper requests on-device recognition when the recognizer supports
it; it does not enforce an offline-only guarantee when that support is absent.
Non-macOS speech input is not implemented by the legacy hub.

## How agents are driven

Two modes:

- **project** — runs `claude` or `codex` in a project directory. The directory
  sets the whole context: `CLAUDE.md`, the file tree, tool scope. Session ids
  are threaded per project, so step 3 remembers step 1.
- **terminal** — types a line into a terminal session you already have open.

### Surviving a flaky API

A one-shot run throws away everything it did if the API drops mid-turn. The
session survives that failure, so the worker resumes it with `continue` — picking
up from the work already done, the same thing you'd do by hand.

The two cases are treated differently on purpose:

| Failure | Retry sends | Why |
|---|---|---|
| Died before a session existed | the original prompt | Nothing happened yet; safe to redo |
| Died mid-turn, session exists | `continue` | Work survives; redoing it could repeat side effects |

Up to 3 retries with backoff. The result reports `continues: N` so you can see
when the API was misbehaving. On the hub side, provider errors are classified
before retrying — overload, rate limits and dropped connections are waited out
(honouring `Retry-After`), while a bad key or malformed request falls straight
through to the next model instead of wasting attempts.

### Terminal injection

`ioctl(TIOCSTI)` is not used: macOS and Linux both disabled it, because it let
any process forge keystrokes into a terminal it didn't own (verified on macOS
26 — the constant still exists, the call returns `EPERM`).

The legacy worker uses the terminal APIs below.

| Terminal | Mechanism | Needs |
|---|---|---|
| Terminal.app | `do script … in selected tab of window id N` | nothing |
| tmux | `send-keys` | session inside tmux |
| screen | `stuff` (with `-p 0`) | session inside screen |

Terminal.app works on tabs you already have open — no multiplexer, no
accessibility permissions, no custom terminal. Each listed session also reports
what is running in it, so the hub can avoid a tab already busy in an agent.

## Security

- Frames are AES-256-GCM sealed; the key is PBKDF2-HMAC-SHA256 over a shared
  passphrase. Only the routing header is cleartext, because the server has to
  read it to route. Payloads it cannot decrypt.
- A frame that fails to open is dropped with no reply — wrong passphrase and
  tampering are indistinguishable and both fail closed.
- **Agents resolve project paths from their own index, never from the message.**
  A caller chooses *which known project*; it cannot name an arbitrary path.
- Rotate access by changing the passphrase; a device without the new one is out.

## Tests

```sh
./scripts/check.sh
```

See [Check](#check) for the gate's coverage and limitations.
