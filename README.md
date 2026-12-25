# Agrippa

[![License CC BY-NC 4.0](https://img.shields.io/badge/License-CC_BY--NC_4.0-lightgrey.svg)](https://creativecommons.org/licenses/by-nc/4.0/)

[Website](https://agrippa.wh1spered.com) · [Public downloads](https://agrippa.wh1spered.com/#download) · [Register](https://agrippa.wh1spered.com/#register) · [Account](https://agrippa.wh1spered.com/#account) · [Devices](https://agrippa.wh1spered.com/#devices) · [Web chat](https://agrippa.wh1spered.com/#chat)

Agrippa runs an assistant on Windows, Linux and macOS. Use it to work in a project, investigate a question in a branch, or pick up the conversation from another screen. The name comes from **Marcus Vipsanius Agrippa**.

**Edit:** I know this project is like sewn together with parts and bits from different harnesses. I admit that I can be a person who lacks ideas, but I want to say in my defence, that these harnesses that I "stole" features from are **amazing**. I use and love every single one of them. But each have their own problems, I want to build something that takes every best feature, put them together, and make it the best. 

The official website is [agrippa.wh1spered.com](https://agrippa.wh1spered.com). Visit its [downloads page](https://agrippa.wh1spered.com/#download) for available desktop applications and standalone CLI packages. See the [desktop and CLI guide](guardian/native/desktop/README.md) for installation and source builds.

## Download and start

### Install the CLI from a terminal

The website source lists this CLI installer command for macOS on Apple silicon and Linux x64:

```bash
curl -fsSL https://agrippa.wh1spered.com/install.sh | bash
```

On Windows x64, use PowerShell:

```powershell
irm https://agrippa.wh1spered.com/install.ps1 | iex
```

These commands download and immediately run a remote script; review the script first if you prefer. Install Node.js 22 or later and Python 3.13 with pip, then open a new terminal in your project and run `agrippa`. Inside Agrippa, use `/setup` and `/settings` to configure a model provider. The installers may update your user PATH.

The installer URLs returned HTTP 403 when last checked, so their live availability and behavior could not be verified. If they are unavailable, use the manual download instructions below.

### Download manually

1. Open the [official downloads page](https://agrippa.wh1spered.com/#download) and choose the desktop application or standalone CLI for your operating system. Check the available version and platform before downloading.
2. For the desktop application, extract the package and open Agrippa. Windows and Linux packages keep their resources alongside the executable; on macOS, move `Agrippa.app` to Applications.
3. For the standalone CLI, extract the `-cli` archive and add its `Agrippa-CLI` directory to your PATH. Install Node.js 22 or later; if you are not using a bundled desktop runtime, also install Python 3.13 with pip.
4. Open a new terminal in your project and start the local agent:

   ```sh
   agrippa
   ```

   Run `/setup` and `/settings` inside Agrippa to finish setup and configure a model provider. The local agent does not require an Agrippa account or a running desktop. If `agrippa` is not found, check that the extracted directory is on your PATH and reopen the terminal.

The website lists available packages; source support for a platform or command does not guarantee that a matching version has been published. Older CLI packages may only provide remote chat. See the [CLI instructions](guardian/native/desktop/README.md#run-the-local-agent) for prerequisites and remote chat.

## First conversation

1. Extract the desktop package for your operating system and open Agrippa. Choose **Settings → Model providers** and connect the model service you want to use. A model provider account is separate from an Agrippa account.
2. Search the available models. Select a single model for predictable routing or choose a hierarchy and order its fallbacks. The approval reviewer has a separate route.
3. Send a question. If Agrippa is busy, **Queue** saves the next message for this conversation. Cancelled, interrupted or unconfirmed work and app restarts leave pending messages paused until you choose to continue.
4. Search the text of past chats to jump to a message. You can copy individual replies and code blocks or export a conversation as Markdown. The interface supports English and Chinese.

The desktop can run in **Local only** mode without an Agrippa account. Configured model services may still use the network. Local history and each connected account's history stay separate.

In a desktop work chat, paste a photo, file or absolute path to preview it before sending. You can remove a card with **×** and keep typing. Pasting prepares the preview locally. Sending includes the file paths in your message, so check them before sending to your model provider. [Supported paths and screenshots](guardian/native/desktop/README.md#attach-files-and-photos)

## Continue on another screen

1. [Create an account on the website](https://agrippa.wh1spered.com/#register). Open **Settings → Connection** on the desktop, select **Connected** and sign in.
2. Keep Agrippa open and the computer online. Chat sharing starts automatically for your account.
3. Sign in with the same account on the [website](https://agrippa.wh1spered.com/#chat), in the iOS app or in a terminal client. If one computer is available, its conversations open automatically. If several are online, choose one.
4. Read a conversation or send a message. Sending from a work session opens a separate text chat using up to 20 recent complete exchanges. Long messages may be excerpted. The original session stays intact. Further replies continue in the new chat.

Only the current profile's visible, unarchived conversations are eligible. The companion displays user and assistant text. Tools, file operations and approvals remain on the desktop. Your chosen model provider receives the relevant text. To revoke access, choose **Settings → Connection → Turn off chat sharing** on the desktop. This computer remembers the choice for your account, even after restarting or signing out. File recovery permissions remain separate.

Agrippa encrypts snapshot blocks, manifests and cross-device chat with AES-256-GCM. When you approve file recovery on another device, X-Wing combines ML-KEM-768 and X25519 to protect the archive keys. Your working files and existing Git repositories remain in place. Back up your keys before upgrading.

The [account service](guardian/crates/agrippa-central/README.md) supports device registration, online signalling, an encrypted companion channel and bounded synchronization. The [distributed architecture plan](guardian/GUARDIAN_DISTRIBUTED_ARCHITECTURE_PLAN.md) also covers future execution and file transfer across machines. Today a companion needs an online desktop.

## Branches and recovery

- Fork from a completed reply to explore an alternative. Preview the source, last question, exact summary and destination before returning it to the parent conversation. The return waits for confirmation and does not automatically send the next prompt.
- A recovery preview lists the captured files, sizes, exclusions and conversation state. If the runtime, workspace, content or execution lease prevents takeover, check the reason in the preview. Confirmation applies to the revision shown. External side effects such as changes to another service are outside the snapshot.
- The local queue holds up to eight messages per conversation. You can pause it, edit entries and remove them. Delivery waits for the previous turn to finish successfully.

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

If **End & merge** is clicked during a running turn, the task enters an ending state and waits for that reply to finish before requesting the summary. A failed or empty handoff remains retryable. The running task can finish before the summary is generated.

### Context boundaries

- A task belongs to its original, non-archived parent conversation.
- Switching conversations does not reassign the task's parent.
- Side sessions disable implicit persistent-memory loading and session search, using the supplied context snapshot for inherited conversation context.
- Intermediate side-task messages stay out of the main transcript until the handoff.
- Archiving a parent makes its tasks unavailable until restored; deleting it removes its side-task records.

The two transcripts stay separate. Tasks may still share the same workspace, so coordinate concurrent file edits.

## Harness foundation

Agrippa includes a modified [MIT-licensed runtime](guardian/agrippa-runtime/LICENSE) from **Nous Research**.

The pinned source lives in `guardian/agrippa-runtime/`. The runtime provides the agent loop, tools, session mechanics, streaming, and approval protocol. Agrippa supplies its product UI, persisted desktop state, provider credentials, model ordering, and side-task lifecycle.

Each desktop application bundles the same agent source and a platform-specific Python runtime. The host starts the runtime in a private profile and checks its protocol before enabling work. The product uses the Agrippa name while preserving historical profile locations, credential identifiers and wire formats for existing users. See the [runtime integration notes](guardian/AGRIPPA_HARNESS_NOTES.md).

## Platform support

The source tree supports desktop and standalone terminal packages for all three systems; this does not imply those versions are published. Check public release versions, back up keys, and coordinate upgrades across the account service and clients.

| Platform | Open the desktop application | Terminal agent from the desktop package |
| --- | --- | --- |
| Windows 10/11 x64 | Extract the entire ZIP and open `Agrippa.exe`. This preview has no publisher signature. | `.\agrippa-cli.exe agent` |
| Linux x64 | Extract the tarball and run `./agrippa` as a regular user in a graphical session. | `./agrippa-cli agent` |
| macOS 14+ on Apple silicon | Move `Agrippa.app` to Applications. The development archive is ad hoc signed and has no Apple notarization. | See the bundled helper path in the [build guide](guardian/README.md#build-the-clients). |

For the [standalone local agent](guardian/native/desktop/README.md#run-the-local-agent), extract the archive ending in `-cli`. Install Node.js 22 or later and Python 3.13 with pip. Add the extracted `Agrippa-CLI` directory to your PATH. Run `agrippa` in your project and use `/setup` and `/settings`. The agent can edit files and run tools without an online desktop.

For remote text chat, use `agrippa chat --en` or `agrippa chat --zh`. This mode requires a desktop signed in to the same account. Use `/list` to return to conversations, `/older` for earlier messages and `/quit` to exit.

[iPhone and iPad](guardian/native/ios/README.md) have a native development build for iOS and iPadOS 17+. Android and other devices can use [web chat](https://agrippa.wh1spered.com/#chat). The web and mobile clients view conversations and send text.

## Build and verify

Start in `guardian/`. The [build guide](guardian/README.md#build-the-clients) covers Go networking binaries, cross-compiled terminal clients, and the Apple silicon desktop build with Xcode. The [shared desktop](guardian/native/desktop/) contains Agrippa’s interface, the Windows and Linux host, the runtime launcher, and interaction tests.

## Deploy the experimental distributed services

The following commands are for the separate legacy GAP workspace. This stack uses a group key and has its own worker and coordinator. The website, desktop app and companion clients use the account service described above. Build the legacy roles on each host from `guardian/`.

```sh
go -C go build -mod=readonly -trimpath -o ../build/gap/ ./cmd/gap-bus ./cmd/guardian-agent ./cmd/guardian-hub
```

Configure the same private `GUARDIAN_KEY` and a `GUARDIAN_BUS` WSS relay URL on participating endpoints. Provision the separate `GUARDIAN_BUS_AUTH_KEY` on the relay; do not give it the payload key. Supply secrets through private configuration rather than shell history. Public relay connections require TLS; plaintext WS is restricted to explicitly opted-in loopback development connections.

Run the roles on their respective machines:

| Role | Command |
| --- | --- |
| Relay server | `./build/gap/gap-bus 127.0.0.1:9500` |
| Project worker | `./build/gap/guardian-agent` |
| macOS/Windows coordinator | `./build/gap/guardian-hub "your task"` |

Windows executables are under `build/gap/` with `.exe` suffixes. Worker machines need the relevant `claude` or `codex` executable and its account. The worker discovers project directories from local Claude/Codex session records.

See the [service reference](guardian/README.md) for provider configuration, workspace destinations, task inspection, and protocol operations. Treat multi-device deployment as experimental and validate its recovery behavior for your setup.

## Development checks

From `guardian/`, install Go 1.26 or newer, Node.js 22 or newer, and Python 3.13. Install Chrome and the locked Playwright dependency in `agrippa-runtime/` to run browser tests.

```sh
npm ci --ignore-scripts --prefix native/desktop
./scripts/check.sh
./scripts/check-agrippa-clients.sh
```

The checks cover Go formatting, vet, workspace tests, and the shared desktop. Client tests use synthetic accounts with the Go server and device helper. Apple hosts with Swift run the additional Swift client checks. See [native archive verification](guardian/native/desktop/README.md#verify-the-packages) for platform-specific tests.

## License

Copyright © 2026 Lucaslu2010, for original contributions.

Except for third-party material and files with a separate license notice, the
original project source code and documentation are licensed under
[Creative Commons Attribution-NonCommercial 4.0 International
(CC BY-NC 4.0)](https://creativecommons.org/licenses/by-nc/4.0/).
See the [full legal text](https://creativecommons.org/licenses/by-nc/4.0/legalcode).

You may share and adapt the covered material for noncommercial purposes, provided
you give appropriate credit, link to the license, and indicate changes. Commercial
uses requiring permission under copyright are not granted by this license; seek
separate permission from the relevant rights holder. The full license, including
its exceptions and limitations, governs.

Third-party code, assets, and dependencies retain their own licenses. This notice
does not replace those licenses or restrict rights they independently grant.

The modified runtime snapshot in `guardian/agrippa-runtime/` is excluded from
the root CC BY-NC grant and retains its existing licenses, including the
[upstream MIT license](guardian/agrippa-runtime/LICENSE). The downloads include `ThirdPartyNotices.txt` for the device client.

## Acknowledgments

Documentation and publication preparation assisted by OpenAI Codex.
