# Guardian Distributed Architecture Plan

This is a historical design plan, not a statement that every feature below is implemented. For current capabilities and limits, see the [project README](README.md).

## Goal

Evolve Guardian from a device-bound remote agent launcher into a persistent, distributed AI secretary where work belongs to the Guardian network rather than to whichever client originally started it.

The target experience is:

1. Start a task from a MacBook.
2. Close the MacBook.
3. Always-on Guardian agents continue executing the work.
4. Open Guardian on a phone or another computer and immediately recover the conversation, task state, progress, results, and artifacts.
5. Continue giving instructions from that device.
6. Later sync the resulting workspace to a chosen directory on the MacBook and run or test it locally.
7. Optionally launch a lightweight local side agent inside a conversation, give it inherited context, then compact only its work back into the main conversation when stopped.
8. Automatically use a user-ranked hierarchy of remote models with transparent failover.
9. Optionally route Guardian network activity through an embedded mihomo proxy where direct connectivity is unavailable.

---

# Product Principles

## 1. Work belongs to Guardian, not a client

Closing the originating MacBook must not terminate the logical task.

Persistent state must include:

- conversations
- messages
- tasks
- task events
- task assignments
- execution attempts
- agent sessions
- workspace versions
- artifacts
- side tasks
- model attempts
- device state

A client is a view and control surface over this persistent state.

## 2. Separate the core objects

Guardian should explicitly model:

- `Conversation`: human-facing persistent context
- `Task`: durable unit of work
- `TaskEvent`: append-only execution/history event
- `Workspace`: portable project/file state
- `Artifact`: logs, screenshots, reports, binaries, patches, etc.
- `Device`: registered Guardian endpoint
- `Agent`: execution worker belonging to a device
- `SideTask`: temporary contextual worker
- `Provider`: remote model service
- `Model`: model exposed by a provider
- `ModelPreference`: user's ranked fallback chain
- `NetworkProfile`: direct/proxy behavior

These objects must not be conflated.

## 3. Local clients should be replaceable

MacBook, Windows PC, macOS VM, phone, or tablet can disappear without destroying work.

Always-on execution nodes and the relay/storage layer preserve enough state for another client to reconnect.

## 4. Files are first-class state

Agent output is not just text.

Guardian must preserve and transfer:

- changed source files
- patches/diffs
- project snapshots where necessary
- screenshots
- build logs
- test reports
- other artifacts

## 5. Model choice is visible but automatic

The user controls an explicit ordered hierarchy.

Guardian follows that hierarchy and automatically falls through only when necessary.

Health data informs availability but does not secretly reorder the user-defined model list.

---

# Target Architecture

```text
                         Guardian persistent layer
                   GAP relay + encrypted durable events
                                  |
              +-------------------+-------------------+
              |                   |                   |
           MacBook              Phone              Tablet
          Hub/client          Hub/client          Hub/client
              |                   |                   |
        Lightweight agent   Lightweight agent   Lightweight agent
              |
              +---------------- Conversation ----------------+
                                  |
                               Tasks
                                  |
                  +---------------+---------------+
                  |                               |
             Windows Agent                  macOS VM Agent
                  |                               |
             Workspace                        Workspace
                  |                               |
            Claude/Codex                     Claude/Codex
```

No client owns the conversation or task.

---

# Phase A: Durable Domain Model

Before changing transport semantics, define shared persistent identifiers and state machines.

## Add identifiers

Introduce stable IDs for at least:

- `conversation_id`
- `message_id`
- `task_id`
- `task_event_id`
- `workspace_id`
- `artifact_id`
- `device_id`
- `side_task_id`

Use globally unique IDs.

## Task states

Initial state machine:

```text
queued
assigned
accepted
running
waiting
completed
failed
cancelled
```

Transitions must be persisted rather than inferred from a live connection.

## Conversation messages

Messages need:

- stable ID
- conversation ID
- author/source
- timestamp/order
- content
- optional task relationship
- optional side-task relationship
- synchronization metadata

Use an append-oriented model so reconnecting devices can request everything after their last known event.

---

# Phase B: Extend Guardian Agent Protocol

Modify the GAP protocol so frames can participate in durable conversations and tasks.

## Protocol additions

Extend protocol metadata with concepts such as:

```text
conversation_id
task_id
event_id
sequence
```

Add protocol operations for:

