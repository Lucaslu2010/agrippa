# Agrippa

[![License: CC BY-NC 4.0](https://img.shields.io/badge/License-CC_BY--NC_4.0-lightgrey.svg)](https://creativecommons.org/licenses/by-nc/4.0/)

The name is inspired by **Marcus Vipsanius Agrippa**.

**The future goal: start work on one device, let it continue on an always-on computer, and pick it up from another device with the conversation, files, and results intact.**

Coding-agent work is often tied to the laptop, terminal, and session where it began. Closing that laptop or moving to a phone makes the work difficult to supervise or continue. Agrippa aims to solve this with a persistent AI secretary: clients provide a view of the work, while execution and recoverable state can live elsewhere.

It also addresses a smaller, everyday problem: exploring a subproblem can fill the main conversation with tangents. Agrippa's **side tasks** provide a separate conversation for that work and merge back a concise result when requested.

**Current status:** the macOS app bundles its agent runtime and supports local conversations, conversation-linked side tasks, and canonical conversation branches. Experimental account-scoped device discovery, peer connectivity, encrypted relay fallback and synchronization components are also present. The full multi-device execution experience remains a development target.

## Planned structure

The [distributed architecture plan](guardian/GUARDIAN_DISTRIBUTED_ARCHITECTURE_PLAN.md) describes these responsibilities:

```text
Mac / Windows / phone / tablet clients
                  ↕
       Persistent Guardian network
  conversations · tasks · events · artifacts
                  ↕
       Always-on execution agents
         projects and workspaces
```

- **Clients / hubs:** present conversations, submit instructions, inspect results, and control tasks.
- **Execution agents:** run project work on the computer holding its workspace, independently of the originating client.
- **GAP relay:** route and retain encrypted messages so disconnected clients can recover missing events.
- **Persistent task and workspace state:** preserve execution attempts, changes, artifacts, and synchronization cursors.
- **Local side agents:** explore a bounded subproblem alongside a conversation and return a compact handoff.
- **Model routing:** follow the user's ranked remote-model hierarchy, with visible fallback behavior.

The intended experience includes closing the initiating MacBook, continuing execution elsewhere, reopening the conversation on a phone, and later synchronizing the changed workspace back to the MacBook. A local agent means a local execution process; the plan uses remote model providers for inference.

## What works in the current implementation

### macOS desktop app

- Persistent local conversations with rename, pin, archive, duplicate, and delete actions.
- Streaming replies and model/tool activity status from the bundled harness.
- Provider configuration, model discovery, and a user-ordered execution-model hierarchy.
- A separate reviewer-model hierarchy for automatic approval review, with human approval controls when review cannot resolve a request.
- Conversation-linked side tasks with separate transcripts and an **End & merge** handoff.
- Canonical conversation branches from a completed assistant reply, with an explicit preview and confirmation before returning a generated summary to the parent.
- An encrypted native credential vault with a Keychain-protected root key, and local or account-scoped runtime homes.

The desktop app launches its own authenticated loopback gateway and bundled runtime. Its current chat/side-task workflow does **not** require deploying the distributed relay.

### Distributed components in the source tree

The account-scoped Agrippa layer comprises `agrippa-central`, `agrippa-device`, and `agrippa-protocol`: account authentication, device discovery, WebRTC connectivity, opaque relay fallback, and bounded synchronization. The account transport does not provide arbitrary remote task execution. See the [central service reference](guardian/crates/agrippa-central/README.md).

The separate legacy GAP workspace includes `guardian-hub`, `guardian-agent`, `gap-bus`, and the `guardian-client` CLI. It contains encrypted relay/backlog handling, durable task records, conversation synchronization, workspace/artifact transfer primitives, and model routing. GAP's shared-key trust model is distinct from Agrippa account isolation.

These components are a development foundation. Their presence does not mean the current Mac app exposes the complete distributed plan or that every target platform has a finished client.

| Area | Current implementation | Planned destination |
| --- | --- | --- |
| Main conversation | Local macOS UI and bundled harness | One durable conversation accessible across clients |
| Side tasks | Isolated contextual branches with explicit summary handoff | Available on each capable client alongside distributed work |
| Execution | Local desktop harness; separate Rust worker/orchestrator code | Persistent execution on always-on devices |
| Files and artifacts | Rust transfer and conflict-protection primitives | Integrated workspace recovery and synchronization across devices |
| Mobile | Protocol/design work | Phone/tablet clients that reconnect and continue existing work |
| Model routing | Ranked execution and approval-review routes | Consistent routing and observability throughout the network |

## Side tasks

A side task is a focused branch of the conversation currently selected in Agrippa. For example, while discussing a feature, you can start a side task to inspect a dependency, compare two approaches, or investigate a bug.

### Workflow

1. Open the parent conversation and use its **Side task** control.
2. Enter a focused instruction. Agrippa creates a separate harness session with a bounded snapshot of the parent's conversation and your instruction.
3. Read its output in the side panel. After a reply finishes, send follow-up messages there to refine the investigation.
4. Keep the main conversation available while the branch has its own transcript.
5. Choose **End & merge** when the branch is ready to report back.

```text
Main conversation ────────────────────────────────→ continues
        │                                  ↑
        └→ bounded context → Side task → concise handoff
                              ↕
                       separate follow-ups
```

### What gets merged

Agrippa asks the same side-task session to produce a handoff containing its outcome, important evidence or changes, unresolved risks, and a recommended next step. It inserts that result into the **recorded parent conversation**, where it becomes context for the next main-agent submission. The detailed side transcript remains separate.

If **End & merge** is clicked during a running turn, the task enters an ending state and waits for that reply to finish before requesting the summary. A failed or empty handoff remains retryable. This action is a summarization handoff, rather than an immediate process-cancellation guarantee.

### Context boundaries

- A task belongs to its original, non-archived parent conversation.
- Switching conversations does not reassign the task's parent.
- Side sessions disable implicit persistent-memory loading and session search, using the supplied context snapshot for inherited conversation context.
- Intermediate side-task messages stay out of the main transcript until the handoff.
- Archiving a parent makes its tasks unavailable until restored; deleting it removes its side-task records.

This isolates conversation history. It does not create a separate filesystem sandbox or worktree: coordinate concurrent file edits when agents share a workspace.

### Canonical conversation branches

For an eligible completed assistant reply, **Continue…** can create a canonical child conversation from the selected point. The runtime preserves a frozen model and tool-history snapshot; the inherited text shown in the UI is display provenance, not a replacement for that execution context. Parent and child share workspace files, not filesystem isolation.

A child can generate a return summary, but it is not attached to the parent until explicitly previewed and confirmed. This is distinct from the side-task **End & merge** flow above. Saved operations with unknown outcomes require reconciliation rather than automatic replay; cancellation is not proof that work was rolled back. Legacy display-only branches cannot execute as canonical children, and incompatible saved runtime snapshots may be rejected.

## Harness foundation

Agrippa's agent harness is based on **[Hermes Agent by Nous Research](https://github.com/NousResearch/hermes-agent)**.

The vendored, version-pinned source lives in `guardian/hermes-agent/`. Hermes provides the agent loop, tools, session mechanics, streaming, and approval protocol. Agrippa supplies its product UI, persisted desktop state, provider credentials, model ordering, and side-task lifecycle.

The Mac app bundles its own harness snapshot and Python environment. It launches `GuardianHarness/guardian-harness` through an authenticated, loopback-only Agrippa runtime and uses a local or account-scoped runtime home; a separately installed Hermes Desktop or CLI is not required. See [the harness integration notes](guardian/HERMES_HARNESS_NOTES.md).

## Platform support

| Platform | Current deployment path |
| --- | --- |
| macOS | Native AppKit/WebKit desktop app, built locally with Xcode command-line tools. The build script targets the host's Apple Silicon or Intel architecture. No explicit minimum macOS release is declared by that script. |
| Windows | Experimental Rust relay, agent, and hub components built with a native Rust toolchain. No finished native Windows Agrippa client is established by the macOS app build. |
| Linux | Experimental headless Rust relay and agent. The user-facing `guardian-hub` is excluded on Linux. |
| iOS / Android | Planned Agrippa client platforms; no native mobile deployment is provided here. |

## Deploy the macOS app

The project is named Agrippa. Existing source directories, executable names, app bundles, and environment variables still use the legacy `guardian` naming shown in the deployment commands below.

Run from this repository's `guardian/` directory:

```sh
cd guardian
xcode-select --install
```

The bundled harness requires **Python 3.11–3.13**. Create the environment at the exact path expected by the build script; this example uses Python 3.13:

```sh
python3.13 -m venv .venvs/hermes-harness
.venvs/hermes-harness/bin/python -m pip install --upgrade pip
.venvs/hermes-harness/bin/python -m pip install './hermes-agent[web]'
./scripts/build-macos-app.sh
open build/Guardian.app
```

The script builds the native shell and `agrippa-device`, bundles the harness and Python runtime, and creates a ZIP with a checksum. It refuses to overwrite an existing app, archive, or checksum; remove or relocate old outputs yourself, or pass unused app and archive paths as the first two arguments. Without a signing identity it creates a development build. Set `GUARDIAN_SIGNING_IDENTITY` to a persistent certificate identity for signing and `GUARDIAN_REQUIRE_SIGNED=1` to require it; cross-update Keychain trust still requires verification. Test the resulting app on the intended macOS environment.

### First launch

1. Open **Settings → Providers** and add an API endpoint/account.
2. Refresh its models and add an execution model to the hierarchy.
3. Order fallback models as desired.
4. Configure the separate approval-reviewer hierarchy if using automatic review.
5. Send a message in a conversation, then start a side task from that conversation.

Inference requires access to the configured provider. The desktop chat workflow uses its bundled harness rather than requiring a separate Claude/Codex CLI installation.

## Deploy the experimental distributed services

This is a separate development path from the desktop workflow. Install Rust using the repository's toolchain configuration and build on each host from `guardian/`.

**macOS or Windows:**

```sh
cargo build --release
```

**Linux:**

```sh
cargo build --release -p gap -p guardian-agent
```

Configure the same private `GUARDIAN_KEY` and a `GUARDIAN_BUS` WSS relay URL on participating endpoints. Provision the separate `GUARDIAN_BUS_AUTH_KEY` on the relay; do not give it the payload key. Supply secrets through private configuration rather than shell history. Public relay connections require TLS; plaintext WS is restricted to explicitly opted-in loopback development connections.

Run the roles on their respective machines:

| Role | Command |
| --- | --- |
| Relay server | `./target/release/gap-bus 127.0.0.1:9500` behind a TLS reverse proxy |
| Project worker | `./target/release/guardian-agent` |
| macOS/Windows coordinator | `./target/release/guardian-hub "your task"` |

Windows executables are under `target\release\` with `.exe` suffixes. Expose only the TLS proxy's configured port through the server firewall, not the plaintext relay listener. Worker machines need the relevant `claude` or `codex` executable and its configured account; the relay does not. The worker discovers project directories from local Claude/Codex session records.

See the [service reference](guardian/README.md) for provider configuration, workspace destinations, task inspection, and protocol operations. Treat multi-device deployment as experimental and validate its recovery behavior for your setup.

## Development checks

From `guardian/`, with Rust, Node.js, and the macOS developer tools installed:

```sh
./scripts/check.sh
```

The gate covers Rust formatting, selected dependency security-version baselines, strict Clippy and workspace tests; it also runs UI and signing-script checks when Node is available, and Swift type checking plus native conversation regression checks on macOS when `swiftc` is available. The baseline is not a complete vulnerability scan. Python harness tests, signed app validation and real cross-device deployment are separate from this gate.

## License

Copyright © 2026 Lucaslu2010, for original contributions.

Except for third-party material and files with a separate license notice, the
original project source code and documentation are licensed under
[Creative Commons Attribution-NonCommercial 4.0 International
(CC BY-NC 4.0)](https://creativecommons.org/licenses/by-nc/4.0/).
See [LICENSE](LICENSE) for the full legal text.

You may share and adapt the covered material for noncommercial purposes, provided
you give appropriate credit, link to the license, and indicate changes. Commercial
uses requiring permission under copyright are not granted by this license; seek
separate permission from the relevant rights holder. The full license, including
its exceptions and limitations, governs.

Third-party code, assets, and dependencies retain their own licenses. This notice
does not replace those licenses or restrict rights they independently grant.

The modified Hermes Agent snapshot in `guardian/hermes-agent/` is excluded from
the root CC BY-NC grant and retains its existing licenses, including the
[Hermes MIT license](guardian/hermes-agent/LICENSE). See
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Acknowledgments

Documentation and publication preparation assisted by OpenAI Codex.
