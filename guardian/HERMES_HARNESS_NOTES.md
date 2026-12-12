# Agrippa runtime integration

Agrippa bundles a modified [Hermes Agent](https://github.com/NousResearch/hermes-agent) snapshot in `hermes-agent/`. The native macOS app owns the user interface, local state, credentials, model selection and companion sharing. The bundled runtime supplies the agent loop, tools, session mechanics, streaming and approval protocol; a separately installed Hermes app is not required.

## Startup and isolation

`native/macos/HermesGateway.swift` launches the bundled `AgrippaRuntime/agrippa-harness` runtime with a parent process ID. The runtime binds a loopback port and reports `AGRIPPA_RUNTIME_READY`; the native client validates the runtime manifest before opening its authenticated WebSocket. The process-lifetime runtime token is passed to the child and consumed during startup. The runtime has no public bind option. Local-only mode does not imply that configured model providers are offline.

The app selects a local or account-scoped runtime home. Its generated `guardian-routing.yaml` is a non-secret routing proposal; provider secrets are not stored there. Native credentials use an encrypted vault with a Keychain-protected root key. Account credentials, provider credentials and the legacy GAP shared key are separate.

## Models and approvals

The execution hierarchy and approval-review hierarchy are separate, ordered selections. The runtime applies configured execution fallbacks in order; approval review cannot silently replace a required human decision when reviewers are unavailable. Consult the actual approval prompt before authorizing an action.

## Conversations

Canonical conversations and branches use `agrippa.conversation.*` operations. A branch preserves a completed runtime context, not merely displayed text. A generated return summary must be previewed and confirmed before it is attached to its parent; it does not rewrite past context. Side tasks are a separate flow with their own transcript and explicit summary handoff.

A branch or side task is not a filesystem sandbox: concurrent work can affect the same files. Persisted intents and receipts support recovery, but an uncertain outcome is not proof that an external side effect did or did not occur. Cancellation is not rollback, and incompatible stored runtime snapshots can be rejected.

## Paired companion

The Mac can share a restricted text-chat interface with paired clients while it is online. Companion clients cannot invoke desktop tools or approve actions. Sending from a desktop work session creates a separate text conversation based on a bounded set of recent completed exchanges; it does not clone tool execution state. The chosen model provider receives the relevant text.

## Packaging and tests

`scripts/bundle-harness-source.py` selects the bundled runtime source. `scripts/build-macos-app.sh` builds the native app and packages its Python runtime; signing, notarization and target-device testing must be verified separately. Run `scripts/check.sh` and, where its prerequisites are available, `scripts/check-agrippa-clients.sh` from `guardian/`. See the [workspace guide](README.md) for commands and [root README](../README.md) for platform availability.