```text
SubscribeConversation
SyncConversation
ConversationEvent

TaskSend
TaskAccept
TaskStatus
TaskProgress
TaskResult
TaskCancel

WorkspaceManifest
WorkspaceRequest
WorkspaceChunk
WorkspaceApplied

SideTaskStart
SideTaskResult
SideTaskStop
```

Do not make device-local filesystem paths authoritative network identifiers.

## Backward compatibility

During development, protocol parsing should tolerate messages produced by the current implementation where practical.

Once persistence is stable, remove transitional compatibility intentionally rather than leaving two permanent protocols.

---

# Phase C: Durable GAP Relay and Offline Replay

The current relay must evolve from live routing to store-and-forward.

## Persistent sealed backlog

Persist encrypted frame/event bodies without allowing the relay to decrypt them.

The relay should retain:

- routing metadata required for delivery
- conversation/task association
- sequence/event identity
- encrypted payload
- delivery/replay metadata

## Subscription model

Clients subscribe to conversations rather than depending exclusively on individual peer addresses.

Example:

```text
MacBook creates Conversation A
MacBook disconnects

Agent emits events to Conversation A
Relay persists them

Phone connects
Phone subscribes to Conversation A
Relay replays missing events
Phone continues from current state
```

## Idempotency

Reconnect/replay will create duplicate delivery opportunities.

Every durable event therefore needs an ID and receivers must safely deduplicate it.

## Ordering

Use deterministic per-conversation sequencing or another explicit ordering mechanism.

Do not rely on WebSocket arrival timing for history reconstruction.

## Retention

Implement bounded retention and eventual cleanup.

Large artifacts should ultimately use the workspace/artifact layer rather than bloating the conversational event backlog.

---

# Phase D: Persistent Agent Task Ownership

Execution state cannot live solely inside an originating Hub.

Guardian agents should persist enough task information to answer another Hub later.

Persist:

- task ID
- conversation ID
- project identity
- current state
- execution tool
- Claude/Codex session ID where applicable
- latest meaningful progress
- final result
- workspace association
- errors
- timestamps

## Recovery

When an agent restarts:

1. Load durable tasks.
2. Determine which executions can be recovered.
3. Mark unrecoverable executions accurately.
4. Publish reconciled status.
5. Never silently rerun a potentially side-effecting task just because the connection disappeared.

## Task status API

Any authorized Hub should be able to request the state of a task irrespective of which Hub originally created it.

---

# Phase E: Conversation Persistence and Multi-Device Sync

Refactor `guardian-hub` so the process itself is no longer the conversation database.

Persist:

- conversation metadata
- messages
- compact context
- associated tasks
- task results
- session mappings where required
- side-task summaries
- synchronization cursors

## Startup behavior

On startup:

1. Load local conversation metadata.
2. Connect to relay.
3. Advertise device identity.
4. Subscribe to relevant conversations.
5. Request events after the local cursor.
6. Apply events idempotently.
7. reconcile in-flight tasks with their owning agents.

## Multiple clients

A MacBook and phone may both be connected.

Both should see new conversation events without one becoming the exclusive owner.

---

# Phase F: Decouple Orchestration From the Hub Session

The current logical sequence:

```text
decide
send
wait
decide
send
wait
```

must become durable.

Model each orchestration step as persisted state.

Conceptually:

```text
Task
  current_step
  assigned_agent
  outstanding_request
  last_event
  next_action
```

The original Hub may disappear after `send`.

Another coordinator can observe the durable result and continue orchestration.

Avoid multiple clients independently advancing the same task. Introduce a lease/ownership mechanism for orchestration so only one coordinator advances an active task at once.

Leases must expire so another eligible node can take over if the owner disappears.

---

# Phase G: Workspace and File Synchronization

Implement `Workspace` as a first-class portable object associated with tasks/projects.

## Workspace contents

A workspace may contain:

```text
manifest
base identity/version
changed files
deleted files
patches
artifacts
logs
screenshots
test results
build reports
```

Avoid transporting common generated directories such as dependency caches and build outputs unless explicitly requested as artifacts.

## Change detection

Start with a manifest:

```text
relative path
size
content hash
mode/metadata where relevant
```

The receiving device compares manifests and requests missing/changed content.

Transfer only required data.

## Chunked transfer

Files must support chunking.

Every chunk should support:

- content identity
- offset/index
- integrity verification
- retry
- resume

