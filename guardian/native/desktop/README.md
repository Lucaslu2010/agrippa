# Agrippa desktop

The renderer in [GuardianUI.html](GuardianUI.html) and [GuardianUI](GuardianUI/) is shared by all three desktop applications. Windows and Linux use the [Electron host](host/main.cjs). macOS uses [AppKit and WebKit](../macos/GuardianApp.swift). Each host runs its own copy of the Agrippa runtime. There is no dependency on another computer for local desktop work.

## First run

| System | Desktop | Included terminal |
| --- | --- | --- |
| Windows 10 or 11 x64 | Extract the entire ZIP. In the Agrippa folder open `Agrippa.exe`. | `.\agrippa-cli.exe chat --en` |
| Linux x64 with a graphical session | Extract the tarball and run `./agrippa` inside Agrippa. | `./agrippa-cli chat --en` |
| macOS 14+ on Apple silicon | Move `Agrippa.app` to Applications. | `/Applications/Agrippa.app/Contents/MacOS/agrippa-device chat --en` |

Use a normal desktop user. Keep `resources` next to the executable. On Linux the desktop needs GTK 3, NSS, graphics libraries, X11 or Wayland and Chromium sandbox support. A CJK font is needed for Chinese. Use the CLI on a headless machine. The Windows preview is unsigned. The development macOS preview has a local signature and no Apple notarization.

1. Open **Settings → Model providers**. Connect a subscription or add a model endpoint. For example, an OpenAI-compatible server listening locally could use `http://127.0.0.1:1234/v1`. The package includes the agent and Python runtime. You supply the model.
2. Choose a model in **Model routing**. Search by name. Use a single model or arrange fallbacks in priority order. An approval reviewer is configured separately.
3. Return to the conversation. If you want to work on a project, choose its folder before the first message. Git is required for project snapshots. A model endpoint can use the network even in **Local only** mode.
4. Register through the website to use multiple devices. In **Settings → Connection**, choose **Connected** and sign in. While this desktop is online, you can open its encrypted text chat from the web, mobile or terminal with the same account. Choose **Turn off chat sharing** to disable access for this desktop and account.

On Windows and Linux, credentials use the OS key store when available. If a fresh installation cannot use a secure keyring, a notice explains that sign-in and keys will last only until exit. A locked existing store stays intact. Re-enter a temporary key in the provider settings after restarting. Conversation data lives under the desktop application's user data directory, separate from the extracted package. Protect that directory with your operating system account.

## Copy model access to another computer

Sign in to the same Agrippa account on both desktop apps. In **Settings → Connection → Your devices**, click **Sync models** on the destination row. Check the computer name and device ID, choose providers and confirm your Agrippa account password here. The recipient saves new providers automatically and keeps its own routing and defaults. The result appears on the device row after the recipient confirms storage.

Both computers must be online and running compatible versions. Use a secure system keyring on the receiving computer. Repeating the same transfer skips identical credentials. Changes after the transfer stay local. Removing a device does not revoke credentials already copied to it. A local endpoint will point to the receiving computer. A provider that rotates refresh tokens can require a new sign-in on one computer. See the [transfer guide](../../docs/model-sync.md) for details.

## Conversation names, reasoning and message times

- **Name a conversation.** The first suitable line you send becomes the title, up to 50 characters. Agrippa does this locally and skips common file paths and credential patterns. Select the pencil on the active tab or **… → Rename** in the sidebar to change it, even while a reply is arriving. A name you choose stays in place. For synced conversations, the next encrypted snapshot carries the name. A device that has yet to recover the conversation sees a generic name.
- **Adjust reasoning.** In single-model mode, choose **Effort** next to the model in the composer, or **Reasoning effort** in model settings. Choices depend on the model. Agrippa remembers each provider and model separately. **Default** clears that override. The hierarchy and approval reviewer keep their own settings. Finish the current turn before changing effort.
- **Check a message time.** Each message shows one local time alongside its author. Hover for the date and seconds. Queued messages get a time when sent. Replies keep the time of their first visible text. Older messages without a saved time stay undated. The clock follows the system's 12- or 24-hour setting independently of the interface language.

## Attach files and photos

Drag files from Finder or your file manager onto the conversation, including the message history or input box. You can also copy the files, click the input box and paste. To attach files to a side task or a message you are editing, drop them directly on that pane or editor.

Review up to eight files per message. Each card shows the name, type and size. Photos show a thumbnail when available. Files without a preview, including unfamiliar formats and files without an extension, still have an icon. Select **×** to remove a card. If your selection includes a folder, open it and select the files inside.

You can also paste absolute paths, one per line. Quoted paths, local `file:///` URLs, `~/` and Windows drive letters are supported on the corresponding operating systems. Ordinary prose and unresolved paths stay as text.

Adding a file keeps it in the draft. On **Send** or **Queue**, the local paths become part of the message and can go to your chosen provider even when the conversation displays only file cards. File access still depends on the desktop's tools and permissions. A screenshot with no existing path gets a temporary PNG file. Agrippa removes it on normal exit. Save a permanent copy first if you need it in a later session. Text-only companion chats keep their existing text input.

## CLI only

Download the archive with `-cli` in its name. Open a terminal inside the extracted `Agrippa-CLI` folder.

