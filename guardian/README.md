# Guardian

Guardian is the legacy name for Agrippa's desktop runtime and experimental distributed components. The macOS application runs a bundled harness; the separate legacy GAP stack contains a relay, agent and hub. Full cross-device execution remains a development goal.

## Agrippa accounts and device transport

Agrippa adds an independent username/password account center, account-isolated
device discovery, real WebRTC P2P requests and encrypted WSS relay fallback.
The macOS app includes **Agrippa account & devices** and a bundled
`agrippa-device` companion. The deployed center is
[agrippa.wh1spered.com](https://agrippa.wh1spered.com).

The account layer supports peer connectivity checks and bounded synchronization,
including encrypted blob transfer; it does not provide arbitrary remote execution. It does **not** replace the existing local Harness/Hermes runtime or
connect legacy GAP task execution to the new account layer. The role matrix and
shared-key relay instructions below describe the legacy GAP stack, not Agrippa
authentication or its account isolation.

## Roles

Three binaries. Which you run depends on what the machine is for.

| Platform | `guardian-hub` (user client) | `guardian-agent` | `gap-bus` (server) |
|---|:--:|:--:|:--:|
| iOS / Android | Planned client; not provided here | — | — |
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

Rust Hub credentials and provider administration are **local-only**. Public
GAP replies contain explicit metadata, not secret envelopes or private settings.

## Build

```sh
# Linux — agents and servers only
cargo build --release --target x86_64-unknown-linux-musl -p guardian-agent -p gap

# Windows — all three roles
cargo build --release --target x86_64-pc-windows-gnu

# macOS
cargo build --release
```

### First release outputs

The intended first desktop/server split is:

```sh
# macOS desktop app (requires a prepared .venvs/hermes-harness)
./scripts/build-macos-app.sh
open build/Guardian.app
```

The desktop build requires Rust, Xcode command-line tools and a prepared
Python 3.11–3.13 environment at `.venvs/hermes-harness`; see the
[macOS build instructions](../README.md#deploy-the-macos-app). Existing build
outputs are not overwritten.

On a Windows build machine, from PowerShell:

```powershell
.\scripts\build-windows-server.ps1
```

The same build can be started from `cmd.exe` with
`scripts\build-windows-server.cmd`.

The script fails early with a useful toolchain error if Cargo cannot produce
`gap-bus.exe`; no Claude or Codex installation is needed on the relay host.

The repository also contains [build-artifacts.yml](.github/workflows/build-artifacts.yml),
which builds the Windows ZIP on `windows-latest` and the macOS archive on
`macos-14` when manually dispatched or when a version tag is pushed.
All release builds use `Cargo.lock` and the repository's stable Rust toolchain
policy.

Pushing a version tag also publishes both archives and their checksums as a
GitHub Release; manual dispatch remains useful for testing artifact builds
without publishing a release.

Each archive is accompanied by a `.sha256` checksum file for transfer
verification.

This produces `build\guardian-server-windows.zip` containing `gap-bus.exe`,
`gap-probe.exe`, `run-gap-bus.cmd`, and `allow-firewall.cmd`. The script uses
the native Windows Cargo toolchain by default; set
`$env:GUARDIAN_CARGO_TARGET` only when deliberately cross-compiling. The
Windows relay is independent of the model tools: it only forwards
already-encrypted GAP frames. Legacy project agents use `claude` or `codex`
from the host `PATH`; the macOS desktop app uses its bundled harness.

`guardian-hub` is deliberately excluded from Linux: it is the user-facing client,
and Linux boxes here are headless agents. It also avoids needing a musl C
toolchain for `ring`.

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

It checks Rust formatting, selected dependency security-version baselines,
strict Clippy and workspace tests. When Node is available it also runs UI,
user-journey, resource and signing-script checks; on macOS with `swiftc`, it
runs Swift type checking and native conversation regression checks. Python
harness tests, signed app validation and real cross-device deployment are
separate; the version baseline is not a full vulnerability scan.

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
empty profile is not repopulated from TOML.

The source tree includes [config.example.toml](config.example.toml) as a
starting point for the legacy Hub.

```toml
[[providers]]
id = "gateway"
base_url = "https://your-gateway/v1"
api_key_env = "YOUR_TOKEN_ENV"
models = ["fast-model", "strong-model"]   # tried in order

```

On first launch Guardian migrates this explicit list into
`~/.guardian/models.json`, where it becomes the user-owned global fallback
hierarchy. It is evaluated in that exact order even across providers; health
can temporarily cool an unavailable entry but never silently rewrites it.
Each Hub decision records attempted provider/model, success or failure,
latency, fallback use, and token counts when reported by the provider in the
same durable model-state file.
Guardian uses remote provider APIs for secretary decisions; a local agent is a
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

Auto-mode smart approval is intentionally conservative: a reviewer APPROVE is
necessary but not sufficient. Only a small deterministically supported grammar
may skip human approval (inert shell output and literal-print-only fresh Python
invocations with mandatory `-I -S` to disable untrusted startup imports). Redirects,
heredocs, execution flags and unsupported commands go
to the existing human path. Persistent `execute_code` kernels can rebind even
`print`, so their automatic ceiling permits only inert literal/pass statements;
other code requires the configured human approval flow. Explicit user bypass
and existing hard-deny floors are unchanged.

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
guardian-hub settings refresh  # offline local administration; stop Rust Hub first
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

An optional Guardian-scoped mihomo can be configured in `hub.toml`. Guardian
starts and stops only its own process, routes its provider HTTP through the
local proxy, monitors readiness, restarts an exited Guardian-owned process,
and never changes system proxy settings:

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
the Guardian-owned proxy when that direct request fails; `proxy` routes every
provider request through it.

Agents honor `GUARDIAN_PROXY_URL` when spawning Claude/Codex, injecting only
child-process proxy variables (`HTTP_PROXY`, `HTTPS_PROXY`, and equivalents).

The macOS app bundles `agrippa-device` and its own Guardian Harness, which it
connects to through an authenticated loopback gateway. Account/device controls
and synchronization are separate from the legacy shared-key GAP stack described
above. See the [harness notes](HERMES_HARNESS_NOTES.md) and the
[project overview](../README.md) for desktop setup and current limitations.


## Speech

The legacy hub uses the macOS `say` command for speech synthesis. Non-macOS
speech output falls back to text; native iOS and Android clients are not
provided.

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
session survives that failure, so Guardian resumes it with `continue` — picking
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

Guardian uses each terminal's own supported API instead:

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
