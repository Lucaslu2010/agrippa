# Agrippa

[Official website](https://agrippa.wh1spered.com) · [Account and web chat](https://agrippa.wh1spered.com/#chat)

Agrippa is a macOS assistant for conversations and work in a local project. It bundles its own agent runtime and can share a limited text-chat view with paired devices. A model provider is configured separately from an Agrippa account.

## What is available

- **macOS app:** local conversations, provider and model configuration, tool activity and approvals, conversation branches, side tasks and workspace controls. Local-only mode does not require an Agrippa account; model providers may still use the network.
- **Paired chat:** an online Mac can share selected conversations with the website, iOS/iPadOS client and terminal clients. A companion can read and send text; it cannot use the Mac's tools, edit files or approve commands.
- **Branches and side tasks:** a canonical branch starts at an eligible completed reply and preserves runtime context; returning its summary requires preview and confirmation. Side tasks have separate transcripts and an explicit handoff. Neither provides filesystem isolation.
- **Account service:** the central service authenticates accounts and devices and supports device discovery, signaling, opaque relay and bounded synchronization. The separate legacy GAP stack uses a shared-key trust model and is not the account transport.

These are experimental components, not a promise of unattended remote execution or seamless takeover on another machine. The Mac must remain online for companion chat. See the [runtime and service guide](guardian/README.md) and [central service reference](guardian/crates/agrippa-central/README.md).

## Platforms

| Platform | Current client |
| --- | --- |
| macOS | AppKit/WebKit desktop app with bundled runtime. The release packaging targets Apple silicon and macOS 14 or later. |
| Windows x64 | Terminal text-chat client; requires an online paired Mac. |
| Linux x64 | Terminal text-chat client; requires an online paired Mac. |
| iOS / iPadOS 17+ | Native SwiftUI companion; physical-device installation requires suitable Apple signing and provisioning. See [iOS build instructions](guardian/native/ios/README.md). |
| Other devices | The website provides a browser chat interface. |

Windows and Linux packages are not full desktop applications. Preview builds may be unsigned or unnotarized; consult the release notes for their actual signing and verification status.

## Start on a Mac

1. Install or build the macOS app and open it. Configure a model provider and select an execution model in Settings; configure an approval reviewer separately if desired.
2. Start a conversation. Tool actions and approvals remain on the Mac.
3. To use another device, sign in to the same Agrippa account on the Mac and the companion, enable pairing on the Mac, and enter the pairing code on the companion. Keep the Mac online.

A companion shows user and assistant text. Sending from a desktop work session starts a separate text conversation with up to 20 recent complete exchanges; long content can be excerpted and is sent to the configured model provider. The original work session is not copied with its tools or execution state. Stop sharing on the Mac when finished.

## Build and verify

From `guardian/` on macOS, prepare Rust, Xcode command-line tools and the Python environment required by the build scripts. The setup and build scripts are:

```sh
./scripts/setup-macos-runtime.sh
./scripts/build-macos-app.sh
```

The build script refuses to overwrite existing output paths. It can use an explicitly supplied persistent signing identity; a locally built app is not automatically notarized. See the [build guide](guardian/README.md) for requirements, cross-platform packaging and tests.

```sh
./scripts/check.sh
./scripts/check-agrippa-clients.sh
```

These checks have tool and platform prerequisites. They do not replace testing a signed release, native operation on each target platform, or production cross-device acceptance.

## Source and privacy boundaries

The `guardian/` workspace contains the desktop app, account service, device and protocol crates, and client tests. `guardian/hermes-agent/` is a vendored, modified Hermes Agent runtime, not a separately installed application. Project-specific integration is described in the [harness notes](guardian/HERMES_HARNESS_NOTES.md). Device accounts and provider credentials are distinct; do not commit credentials, private runtime data or deployment configurations.

The distributed architecture document is a historical design, not evidence that its proposed features exist. Platform-specific behavior and limits above take precedence over future plans.

## License

Original project material is licensed under [CC BY-NC 4.0](LICENSE), except where separately stated. Vendored Hermes and other third-party material retain their own licenses; see [third-party notices](THIRD_PARTY_NOTICES.md).