Large transfers should survive disconnect/reconnect.

## Conflict protection

Guardian must not blindly overwrite a destination that contains local divergent changes.

Before applying a workspace:

1. inspect destination state
2. compare against known/shared base
3. detect divergence
4. apply automatically only when safe
5. otherwise surface the conflict

Git repositories can use Git identity/diffs as an optimization, but Guardian workspace transfer must not require Git.

---

# Phase H: Per-Device Workspace Destinations

Every capable client/agent needs configurable download roots.

Examples:

```text
MacBook
  ~/Developer

Windows PC
  D:\GuardianProjects

macOS VM
  /Users/guardian/Projects
```

Store mappings by device and optionally by project.

A project-specific mapping overrides the generic device root.

Example:

```text
SwiftUI-App

MacBook:
~/Developer/SwiftUI-App

macOS VM:
/Users/guardian/Workspaces/SwiftUI-App
```

## UX

Conversation/task workspace UI should expose actions such as:

```text
Sync to this device
Sync to another device
Choose destination...
Open local workspace
Show changed files
```

Never make the user hunt for downloaded files.

---

# Phase I: Lightweight Local Agent on Every Client

Every full Guardian client should expose a local side agent.

It is not the primary distributed task executor.

It exists for small contextual jobs tied to the conversation currently being viewed.

## Conversation UI

Embed local side tasks directly into each conversation.

Example actions:

```text
Start Local Side Task
Stop Local Side Task
```

The user can converse with that worker separately while the main distributed task continues.

## Context inheritance

When started, build a bounded context package from:

- current conversation compact summary
- recent relevant messages
- active task summary
- relevant workspace metadata
- explicit user instruction

Do not blindly clone the full conversation transcript.

## Isolation

A side task receives its own context and message history.

Its intermediate chatter must not pollute the primary conversation.

## Completion/stop behavior

On `Stop Local Side Task`:

1. stop further execution
2. gather only work generated by that side task
3. identify conclusions, decisions, file changes, artifacts, and unresolved issues
4. compact them
5. insert a single structured result into the main conversation
6. preserve the detailed side-task record separately if history/debugging is needed

The compact result must describe what the side task did, not summarize the entire inherited context.

## Local file actions

A side agent may operate against the local workspace only within explicit project/workspace boundaries.

---

# Phase J: Remove Local Model Infrastructure

Drop local inference as a design target.

Remove or deprecate assumptions centered around:

- Ollama
- bundled local models
- local GPU inference
- local model discovery

A "local agent" means an agent process running locally, not a locally hosted LLM.

Its inference may still use remote providers.

---

# Phase K: Provider Discovery and Ranked Model Hierarchy

Replace the current simplistic provider/model ordering with a persisted user-controlled model hierarchy.

## Provider model

Provider configuration contains:

```text
provider ID
display name
API type
endpoint
authentication configuration
discovered models
health
last refresh
```

Provider adapters should isolate protocol-specific behavior.

Do not assume the friend's API and Codex OAuth necessarily expose identical authentication or request flows.

## Model discovery

Settings should offer:

```text
Refresh Models
```

For each provider, Guardian calls the provider-supported model-list operation and updates its catalog.

Do not silently enable newly discovered models.

## User-ranked fallback chain

The settings page exposes an ordered drag-and-drop list:

```text
Enabled models

1  Friend API / model-x
2  Friend API / model-y
3  OpenAI Codex / Terra
4  OpenAI Codex / Luna
```

Other discovered models remain available below/searchable but are disabled until explicitly added.

Required operations:

- search
- enable
- disable
- drag to reorder
- remove from hierarchy
- refresh provider models
- see provider/model health

## Routing rule

Default behavior is strict ranking:

1. Try the highest enabled model.
2. On a retryable failure, perform the configured retry policy.
3. If it still cannot serve the request, move to the next ranked model.
4. Continue until success or the chain is exhausted.

Do not automatically promote a lower-ranked model over a healthy higher-ranked model.

## Failure classification

Differentiate at least:

```text
temporary network failure
timeout
rate limit
provider overload
server error
authentication failure
invalid request
model unavailable
context limit
```

Some failures are model-level; some are provider-level.

For example, provider authentication failure should prevent Guardian from wasting time trying another 20 models with the same broken credential.

## Health and circuit breaking

Maintain metrics such as:

