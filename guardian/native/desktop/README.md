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
4. Register through the website to use multiple devices. Sign in on the desktop under **Connection** and choose **Pair a device**. Keep that desktop running. Use the same account on the companion. After a protocol upgrade, update both ends and start sharing again.

On Windows and Linux, credentials use the OS key store when available. If a fresh installation cannot use a secure keyring, a notice explains that sign-in and keys will last only until exit. A locked existing store stays intact. Re-enter a temporary key in the provider settings after restarting. Conversation data lives under the desktop application's user data directory, separate from the extracted package. Protect that directory with your operating system account.

## CLI only

Download the archive with `-cli` in its name. Open a terminal inside the extracted `Agrippa-CLI` folder.

| System | Chinese | English |
| --- | --- | --- |
| Windows | `.\Agrippa.exe chat --zh` | `.\Agrippa.exe chat --en` |
| Linux | `./agrippa chat --zh` | `./agrippa chat --en` |

Sign in, select a sharing desktop and enter the pairing code privately. Enter refreshes the view. Use `/older`, `/list` or `/quit`. The terminal client only reads and sends text. Writing from a work conversation creates a separate text thread with up to 20 recent complete exchanges. The selected model sees that text. Project tools and approvals stay on the paired desktop. A Windows, Linux or macOS desktop can host this chat.

## Build from source

Run commands from the Cargo workspace root, two directories above this one. Use stable Rust, Python 3.13 with pip, curl, Node.js 22 or newer and the vendored `hermes-agent` source. Install the locked JavaScript dependencies with `npm ci --ignore-scripts --prefix native/desktop`. Choose fresh output directories. CI uses the same packaging commands as a local build.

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

The script checks both CLI copies, loads the packaged Python, exercises the host through a loopback model, and opens the production window using a separate matching Electron SDK. Screenshots go to `build/desktop-qa/`. Native CI keeps the images in `agrippa-ui-windows` and `agrippa-ui-linux` for seven days, separate from the download packages. With `--central` it also creates two isolated profiles and checks enrollment, snapshot changes, preview cancellation, takeover, displayed history and the next model request. On Linux the same check exercises the standalone CLI in a pseudo-terminal in Chinese and English. It signs in, pairs, reads history, refreshes, sends two messages and exits. The account service and model run locally. Temporary profiles and project files are removed when the test exits.

To check another terminal client against a Linux desktop, supply both executable paths from the workspace root. The terminal argument must run from a POSIX pseudo-terminal. When testing Windows under Wine it can be a launcher that forwards the arguments to the extracted Windows client. This test uses the Linux bridge for the desktop and a separate account database on loopback. Run with both `--zh` and `--en` to check the prompts and console encoding.

```sh
node scripts/test-agrippa-mobile.cjs --terminal "$TERMINAL_CLIENT" "$LOCAL_ACCOUNT_SERVER" --desktop "$LINUX_DEVICE_HELPER" --zh
```

Snapshot recovery checks the runtime build, model route, extensions, enrollment and ownership. Two machines running different runtime builds may show a preview without allowing takeover. Pairing for text chat has no such runtime fingerprint requirement. Verify client and service compatibility before changing a deployed system.
