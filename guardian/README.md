# Agrippa workspace

[Official website](https://agrippa.wh1spered.com) · [Project overview](../README.md)

This directory contains the desktop application, the account service, device and protocol crates, a vendored agent runtime, companion clients and a separate legacy GAP implementation. The Rust workspace is rooted here; commands below run from `guardian/` unless stated otherwise.

## Components and boundaries

| Component | Current role |
| --- | --- |
| `native/macos/` | AppKit/WebKit desktop app, local conversation and provider configuration, approvals, paired-chat host and bundled runtime launcher. |
| `hermes-agent/` | Vendored, modified Hermes-derived execution runtime. The desktop app launches its own copy through an authenticated loopback API; a separate Hermes installation is not needed. See [harness notes](HERMES_HARNESS_NOTES.md). |
| `crates/agrippa-central/` | Account and device directory, website, online signaling, opaque relay and bounded synchronization. See the [service reference](crates/agrippa-central/README.md). |
| `crates/agrippa-device/` and `crates/agrippa-protocol/` | Account/device bridge, peer protocol and text-chat terminal client. |
| `native/ios/` | SwiftUI iOS/iPadOS companion source. Physical-device installation requires Apple signing and provisioning. See its [build guide](native/ios/README.md). |
| `crates/gap/`, `crates/agent/`, `crates/hub/` | Separate legacy GAP shared-key relay, agent, hub and reference client. They are not the account-scoped companion transport. |

The Mac's account mode supports paired companion **text chat**, not remote command execution or approval. It must be online and sharing. The web, iOS and terminal clients can read and send text; when sending from a desktop work session, the host starts a separate text conversation with a bounded excerpt of recent exchanges. Tools, files and approvals remain on the Mac, and the selected model provider receives the submitted context. Pairing is temporary and can be stopped on the Mac. A branch or side task separates conversation history, not workspace files.

The platform packages differ: the macOS package is a desktop app; Windows x64 and Linux x64 packages are terminal chat clients that depend on an online paired Mac. iOS/iPadOS is a native companion, not an execution host. Do not infer release signing, notarization, or native target testing from the existence of source or cross-compiled binaries.

## Build the clients

### macOS

The release setup script requires Apple silicon, a Python.org CPython 3.13.3 framework with SQLite 3.49.1, Rust and Xcode command-line tools. It creates a fresh, locked dependency environment and refuses to replace an existing one. Set `AGRIPPA_BUILD_VENV` to a new path before running it if the default `.venvs/hermes-harness` already exists.

```sh
./scripts/setup-macos-runtime.sh
./scripts/build-macos-app.sh
```

The build script defaults to `build/Agrippa.app` and a ZIP and checksum in `build/`. Supply two unused output paths to retain older outputs. It bundles `agrippa-device`, the selected harness source and Python runtime. `AGRIPPA_SIGNING_IDENTITY` selects an existing persistent identity; `AGRIPPA_REQUIRE_SIGNED=1` requires one. Without it, the output is a development build, not a notarized release. Verify signatures and installation behavior on the intended machines separately.

### Windows and Linux terminal clients

On a macOS host configured with Zig 0.14.1 and the corresponding Rust targets, build the cross-compiled device client with:

```sh
ZIG=/path/to/zig ./scripts/build-cross.sh windows
```

```sh
ZIG=/path/to/zig ./scripts/build-cross.sh linux
```

The Linux command also builds the central service. `scripts/package-agrippa-release.py` assembles the platform-specific client archives from built binaries and a verified macOS archive, checks expected archive layout and architecture, and writes SHA-256 checksums. Cross-compilation is not a substitute for a native Windows or Linux run. The terminal clients accept `chat --en` or `chat --zh`; their packaged README describes pairing and navigation. Terminal scrollback can retain displayed conversation text.

### iOS and iPadOS

Open `native/ios/Agrippa.xcodeproj` in Xcode or use its `Agrippa` scheme. Simulator builds can run without device signing. An installable device build requires a suitable Apple development team, certificate and provisioning profile; the repository does not supply them. Follow [the iOS guide](native/ios/README.md) for the supported OS version and test commands.

## Account service

For a local service, use a dedicated private state directory and run:

```sh
AGRIPPA_DATABASE=.agrippa/agrippa.sqlite3 cargo run --locked -p agrippa-central
```

The service binds to loopback by default. Public deployment requires HTTPS and a carefully configured reverse proxy; do not expose the plaintext backend or log credentials. See [configuration and API boundaries](crates/agrippa-central/README.md). Browser login and pairing are separate from model-provider credentials.

## Legacy GAP

The GAP stack is independent of the account service and mobile/terminal companion chat. Its relay forwards encrypted frames under a group trust model. Public clients require WSS; the relay uses the independent `GUARDIAN_BUS_AUTH_KEY`, not clients' payload key `GUARDIAN_KEY`. Provision secrets privately, and put a TLS reverse proxy in front of any public relay. A plaintext connection is only permitted for explicitly opted-in literal-loopback development.

```sh
cargo build --locked --release
```

On Linux, where the user-facing hub is not built, select the relay and agent packages instead:

```sh
cargo build --locked --release -p gap -p guardian-agent
```

Worker and hub behavior, workspace mutation, cancellation and failure recovery have their own constraints; they are not guarantees of the Agrippa account transport. Do not expose an unauthenticated plaintext relay or use production keys for local tests.

## Checks

```sh
./scripts/check.sh
```

This runs Rust formatting, selected dependency version floors, strict Clippy and workspace tests. With Node it also runs UI, resource and signing-script checks; on macOS with `swiftc` it runs Swift type checking and native conversation regression checks. The version floors are not a complete vulnerability scan.

```sh
./scripts/check-agrippa-clients.sh
```

This second script requires macOS, Swift/CryptoKit, Node and the locked Playwright dependencies in `hermes-agent/`. It builds local test peers and exercises desktop, browser, mobile-protocol and terminal interoperability with local synthetic data. It does not validate a production service, a signed release or physical-device installation. Python harness tests and target-platform acceptance are separate.