```text
recent success/failure
latency
consecutive failures
cooldown state
last successful request
```

Use them for:

- retry timing
- cooling unavailable resources
- UI information

Do not use them to silently rewrite the user's hierarchy.

## Usage accounting

Because provider cost constraints can differ substantially, store:

- provider
- model
- request count
- tokens when known
- failures
- fallback count
- latency

This allows future routing policies without having to redesign observability.

---

# Phase L: Optional Embedded mihomo Network Layer

Add an optional Guardian-managed mihomo process.

The first implementation should proxy Guardian-controlled traffic, not silently take over the entire operating system.

## Modes

```text
Proxy disabled

Guardian proxy
  Guardian-controlled requests use mihomo where configured

Advanced system/TUN proxy
  future explicit opt-in mode
```

## Traffic to support

Where technically possible, cover:

- Guardian HTTP API requests
- model-provider requests
- GAP WebSocket connections
- Git/GitHub operations launched by Guardian
- Guardian web-fetch/helper requests
- child Claude/Codex processes launched by Guardian
- other Guardian-managed child processes

For spawned CLI processes, inject appropriate proxy environment/configuration rather than modifying permanent machine state.

## Routing behavior

Support:

```text
direct
proxy
direct then proxy fallback
```

Known destinations may be configured to proxy immediately to avoid waiting for predictable direct-connect timeouts.

## Process lifecycle

Guardian should:

1. start its embedded/configured mihomo instance when enabled
2. generate/load the intended proxy configuration
3. wait for readiness
4. route Guardian traffic through it
5. monitor health
6. restart it where safe
7. shut down only the instance Guardian owns

Do not kill an independently running user-managed mihomo process.

## Secrets

Proxy subscription URLs, credentials, provider credentials, and OAuth material must be treated as secrets.

Store via platform secure storage where practical and keep them out of logs and synchronized conversation payloads.

## System-wide/TUN mode

If later implemented, make it a clearly separate advanced feature.

It should include:

- explicit opt-in
- privilege handling
- restoration of prior system state
- clear UI status
- crash recovery

Guardian should never leave a device with a stale system proxy configuration after an abnormal exit.

---

# Phase M: Desktop Conversation UI

Once the backend primitives exist, redesign the conversation view around them.

Each conversation should expose:

## Main stream

```text
messages
task events
important execution results
workspace updates
side-task compact results
```

Avoid dumping raw operational telemetry into the human conversation.

## Task panel

Show:

- state
- execution device
- project
- active agent
- current model
- fallback attempts
- elapsed time
- latest meaningful progress

## Workspace panel

Show:

- changed files
- artifacts
- screenshots
- destination on this device
- sync state
- conflict state

## Side-agent panel

Show:

- start local side task
- active side task
- separate side conversation
- stop/compact action

## Model visibility

The conversation may show the model actually servicing a decision/task.

The user can inspect fallback history without manually managing each request.

---

# Phase N: Mobile Client Contract

Do not make mobile correctness depend on embedding the full desktop Hub implementation.

Define a reusable client-facing API/protocol around:

- list conversations
- subscribe conversation
- send message
- list tasks
- inspect task
- cancel/continue task
- inspect artifacts
- trigger workspace sync to a selected device
- run local side task where supported
- read agent/device state

The phone should be able to reconnect after being offline and request only events after its durable synchronization cursor.

---

# Phase O: Security Hardening

The expanded architecture creates additional security requirements.

## Keep payload encryption

The relay should continue storing opaque encrypted payloads.

## Minimize cleartext metadata

Only expose routing/synchronization information that the relay genuinely requires.

## Device identity

Move beyond peer names toward durable authenticated device identities.

Protect against an unauthorized client subscribing to another conversation merely by guessing its ID.

## Replay protection

Durable replay is intentional, so cryptographic replay protection must distinguish:

- legitimate backlog replay
- unauthorized duplicated/replayed operations

Execution commands require idempotency keys.

A replayed `TaskSend` must not execute twice.

## Workspace security

Never accept an arbitrary absolute destination path from a remote message.

Destinations are resolved against device-local configuration and approved workspace roots.

Reject traversal outside allowed roots.

## Artifact limits

Enforce:

- maximum object sizes
- total workspace quotas
- chunk limits
- integrity hashes
- safe filenames/paths

---

# Phase P: Observability

Distributed recovery is difficult without a coherent event history.