| System | Chinese | English |
| --- | --- | --- |
| Windows | `.\Agrippa.exe chat --zh` | `.\Agrippa.exe chat --en` |
| Linux | `./agrippa chat --zh` | `./agrippa chat --en` |

Sign in and open an online desktop that shares chat. Enter refreshes the view. Use `/older`, `/list` or `/quit`. The terminal client only reads and sends text. Writing from a work conversation creates a separate text thread with up to 20 recent complete exchanges. The selected model sees that text. Project tools and approvals stay on the desktop. A Windows, Linux or macOS desktop can host this chat.

## Build from source

Run commands from the Cargo workspace root, two directories above this one. Use stable Rust, Python 3.13 with pip, curl, Node.js 22 or newer and the vendored `agrippa-runtime` source. Install the locked JavaScript dependencies with `npm ci --ignore-scripts --prefix native/desktop`. Choose fresh output directories. CI uses the same packaging commands as a local build.

### Windows x64

Use PowerShell with the MSVC C++ build tools and Windows SDK.

```powershell
rustup target add x86_64-pc-windows-msvc
$target = "x86_64-pc-windows-msvc"
$env:PYTHONUTF8 = "1"
$env:CARGO_PROFILE_RELEASE_STRIP = "symbols"
$env:RUSTFLAGS = "--remap-path-prefix=$env:USERPROFILE=/build"
cargo build --locked --release --target $target -p agrippa-device
python -B scripts/package-agrippa-release.py --platform windows --out build/windows --triple $target --binary "target/$target/release/agrippa-device.exe"
```

### Linux x64

Install a C toolchain with musl support, such as `musl-tools` on Debian.

```sh
rustup target add x86_64-unknown-linux-musl
export CARGO_PROFILE_RELEASE_STRIP=symbols
export RUSTFLAGS="--remap-path-prefix=$HOME=/build"
export CFLAGS_x86_64_unknown_linux_musl="-ffile-prefix-map=$HOME=/build"
cargo build --locked --release --target x86_64-unknown-linux-musl -p agrippa-device -p agrippa-central
python3 -B scripts/package-agrippa-release.py --platform linux --out build/linux
```

The desktop uses a glibc Linux runtime. The standalone Linux CLI and device helper use musl. On either platform, pass `--kind cli` to build the small archive alone. This skips the Electron and Python runtime downloads. Use `--kind desktop` for just the desktop package. The [workspace guide](../../README.md#build-the-clients) covers macOS and cross-compilation.

The desktop build checks the hashes in [locks](locks/), installs only the locked binary wheels and collects the runtime, UI, Rust helper and licenses. The initial build populates `build/downloads-cache`. Rebuild with `--offline` to reuse those inputs. Set `CARGO_NET_OFFLINE=true` if all Cargo dependencies are already cached. Never distribute the build cache or test profiles.

## Verify the packages

For a CLI-only build, run `python -B scripts/test-native-desktop.py --archives build/windows --cli-only` on Windows or `python3 -B scripts/test-native-desktop.py --archives build/linux --cli-only` on Linux. These checks use the standalone archive and its checksum file. They do not require a desktop session, an Electron SDK or model access.

Run `npm test --prefix native/desktop` for host and UI behavior. For the actual archives, run each check on the matching operating system with the build cache and both packages and their `.sha256` files in place.

```powershell
python -B scripts/test-native-desktop.py --archives build/windows
```

```sh
xvfb-run -a -s "-screen 0 1366x910x24" python3 -B scripts/test-native-desktop.py \
  --archives build/linux --central target/x86_64-unknown-linux-musl/release/agrippa-central
```

The script checks both CLI copies, loads the packaged Python, exercises the host through a loopback model, and opens the production window using a separate matching Electron SDK. Screenshots go to `build/desktop-qa/`. Native CI keeps the images in `agrippa-ui-windows` and `agrippa-ui-linux` for seven days, separate from the download packages. With `--central` it also checks enrollment, snapshot changes, preview cancellation, takeover, displayed history and the next model request. The [model transfer test](../../scripts/test-agrippa-model-sync.cjs) starts separate disposable profiles. The recipient reopens its encrypted vault, selects the transferred accounts, and makes authenticated Chat Completions and Messages requests to a loopback fixture. A second key on the same URL cannot satisfy the test. Only synthetic tokens and a test keyring are used. On Linux the same check exercises the standalone CLI in a pseudo-terminal in Chinese and English. It signs in, opens a desktop, reads history, refreshes, sends two messages and exits. The account service and model run locally. Temporary profiles and project files are removed when the test exits.

To check another terminal client against a Linux desktop, supply both executable paths from the workspace root. The terminal argument must run from a POSIX pseudo-terminal. When testing Windows under Wine it can be a launcher that forwards the arguments to the extracted Windows client. This test uses the Linux bridge for the desktop and a separate account database on loopback. Run with both `--zh` and `--en` to check the prompts and console encoding.

```sh
node scripts/test-agrippa-mobile.cjs --terminal "$TERMINAL_CLIENT" "$LOCAL_ACCOUNT_SERVER" --desktop "$LINUX_DEVICE_HELPER" --zh
```

Snapshot recovery checks the runtime build, model route, extensions, enrollment and ownership. Two machines running different runtime builds may show a preview without allowing takeover. Cross-device text chat uses a temporary encryption key for each online desktop connection.
