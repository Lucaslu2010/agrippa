# Guardian Harness notes

Guardian is the product. The Guardian Harness is a vendored, version-pinned agent-runtime snapshot derived from Hermes' harness architecture. Guardian launches its bundled copy through `GuardianHarness/guardian-harness`; it never launches, discovers, or attaches to a separately installed Hermes Desktop/portal/runtime.

## Ownership boundary

| Guardian owns | Vendored harness provides |
| --- | --- |
| macOS UI, local persisted state, Keychain, provider accounts, workspace selection, product-level model ordering | agent loop, tool registry, tool execution, session mechanics, streaming, real approval requests |
| `modelHierarchy` and `approvalReviewerHierarchy` | applying the selected route and its declared fallbacks |

The intended runtime path is:

```text
Guardian Swift UI → `guardian-harness runtime --port 0 --parent-pid <native-pid>` → Agrippa private API → TUI dispatcher → AIAgent/tools
                                                                                  ↑                    ↓
                                                                        generated config       events and approval RPC requests
```

The Agrippa host announces `AGRIPPA_RUNTIME_READY version=1 port=<n>` only after binding `127.0.0.1` and completing startup. Guardian authenticates `GET /api/runtime` and validates product/API/protocol/path before connecting to `/api/ws`; incompatible or legacy hosts are rejected, not silently used as fallbacks. The host has no dashboard/PTY/config REST routes. It creates sessions, submits prompts, renders `message.delta`/`message.complete` and tool events, and answers the server-originated `approval` request with `{choice}` through the retained core dispatcher. Never treat a sentence such as “approve the command above” as an approval request.

The loopback API is still authenticated. `HermesGateway` mints a fresh process-lifetime `AGRIPPA_RUNTIME_TOKEN`; bootstrap consumes it before core/tool imports so tool subprocesses do not inherit it. The manifest requires a Bearer header; WebSocket accepts Bearer or the native client's `?token=` credential. Native negotiation never follows HTTP redirects. The host requires a real loopback peer and exact local Host/Origin, ignores forwarded headers, and offers no public-bind option. Do not remove authentication because the port is local.

The native PID is required at launch. Reparenting requests graceful shutdown; existing session flush/ownership teardown, sync-service shutdown and MCP cleanup run on exit. Logging, resource/terminal configuration, skills and plugin discovery are explicitly initialized without the CLI/dashboard assembly; MCP discovery starts after readiness. Guardian-mode dotenv reloads use only the explicit runtime home, never the source checkout's `.env`. Source/dependency fingerprint checks remain strict: old execution snapshots may be rejected after this source change; do not bypass them or automatically replay uncertain tools.

## Agrippa identity and runtime shell (phase 5)

Agrippa is the default assistant identity; Guardian remains the native product. The product prompt/help boundary lives in `guardian_harness/persona.py`. Only missing or exactly known auto-seeded SOUL content is migrated; custom SOUL and user-owned symlink targets are not rewritten. Cached/restored canonical prompts keep their frozen bytes. The existing `GUARDIAN_HARNESS` product marker gates these defaults, not a new user setting.

At the product callback boundary, synthetic spinner labels become plain `Thinking` (with empty clear signals retained) and affection overlays are disabled. Actual reasoning, user/model text, semantic symbols and tool events are not filtered. Native/UI assistant labels use Agrippa; Local only descriptions distinguish device networking from the available local assistant and separately configured model APIs.

The existing macOS source-copy step uses `scripts/bundle-harness-source.py` to exclude only scoped alternate-front-end/development assets. Python execution/CLI helpers, skills and runtime resources stay included; installed dependencies and pins are unchanged. The unchanged runtime fingerprint remains strict, including all skill files except `__pycache__`. The bundle checker additionally compares the complete source projection. No source checkout deletion or app build/sign/install/deploy occurred.

## Model hierarchy

`modelHierarchy` is the user’s explicit execution order. Its first valid route is the primary Guardian-harness model; all later valid routes become `fallback_providers` in the same order. Do not sort by provider name, benchmark, price, or recent health. The harness can skip a broken route, but must not silently prefer a lower-ranked healthy model while a higher-ranked one works.

`approvalReviewerHierarchy` is a separate ordered list. It maps to `auxiliary.approval` plus `auxiliary.approval.fallback_chain`, also in the exact displayed order. It must not inherit the execution hierarchy automatically: a user may want a cheap classifier for approvals and a strong model for work. `autoMode` maps to harness `approvals.mode: smart` only when the reviewer list is non-empty; otherwise it is `manual`.

If every reviewer fails, times out, or returns an invalid result, the harness/Guardian must show a real human approval control. It must never auto-approve. A reviewer BLOCK is final and must not be retried on a lower-ranked reviewer.

## Config and secrets