Add structured identifiers to logs:

```text
conversation_id
task_id
device_id
request/event_id
provider
model
workspace_id
```

Provide a diagnostic view that can answer:

- Which device owns this task?
- Which agent is executing it?
- Which model was attempted?
- Why did fallback happen?
- When was the last event?
- Is the workspace synchronized?
- Which clients have acknowledged the event?

Never log secrets or decrypted sensitive payloads unnecessarily.

---

# Phase Q: Migration and Compatibility

Avoid attempting the entire redesign as one rewrite.

Suggested migration path:

1. Add durable IDs/shared models without changing current semantics.
2. Persist task state on agents.
3. Add GAP durable encrypted backlog.
4. Add replay/deduplication.
5. Persist Hub conversations.
6. Move orchestration into durable task state.
7. Add multi-Hub subscription/takeover.
8. Add workspace manifests.
9. Add resumable file/chunk transport.
10. Add per-device workspace roots.
11. Add local side tasks and compaction.
12. Remove local-model assumptions.
13. Add provider discovery and ranked model UI.
14. Add automatic model fallback/health.
15. Add Guardian-scoped mihomo proxy.
16. Build the conversation/task/workspace UI on top.
17. Expose the same persistent contract to mobile clients.

At every step, keep the system runnable.

---

# Proposed Implementation Order in the Existing Repository

Current workspace:

```text
crates/gap
crates/agent
crates/hub
```

## 1. `crates/gap`

First establish protocol primitives:

- IDs
- conversation/task metadata
- event types
- subscriptions
- sync/replay requests
- workspace protocol messages

Then implement durable relay storage and replay.

## 2. Shared persistence layer

Prefer extracting persistent shared/domain types rather than allowing Hub and Agent to grow incompatible copies.

Define durable schemas and migrations early.

## 3. `crates/agent`

Implement:

- durable task state
- execution recovery/reconciliation
- task status query
- durable Claude/Codex session mapping
- workspace manifest generation
- workspace chunk serving/applying
- configured workspace roots

## 4. `crates/hub`

Refactor from the current process-local loop to:

- persistent conversations
- event application
- durable orchestration state
- task lease/takeover
- synchronization cursor management
- workspace synchronization
- side-task lifecycle

## 5. Model/provider subsystem

Build provider adapters, discovery, persistent ranked preferences, failure classification, health, fallback, and usage telemetry.

Keep model routing independent from conversation persistence.

## 6. Network subsystem

Introduce one transport/network abstraction used by provider HTTP, WebSockets, and supported child process launch paths.

Attach mihomo behind that abstraction.

Avoid scattered proxy checks throughout unrelated modules.

## 7. Client UI

Once backend contracts stabilize, expose:

- conversation list
- durable conversation view
- task panel
- workspace panel
- local side-agent panel
- model ranking settings
- provider discovery
- network/proxy settings

---

# Testing Strategy

## Protocol tests

Cover:

- serialization compatibility
- event IDs
- duplicate delivery
- out-of-order delivery
- subscription/replay
- malformed messages

## Relay tests

Cover:

- receiver offline during result
- restart relay
- reconnect receiver
- replay exact missing events
- duplicate acknowledgements
- multiple subscribed Hubs

## Agent recovery tests

Cover:

- Hub disconnect during execution
- Agent restart
- reconnect from another Hub
- status reconstruction
- no duplicate execution

## Conversation tests

Scenario:

```text
Mac starts conversation
Mac dispatches task
Mac disappears
Agent completes work
Phone connects
Phone restores conversation
Phone gives follow-up instruction
Mac reconnects
Mac receives missing history exactly once
```

This should become a primary integration test.

## Workspace tests

Cover:

- small files
- large/chunked files
- interrupted transfer
- resumed transfer
- deletion
- binary files
- hash mismatch
- path traversal rejection
- local conflict
- destination mapping

## Side-agent tests

Cover:

- inherited compact context
- independent side history
- stopping
- cancellation during execution
- side-produced file changes
- compaction
- main context receives only side-task contribution

## Model-router tests

Cover:

```text
top model succeeds
top model times out
top provider authentication fails
model unavailable
rate limit with Retry-After
provider recovers after cooldown
hierarchy persists after restart
model refresh adds/removes models
```

## Proxy tests

Cover:

