# Guardian Harness notes

Guardian is the product. The Guardian Harness is a vendored, version-pinned agent-runtime snapshot derived from Hermes' harness architecture. Guardian launches its bundled copy through `GuardianHarness/guardian-harness`; it never launches, discovers, or attaches to a separately installed Hermes Desktop/portal/runtime.

## Ownership boundary

| Guardian owns | Vendored harness provides |
| --- | --- |
| macOS UI, local persisted state, Keychain, provider accounts, workspace selection, product-level model ordering | agent loop, tool registry, tool execution, session mechanics, streaming, real approval requests |
| `modelHierarchy` and `approvalReviewerHierarchy` | applying the selected route and its declared fallbacks |

The intended runtime path is:

```text
Guardian Swift UI → `guardian-harness serve --port 0` → WebSocket `/api/ws` → TUI gateway → AIAgent/tools
                                         ↑                    ↓
                               generated config        events and approval RPC requests
```

The Guardian fork announces its bound loopback port as `GUARDIAN_HARNESS_READY port=<n>`. Guardian parses that sentinel, connects to its private `/api/ws`, creates a session, submits prompts, renders `message.delta`/`message.complete` and tool events, and answers the server-originated `approval` request with `{choice}`. Never treat a sentence such as “approve the command above” as an approval request.

The loopback WebSocket is still authenticated. `HermesGateway` mints a fresh process-lifetime token, gives it only to the bundled harness process, and connects using its `?token=` query credential. Do not remove this because the port is local.

## Model hierarchy

`modelHierarchy` is the user’s explicit execution order. Its first valid route is the primary Guardian-harness model; all later valid routes become `fallback_providers` in the same order. Do not sort by provider name, benchmark, price, or recent health. The harness can skip a broken route, but must not silently prefer a lower-ranked healthy model while a higher-ranked one works.

`approvalReviewerHierarchy` is a separate ordered list. It maps to `auxiliary.approval` plus `auxiliary.approval.fallback_chain`, also in the exact displayed order. It must not inherit the execution hierarchy automatically: a user may want a cheap classifier for approvals and a strong model for work. `autoMode` maps to harness `approvals.mode: smart` only when the reviewer list is non-empty; otherwise it is `manual`.

If every reviewer fails, times out, or returns an invalid result, the harness/Guardian must show a real human approval control. It must never auto-approve. A reviewer BLOCK is final and must not be retried on a lower-ranked reviewer.

## Config and secrets

`native/macos/HermesGateway.swift` selects a local or account-scoped runtime home and writes a non-secret `guardian-routing.yaml` configuration proposal there. The file may contain endpoints, selected model names, and environment-variable names, but never keys, OAuth tokens, or Keychain data. The process launcher injects `GUARDIAN_HARNESS_<PROVIDER>_API_KEY` only into the bundled harness process. Guardian's Codex device-code token remains in Keychain; the in-harness `guardian_harness.bootstrap` module copies the first active Codex account in Guardian's combined execution/reviewer order into the private runtime auth store immediately before launch. The current bundled Codex transport has one active account per harness process; expose multi-account selection only when that transport gets account-scoped routing.

`guardian_harness.routing` validates this projection inside the harness before startup. Smart Approval is rejected unless `auxiliary.approval.model` is present (not the primary-model-only `default` field) and every fallback reviewer has a provider and model. This is intentionally fail-closed: no selected reviewer may silently degrade into implicit approval.

The app sets `GUARDIAN_HARNESS_HOME`; only the wrapper translates that into the upstream compatibility variable internally. Guardian never reads or writes `~/.hermes`, so deleting every standalone Hermes instance leaves Guardian's bundled runtime intact.

## Side-task conversation boundary

A side task's `sessionID` is its exact parent conversation ID. `task.start` accepts only the currently selected, non-archived parent; the initial transcript contains a bounded snapshot of that parent's messages and the side-task instruction. Selecting a side task selects its parent first. The UI must never display a side-task pane against a different selected conversation. Deleting a conversation also removes its side tasks; archiving it makes them unavailable until restored.

The gateway creates these harness sessions with source `guardian_side_task` (main conversations remain `guardian`). In `hermes-agent/tui_gateway/server.py`, that source disables persistent memory loading and `session_search`, so the branch and its handoff cannot implicitly import another conversation. Keep this inside the harness construction path rather than trying to mask leaked text in the UI. If adding another implicit cross-session context source, apply the same side-task boundary and extend `test_guardian_side_task_uses_only_supplied_conversation_context`.

The single **End & merge** action is the handoff trigger. If a side-task turn is still running, Guardian marks it `ending` and submits the summary at that turn's completion boundary; otherwise it submits immediately. The summary is generated through the same isolated harness session, then inserted only into the recorded parent conversation. Failed or empty summaries leave the task retryable. There must be no separate stop/copy-last-answer or summarize button.

The WebView layout keeps the thread and side-task transcript as bounded scroll regions and both composers inside the viewport. When adding controls, test narrow windows and full-screen: no growing message, status line, or summary should push either composer below the visible area.

## Extending safely

- Prefer the vendored harness configuration and JSON-RPC contracts over modifying its core.
- Keep Guardian-specific behavior in the `guardian_harness` bridge package. If a missing generic extension point is genuinely required, add it to this fork with a clear `Guardian` comment and an accompanying test.
- Keep prompt-cache-affecting system configuration stable within a session; do not mutate it per approval or per tool call.
- Use the generated gateway contracts and test through the bundled launcher with a temporary `GUARDIAN_HARNESS_HOME`.
- Keep comments near the bridge and update this document whenever a new cross-process field is added.

The checked-in `hermes-agent/` tree is the upstream base snapshot. Guardian-specific changes live beside comments marked `Guardian` and are copied into the app at build time. Treat that tree as a forked harness base, not an external runtime dependency.