`native/macos/HermesGateway.swift` selects a local or account-scoped runtime home and writes a non-secret `guardian-routing.yaml` configuration proposal there. The file may contain endpoints, selected model names, and environment-variable names, but never keys, OAuth tokens, or Keychain data. The process launcher injects `GUARDIAN_HARNESS_<PROVIDER>_API_KEY` only into the bundled harness process. Guardian's Codex grant is persisted in its encrypted native vault (whose root key is protected by Keychain); `guardian_harness.bootstrap` hydrates the selected account into a home-scoped, memory-only auth store before core startup. Rotations return only on the private native stdout pipe with provider/credential-epoch binding, never through public RPC/replay or a plaintext runtime auth file. The current bundled Codex transport has one active account per harness process; native routing rejects conflicting execution/reviewer Codex accounts. Expose multi-account selection only when that transport gets account-scoped routing.

`guardian_harness.routing` validates this projection inside the harness before startup. Smart Approval is rejected unless `auxiliary.approval.model` is present (not the primary-model-only `default` field) and every fallback reviewer has a provider and model. This is intentionally fail-closed: no selected reviewer may silently degrade into implicit approval.

The app sets `GUARDIAN_HARNESS_HOME`; only the wrapper translates that into the upstream compatibility variable internally. Guardian never reads or writes `~/.hermes`, so deleting every standalone Hermes instance leaves Guardian's bundled runtime intact.

## Canonical conversation Hatch (phase 4)

Ordinary main conversations and canonical children now use the seven `agrippa.conversation.*` RPCs through the native coordinator. A saved binding requires `open.require_existing`; it must never be recreated from display history. Hatch imports an immutable completed model/tool snapshot, not `session.branch` display text. It preserves frozen prompt/tool context and completed results, without copying live processes, approvals, leases or goal/loop/heartbeat controllers. Parent and child still share workspace paths, not filesystem isolation.

Native intents persist before dispatch; runtime receipts commit with the child mapping. Unknown outcomes require querying the original operation, never automatic resend. Cancel acknowledgement is not terminal or rollback. A saved child summary reaches the parent's next user request only after explicit preview/confirmation; it does not rewrite past cached context. Canonical sync adopts existing stored rows and claims the child's own lease, with explicit scoped workspace selection. Local operation/summary journals are not distributed exactly-once execution.

The desktop store is schema 2 (migrates 0/1; older phase 2/3 binaries reject it). Runtime fingerprints remain strict. Legacy Side tasks/repair below retain their distinct behavior; they are not canonical Hatch.

## Side-task conversation boundary

A side task's `sessionID` is its exact parent conversation ID. `task.start` accepts only the currently selected, non-archived parent; the initial transcript contains a bounded snapshot of that parent's messages and the side-task instruction. Selecting a side task selects its parent first. The UI must never display a side-task pane against a different selected conversation. Deleting a conversation also removes its side tasks; archiving it makes them unavailable until restored.

The gateway creates these harness sessions with source `guardian_side_task` (main conversations remain `guardian`). In `hermes-agent/tui_gateway/server.py`, that source disables persistent memory loading and `session_search`, so the branch and its handoff cannot implicitly import another conversation. Keep this inside the harness construction path rather than trying to mask leaked text in the UI. If adding another implicit cross-session context source, apply the same side-task boundary and extend `test_guardian_side_task_uses_only_supplied_conversation_context`.

The branch instruction and parent snapshot are seeded as historical system rows. On Codex/Responses, only the primary system prompt belongs in top-level `instructions`; `agent/codex_responses_adapter.py` must retain the remaining system/developer rows as ordered developer input messages through conversion and preflight. Dropping them leaves the child with its question but no parent context. Keeping them in input also preserves the byte-stable cached instructions on continuation. `test_side_task_context_reaches_wire_without_changing_cached_instructions` covers the actual request boundary; native `sideTaskContextInheritance` covers selected-parent isolation and reconstruction from persisted child history.

The single **End & merge** action is the handoff trigger. If a side-task turn is still running, Guardian marks it `ending` and submits the summary at that turn's completion boundary; otherwise it submits immediately. The summary is generated through the same isolated harness session, then inserted only into the recorded parent conversation. Failed or empty summaries leave the task retryable. There must be no separate stop/copy-last-answer or summarize button.

The WebView layout keeps the thread and side-task transcript as bounded scroll regions and both composers inside the viewport. When adding controls, test narrow windows and full-screen: no growing message, status line, or summary should push either composer below the visible area.

## Extending safely

- Prefer the vendored harness configuration and JSON-RPC contracts over modifying its core.
- Keep Guardian-specific behavior in the `guardian_harness` bridge package. If a missing generic extension point is genuinely required, add it to this fork with a clear `Guardian` comment and an accompanying test.
- Keep prompt-cache-affecting system configuration stable within a session; do not mutate it per approval or per tool call.
- Use the generated gateway contracts and test through the bundled launcher with a temporary `GUARDIAN_HARNESS_HOME`.
- Keep comments near the bridge and update this document whenever a new cross-process field is added.

The checked-in `hermes-agent/` tree is the upstream base snapshot. Guardian-specific changes live beside comments marked `Guardian` and are copied into the app at build time. Treat that tree as a forked harness base, not an external runtime dependency.