- disabled mode
- proxy startup
- readiness
- proxied HTTP
- proxied WebSocket
- child process environment
- mihomo crash
- Guardian shutdown
- no permanent system-network mutation

---

# Milestones

## Milestone 1: Work survives the Hub

Success condition:

A Hub can disappear after dispatch and the Agent retains task state/result for later retrieval.

## Milestone 2: Conversations survive devices

Success condition:

A task started on the Mac can be observed and continued from another Hub/client without the original Mac returning online.

## Milestone 3: Workspaces follow conversations

Success condition:

Code changed remotely can be synchronized safely to a user-selected directory on another device and resumed after interrupted transfer.

## Milestone 4: Local side agents

Success condition:

A side worker can be started from a conversation, inherit bounded context, perform work, and compact only its contribution back into the main context.

## Milestone 5: Automatic model hierarchy

Success condition:

Providers expose model catalogs in Settings, the user builds a drag-and-drop priority list, and Guardian transparently falls through it on failures.

## Milestone 6: Guardian network resilience

Success condition:

Optional Guardian-managed mihomo allows supported Guardian/provider/agent traffic to reach configured external services without requiring permanent system proxy changes.

## Milestone 7: Complete multi-device experience

Success condition:

```text
MacBook:
  create task

MacBook:
  close lid

Remote machine:
  continues task

Phone:
  opens same conversation
  receives history/progress
  sends follow-up
  optionally runs local side task

Remote machine:
  continues work

MacBook:
  reconnects
  synchronizes missing history
  downloads workspace to configured directory
  runs/tests project locally
```

No manual transfer of conversation state, session IDs, patches, or model selection should be required.

---

# Architectural Invariants

These should be treated as non-negotiable during implementation:

1. A client disconnect must not destroy a conversation.
2. A Hub disconnect must not implicitly cancel an accepted task.
3. A network replay must never execute a task twice.
4. An execution result must survive the originating Hub being offline.
5. Every durable state transition must have stable identity.
6. Another authorized client must be able to reconstruct the same logical conversation.
7. Remote messages must never be allowed to select arbitrary local filesystem paths.
8. Workspace downloads must never silently overwrite divergent user work.
9. Side-task history must remain isolated until intentionally compacted.
10. Side-task compaction includes only the side task's contribution.
11. User model ranking is authoritative unless a model is temporarily unusable.
12. Provider failures should cause transparent fallback, not manual intervention.
13. Relay/storage infrastructure must not require decrypted conversation contents.
14. Proxy operation must be optional and observable.
15. Guardian-scoped proxy mode must not leave the host's system network configuration altered.
16. No single MacBook, phone, Hub process, or interactive client may be a single point of failure for already-dispatched work.

---

# Repository Implementation Status

The current repository implements and verifies the following plan layers:

- `crates/gap`: sealed frames, durable identities, authenticated relay
  registration, replay/archive cursors, workspace/artifact/side-task protocol
  kinds, and the portable `guardian-client` contract.
- `crates/agent`: durable task records and attempt history, restart
  reconciliation, safe workspace manifests/chunks/applies, artifact capture,
  project indexing, and Claude/Codex process integration.
- `crates/hub`: durable conversation/task/device/model/lease state, replay and
  takeover orchestration, workspace synchronization, artifact retrieval,
  side-task compaction, ranked model fallback/telemetry, and Guardian-scoped
  proxy management.
- `native/macos`: Keychain-backed desktop shell with conversation, task,
  workspace, artifact, device, model, and local side-task controls.
- `scripts/check.sh`: reproducible formatting, strict Clippy, full workspace
  tests (including authenticated offline relay replay), and macOS Swift
  typechecking when available.

The repository-level contract is complete and checked by `./scripts/check.sh`.
Native iOS/Android applications and a real-device deployment exercise are
separate platform-integration deliverables; they consume this client protocol
rather than embedding Hub implementation details, and are not part of the
listed Rust/macOS project sources.

# Definition of Done

The architectural work is complete when Guardian behaves as a persistent distributed system rather than a remote interactive shell.

The final user experience should require the user to think primarily about:

```text
Conversation
Task
Workspace
```

and only secondarily about:

```text
Device
Agent
Model
Provider
Network route
```

Guardian should remember where the work is, continue it where appropriate, select the next available model in the user's chosen hierarchy, preserve its files and artifacts, and let an authorized user resume from whichever device is currently in hand.
