# Agrippa desktop

The renderer in [GuardianUI.html](GuardianUI.html) and [GuardianUI](GuardianUI/) is shared by all three desktop applications. Windows and Linux use the [Electron host](host/main.cjs). macOS uses [AppKit and WebKit](../macos/GuardianApp.swift). Each host runs its own copy of the Agrippa runtime. There is no dependency on another computer for local desktop work.

## Heartbeat

Open **Settings → Heartbeat** or enter `/heartbeat watch` in the desktop terminal. This profile owns its schedule, and checks run while the owning profile is active. A public HTTPS resource or a local text file can be monitored without a model. Selecting a monitor model sends a sample to its provider. Opening an alert uses your conversation model. For a recurring fix, review the exact replacement, project, expiry and repair model before granting permission on the owning computer.

**Settings → Connection** has separate switches for remote management, approval settings and Heartbeat alerts. The [usage guide](../../docs/ultimate-heartbeat.md) explains scheduled checks, alerts and their boundaries; see [mobile setup](../ios/README.md) for iPhone and iPad.

## First run

Get the available desktop application or standalone CLI for your system from the [official Agrippa downloads page](https://agrippa.wh1spered.com/#download). Check the listed platform and version before downloading; the packages described here are source-supported and may not all be published in a given release.

For releases that provide a desktop installer, Windows x64 uses an installer executable and Linux x64 uses a self-contained shell installer. The Linux installer installs for the current user and adds an applications-menu entry. Check the published package and signing status before installing; installer availability may differ by release. Archive packages can still be used as described below.

| System | Desktop | Included terminal |
| --- | --- | --- |
| Windows 10 or 11 x64 | Extract the entire ZIP. In the Agrippa folder open `Agrippa.exe`. | `.\agrippa-cli.exe agent` |
| Linux x64 with a graphical session | Extract the tarball and run `./agrippa` inside Agrippa. | `./agrippa-cli agent` |
| macOS 14+ on Apple silicon | Move `Agrippa.app` to Applications. | `/Applications/Agrippa.app/Contents/MacOS/agrippa-device agent` |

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

## Connection recovery and formulas

Settings → Connection shows saved operations and their status checks. An unknown result is not proof that work is still running. Use **Check status**, **Cancel this turn**, or the confirmed **Restart runtime** action for a stalled turn. Restarting the application alone preserves uncertain operations.

Assistant formulas use a bundled, offline KaTeX parser and semantic MathML on all desktop platforms, web chat and iPhone/iPad. Both `$…$` / `\\(…\\)` and `$$…$$` / `\\[…\\]` are supported, including text, nested fractions, roots and matrices. Code examples and user messages remain literal, copying retains the original source, and unsupported or incomplete formulas fall back to escaped source. No CDN or external font requests are needed. The terminal shows the formula source.

## Attach files and photos

Drag files from Finder or your file manager onto the conversation, including the message history or input box. You can also copy the files, click the input box and paste. To attach files to a side task or a message you are editing, drop them directly on that pane or editor.

Review up to eight files per message. Each card shows the name, type and size. Photos show a thumbnail when available. Files without a preview, including unfamiliar formats and files without an extension, still have an icon. Select **×** to remove a card. If your selection includes a folder, open it and select the files inside.

You can also paste absolute paths, one per line. Quoted paths, local `file:///` URLs, `~/` and Windows drive letters are supported on the corresponding operating systems. Ordinary prose and unresolved paths stay as text.

Adding a file keeps it in the draft. On **Send** or **Queue**, the local paths become part of the message and can go to your chosen provider even when the conversation displays only file cards. File access still depends on the desktop's tools and permissions. A screenshot with no existing path gets a temporary PNG file. Agrippa removes it on normal exit. Save a permanent copy first if you need it in a later session. Text-only companion chats keep their existing text input.

## CLI only

### Install from a terminal

For macOS on Apple silicon or Linux x64, the website lists:

```bash
curl -fsSL https://agrippa.wh1spered.com/install.sh | bash
```

For Windows x64, use PowerShell:

```powershell
irm https://agrippa.wh1spered.com/install.ps1 | iex
```

These commands download and immediately execute a remote script. Review the script before running it if you prefer; the installers may update your user PATH. Install Node.js 22 or later and Python 3.13 with pip, open a new terminal, and run `agrippa` in your project. Use `/setup` and `/settings` to configure it.

The installer URLs returned HTTP 403 when last checked, so their live availability and behavior could not be verified. If they are unavailable, use the manual archive instructions below.

### Run the local agent

Install Node.js 22 or later. If you use the standalone archive, install Python 3.13 with pip. The CLI can also use the Python runtime in a desktop package. On macOS it looks in `/Applications/Agrippa.app`. For another installation, set `AGRIPPA_TUI_RUNTIME` to the absolute path of `Contents/Resources/AgrippaRuntime` on macOS or `resources/runtime` on Windows and Linux.

1. Download the standalone CLI for your system from [agrippa.wh1spered.com](https://agrippa.wh1spered.com/#download), extract the archive ending in `-cli`, and add its `Agrippa-CLI` directory to your PATH.
2. Open a new terminal in the project folder and start the local agent:

   ```sh
   agrippa
   ```

   `agrippa agent` also starts the local agent in current source builds. It needs no Agrippa account or running desktop. If the command is not found, check PATH and reopen the terminal. Before adding the directory to PATH, run `./agrippa` from that directory on macOS or Linux, or `.\Agrippa.exe` in PowerShell on Windows. Older published CLI packages may only support remote chat; check the downloaded version's instructions.
3. Run `/setup`. If no desktop runtime is available, confirm the download of the pinned Python dependencies.
4. Use `/add-provider` to add a provider and `/model` to choose a model that supports tool calls. Use **Ctrl+U** to replace a field. The API key field hides input.
5. Check the project path in the header. Enter a task such as `Create a file named hello.txt and verify its contents`. Your provider receives the prompt and tool results. The agent runs with your local permissions.

The CLI saves conversations and settings separately in `~/.agrippa-terminal`. Set `AGRIPPA_TUI_HOME` to a separate, private folder to run a second profile. Conversation history and project paths remain readable to your operating system account.

Run `/login` to sign in to Agrippa. The connected profile resumes your saved device session at startup. `/local` switches to offline work and `/connected` restores the connected profile. Use `/logout` while connected to remove your saved session. You can retry a dropped connection with `/reconnect`.

The CLI encrypts provider credentials and the device session on first use. It never saves your Agrippa account password. macOS protects the vault key with Keychain, Windows uses the current user's DPAPI, and Linux uses an owner-only key under `~/.local/share/agrippa-terminal/keys`. Keep your profile at its original path and protect access to your OS account. A passphrase vault from 0.3.1 asks once before switching to automatic unlock. Esc leaves it locked. Run `/unlock` to retry. Credentials previously kept only in memory need to be entered once with `/api-key` or `/login`.

### Use the keyboard

Type `/` to see commands. Use the arrow keys and Enter to choose one. Type to filter long menus. Press Esc to dismiss a prompt. Press **Ctrl+J** for a new line or Page Up and Page Down to scroll. Use `//` to start a message with a literal slash.

| Task | Commands |
| --- | --- |
| Start or resume work | `/new`, `/workspace`, `/sessions`, `/find`, `/messages`, `/goal` |
| Choose models, tools and context | `/settings`, `/model`, `/effort`, `/route`, `/tools`, `/memory`, `/skills`, `/context` |
| Manage providers | `/add-provider`, `/api-key`, `/refresh`, `/routing`, `/reviewers` |
| Change preferences | `/appearance light`, `/density compact`, `/language`, `/notifications`, `/auto` |
| Review requests | `/approvals`, `/questions` |
| Follow a running task | `/plan`, `/activity`, `/requests`, `/steer`, `/queue`, `/stop`, `/recover` |
| Manage versions and parallel work | `/revise`, `/branch`, `/summary`, `/tasks`, `/back`, `/worktree` |
| Revise work | `/edit`, `/regenerate`, `/rewind`, `/resend`, `/task`, `/intervene`, `/end-task` |
| Work with files | `/read README.md`, `/quote`, `/open`, `/reveal`, `/copy`, `/diff`, `/undo` |
| Inspect the project | `/files`, `/search`, `/attach`, `/changes`, `/outputs`, `/history`, `/agents` |
| Use other programs | `/terminal` opens a project shell. Type `exit` to return. `/browser` opens a URL in the system browser. |
| Manage connected work | `/connection`, `/devices`, `/sync`, `/sync-models`, `/takeover`, `/share` |
| See all commands or exit | `/help`, `/quit` |

During a turn, Enter queues another message. Use `/steer` for a correction to the running turn. Check the full command before choosing **Allow once**. Return to a dismissed approval or question with `/requests`. **Ctrl+O** opens settings, **Ctrl+P** finds files, and **Ctrl+F** attaches a file without clearing the draft.

### Use the remote text companion

Run `agrippa chat --en` or `agrippa chat --zh`. Sign in to the same account as an online desktop that shares chat. Enter refreshes the view. Use `/older`, `/list` or `/quit`. Writing from a work conversation creates a separate text thread with up to 20 recent complete exchanges. The remote text companion has no local tool access.

## Build from source

Run commands from `guardian/`, two directories above this one. Use Go 1.26 or newer, Python 3.13 with pip, curl, Node.js 22 or newer, and the bundled runtime source. Install the locked JavaScript dependencies with `npm ci --ignore-scripts --prefix native/desktop`. Choose fresh output directories.

### Windows x64

```powershell
python -B scripts/package-agrippa-release.py --platform windows --out build/windows
```

### Linux x64

```sh
python3 -B scripts/package-agrippa-release.py --platform linux --out build/linux
```

The Linux desktop uses a glibc runtime and a statically linked Go device helper. Pass `--kind cli` to build the standalone archive without downloading the desktop runtimes. Use `--kind desktop` to build just the desktop package. The [workspace guide](../../README.md#build-the-clients) covers macOS and cross-compilation.

The desktop build checks the hashes in [locks](locks/), installs the locked binary wheels, and collects the runtime, UI, Go helper, and licenses. The initial build populates `build/downloads-cache`. Rebuild with `--offline` after caching the required desktop artifacts and Go modules.

## Verify the packages

For a CLI-only build, run `python -B scripts/test-native-desktop.py --archives build/windows --cli-only` on Windows or `python3 -B scripts/test-native-desktop.py --archives build/linux --cli-only` on Linux. These checks use the standalone archive and its checksum file. They do not require a desktop session, an Electron SDK or model access.

Run `npm test --prefix native/desktop` for host and UI behavior. For the actual archives, run each check on the matching operating system with the build cache and both packages and their `.sha256` files in place.

```powershell
python -B scripts/test-native-desktop.py --archives build/windows
```

```sh
xvfb-run -a -s "-screen 0 1366x910x24" python3 -B scripts/test-native-desktop.py \
  --archives build/linux --central build/server/agrippa-central
```

The script checks both CLI executables, loads the packaged Python, exercises the host through a loopback model, and opens the production window using a separate matching Electron SDK. Screenshots go to `build/desktop-qa/`. With `--central` it also checks enrollment, snapshot changes, preview cancellation, takeover, displayed history and the next model request. The [model transfer test](../../scripts/test-agrippa-model-sync.cjs) starts separate disposable profiles. The recipient reopens its encrypted vault, selects the transferred accounts, and makes authenticated Chat Completions and Messages requests to a loopback fixture. A second key on the same URL cannot satisfy the test. Only synthetic tokens and a test keyring are used. On Linux the same check exercises the standalone CLI in a pseudo-terminal in Chinese and English. It signs in, opens a desktop, reads history, refreshes, sends two messages and exits. The account service and model run locally. Temporary profiles and project files are removed when the test exits.

To check another terminal client against a Linux desktop, supply both executable paths from the workspace root. The terminal argument must run from a POSIX pseudo-terminal. When testing Windows under Wine it can be a launcher that forwards the arguments to the extracted Windows client. This test uses the Linux bridge for the desktop and a separate account database on loopback. Run with both `--zh` and `--en` to check the prompts and console encoding.

```sh
node scripts/test-agrippa-mobile.cjs --terminal "$TERMINAL_CLIENT" "$LOCAL_ACCOUNT_SERVER" --desktop "$LINUX_DEVICE_HELPER" --zh
```

Snapshot recovery checks the runtime build, model route, extensions, enrollment and ownership. Two machines running different runtime builds may show a preview without allowing takeover. Cross-device text chat uses a temporary encryption key for each online desktop connection.
