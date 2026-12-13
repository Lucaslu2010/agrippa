# Agrippa desktop runtime

Agrippa is the product and the assistant name. All three desktop apps run a pinned [fork of Hermes Agent](hermes-agent/). Each archive includes the same runtime source, its own Python interpreter, the platform's dependencies and the Rust device helper. Users choose a local or remote model service. A separate Hermes installation is unnecessary.

## Which code runs where

| Responsibility | Windows and Linux | macOS |
| --- | --- | --- |
| Conversation, settings and approvals UI | [Shared renderer](native/desktop/GuardianUI/) | [Same renderer](native/desktop/GuardianUI/) |
| Desktop state and actions | [Electron main process](native/desktop/host/desktop.cjs) | [AppKit controller](native/macos/GuardianApp.swift) |
| Model selection and routing | [Providers](native/desktop/host/providers.cjs) | [Harness configuration](native/macos/HermesHarness.swift) |
| Runtime process and local RPC | [Transport](native/desktop/host/transport.cjs) and [launcher](native/desktop/launch.py) | [Gateway](native/macos/HermesGateway.swift) and [launcher](native/macos/guardian-harness) |
| Conversation operations | [Conversations](native/desktop/host/conversations.cjs) | [Managed conversation](native/macos/ManagedConversation.swift) |
| Account and device service | [Connection](native/desktop/host/network.cjs) | [Connection](native/macos/AgrippaConnection.swift) |
| Credentials | [System storage](native/desktop/host/storage.cjs) | [Keychain-backed vault](native/macos/CredentialVault.swift) |

The desktop owns user choices, drafts, the selected workspace, local history and confirmations. The harness owns the agent loop, tools, canonical sessions, streaming and approval requests. The Rust helper manages account and device connections. The [standalone CLI](crates/agrippa-device/src/chat.rs), web and mobile companions use a paired text channel. A companion needs an online desktop. Any of the three desktop hosts can serve it.

## Starting work

1. The desktop selects a profile for local use or the current account. It passes `GUARDIAN_HARNESS_HOME` and maps the upstream `HERMES_HOME` to that profile. The bundled runtime keeps standalone `~/.hermes` separate.
2. The desktop starts the bundled interpreter with `runtime --port 0 --parent-pid <native-pid>`. Windows and Linux send routing settings on standard input to `launch.py`. The launcher writes `guardian-routing.yaml` in the private profile. On macOS the Swift gateway writes the proposal.
3. [Bootstrap](hermes-agent/guardian_harness/bootstrap.py) consumes the per-process authentication token before loading tools. The [runtime](hermes-agent/guardian_harness/runtime.py) binds to loopback, initializes the engine and emits `AGRIPPA_RUNTIME_READY version=1 port=<n>`. The host validates the product, version, protocol, supported operations and socket path in `/api/runtime` before connecting to `/api/ws`. It rejects incompatible manifests and redirects.
4. The [engine](hermes-agent/guardian_harness/runtime_engine.py) dispatches through the vendored TUI gateway. The dashboard and standalone CLI are outside this path. The parent watcher uses the native process handle on Windows and the parent PID on POSIX. The desktop waits for the outgoing interpreter before starting its replacement.

Both builders use [the same source selection](scripts/bundle-harness-source.py). The [desktop build guide](native/desktop/README.md) describes native and offline packaging. Windows and Linux have separate [locked inputs](native/desktop/locks/). Executable fingerprints include the runtime and skills. A newer or different build can display a recovery preview while remaining ineligible for execution.

## Identity and settings

[Persona migration](hermes-agent/guardian_harness/persona.py) recognizes previous auto-generated SOUL defaults. User edits, user-provided symlinks and frozen prompts stay intact. A few directories, identifiers, environment variables, callback frames and sources retain `guardian` for compatibility. The renderer labels the assistant Agrippa. The host maps synthetic spinner labels to a plain thinking indicator while preserving user text, model output and tool events.

- **Single model** uses the selected provider and model. **Hierarchy** uses the first valid route as primary and passes the remaining routes as `fallback_providers` in displayed order.
- **Smart Approval** uses a separate `approvalReviewerHierarchy` mapped to `auxiliary.approval.model` and its `fallback_chain`. [Routing validation](hermes-agent/guardian_harness/routing.py) checks each entry. If all reviewers fail or time out, ask the user. An explicit block ends review.
- Routing files carry model names, endpoints and references to credentials. The desktop holds API keys and subscription grants in the vault. On Windows and Linux a fresh profile can use a temporary in-memory session when the system key store is unavailable. The UI warns that keys will expire on quit. A locked existing vault stays intact.
- A process uses one Codex subscription account. The launcher supplies the selected grant to the memory-only runtime store. Credential updates return on the private pipe and are checked against the provider and credential epoch. The desktop rejects conflicting subscription accounts across execution and approval routes.
- The desktop provides enabled notes and skills in `desktop_context` for normal work turns. [Turn guidance](hermes-agent/guardian_harness/desktop_preferences.py) keeps those instructions separate from the transcript and durable operation records. The selected provider receives them. Changing a tool preference updates the actual tools exposed to the model.

## Conversations, branches and side tasks

The desktop persists an operation ID before dispatch. The [conversation service](hermes-agent/guardian_harness/conversations.py) binds saved sessions with `require_existing` and records receipts. After an unconfirmed operation, reconcile its original ID. Retrying automatically could duplicate work. A cancellation acknowledgement leaves the final outcome pending. Queues pause on cancellation, failure and restart.

A branch starts at a completed assistant reply and adopts frozen model and tool context. Parent and child can share workspace paths. Live processes, pending approvals, leases and active controllers remain separate. Confirming the handoff adds the reviewed summary to the parent's next request. Recovery checks the revision and ownership of the selected branch. Each host has its own storage schema. Transfer projects through the supported recovery flow.

A side task records its parent ID and a bounded snapshot of that conversation. The desktop selects that parent when reopening the task. The runtime source `guardian_side_task` disables implicit durable memory and conversation search. Eager recovery constructs the agent before registering the live session, so the [gateway](hermes-agent/tui_gateway/server.py) also reads the source supplied by the resume operation. Repair sessions and canonical branches keep their own context-loading rules.

**End & merge** asks the same side-task session for a handoff. A running turn finishes first. The summary returns to the recorded parent. The child transcript stays separate. Preserve the order of historical system and developer messages through the Responses adapter. In narrow windows, test the thread and side panel as independent scrolling regions with their composers visible.

## Checking changes

Use the [workspace checks](README.md#verify-the-clients) and [archive acceptance tests](scripts/test-native-desktop.py). Exercise a real loopback model with temporary profiles. For harness changes run `./scripts/run_tests.sh -j 4 tests/guardian_harness tests/tui_gateway` from `hermes-agent`. Regenerate the shared TypeScript and OpenRPC contracts with `scripts/gen_gateway_contracts.py` when their source changes.

Keep product-specific behavior in [guardian_harness](hermes-agent/guardian_harness/). Document necessary changes to upstream code and cover each with a test. Keep cache-relevant configuration stable within a session. Preserve the [upstream license](hermes-agent/LICENSE) and the package notices.
