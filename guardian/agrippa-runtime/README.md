<p align="center">
  <img src="assets/mark.png" alt="Agrippa" width="96">
</p>

# Agrippa Runtime

[English](README.md) · [中文](README.zh-CN.md) · [Español](README.es.md) · [اردو](README.ur-pk.md)

Agrippa Runtime is the desktop runtime fork maintained in this tree. It is based on [the upstream project by Nous Research](https://api.github.com/repositories/1024554267) and includes the Agrippa session and workspace adapters. The desktop packages include the runtime. Use the commands below only for standalone development.

[Build the desktop and verify a release](../README.md#build-the-clients) · [Runtime integration notes](../AGRIPPA_HARNESS_NOTES.md) · [MIT](LICENSE)

<table>
<tr><td><b>A real terminal interface</b></td><td>Full TUI with multiline editing, slash-command autocomplete, conversation history, interrupt-and-redirect, and streaming tool output.</td></tr>
<tr><td><b>Lives where you do</b></td><td>Telegram, Discord, Slack, WhatsApp, Signal, and CLI — all from a single gateway process. Voice memo transcription, cross-platform conversation continuity.</td></tr>
<tr><td><b>A closed learning loop</b></td><td>Agent-curated memory with periodic nudges. Autonomous skill creation after complex tasks. Skills self-improve during use. FTS5 session search with LLM summarization for cross-session recall. <a href="https://github.com/plastic-labs/honcho">Honcho</a> dialectic user modeling. Compatible with the <a href="https://agentskills.io">agentskills.io</a> open standard.</td></tr>
<tr><td><b>Scheduled automations</b></td><td>Built-in cron scheduler with delivery to any platform. Daily reports, nightly backups, weekly audits — all in natural language, running unattended.</td></tr>
<tr><td><b>Delegates and parallelizes</b></td><td>Spawn isolated subagents for parallel workstreams. Write Python scripts that call tools via RPC, collapsing multi-step pipelines into zero-context-cost turns.</td></tr>
<tr><td><b>Runs anywhere, not just your laptop</b></td><td>Seven terminal backends — local, Docker, SSH, Singularity, Modal, Daytona, and Vercel Sandbox. Daytona and Modal offer serverless persistence — your agent's environment hibernates when idle and wakes on demand, costing nearly nothing between sessions. Run it on a $5 VPS or a GPU cluster.</td></tr>
<tr><td><b>Research-ready</b></td><td>Batch trajectory generation, trajectory compression for training the next generation of tool-calling models.</td></tr>
</table>

---

## Standalone development

```sh
uv sync --frozen
uv run --frozen agrippa --help
```

The standalone [shell installer](scripts/install.sh) and [Windows installer](scripts/install.ps1) require `AGRIPPA_RUNTIME_OWNER` to name the GitHub owner of a trusted `agrippa-runtime` fork. Desktop users update by installing an Agrippa package. For managed Telegram setup, configure `TELEGRAM_ONBOARDING_URL` with a trusted service or use BotFather directly.

## Getting Started

```bash
agrippa              # Interactive CLI — start a conversation
agrippa model        # Choose your LLM provider and model
agrippa tools        # Configure which tools are enabled
agrippa config set   # Set individual config values
agrippa config get   # Print individual config values
agrippa gateway      # Start the messaging gateway (Telegram, Discord, etc.)
agrippa setup        # Run the full setup wizard (configures everything at once)
agrippa claw migrate # Migrate from OpenClaw (if coming from OpenClaw)
agrippa doctor       # Diagnose any issues
```

📖 **[Full documentation →](website/docs/index.mdx)**

---

## Skip the API-key collection — Nous Portal

Agrippa works with whatever provider you want — that's not changing. But if you'd rather not collect five separate API keys for the model, web search, image generation, TTS, and a cloud browser, **[Nous Portal](https://portal.nousresearch.com)** covers all of them under one subscription:

- **300+ models** — pick any of them with `/model <name>`
- **Tool Gateway** — web search (Firecrawl), image generation (FAL), text-to-speech (OpenAI), cloud browser (Browser Use), all routed through your sub. No extra accounts.

One command from a fresh install:

```bash
agrippa setup --portal
```

That logs you in via OAuth, sets Nous as your provider, and turns on the Tool Gateway. Check what's wired up any time with `agrippa portal info`. Full details on the [Tool Gateway docs page](website/docs/user-guide/features/tool-gateway.md).

You can still bring your own keys per-tool whenever you want — the gateway is per-backend, not all-or-nothing.

---

## CLI vs Messaging Quick Reference

Agrippa has two entry points: start the terminal UI with `agrippa`, or run the gateway and talk to it from Telegram, Discord, Slack, WhatsApp, Signal, or Email. Once you're in a conversation, many slash commands are shared across both interfaces.

| Action                         | CLI                                           | Messaging platforms                                                              |
| ------------------------------ | --------------------------------------------- | -------------------------------------------------------------------------------- |
| Start chatting                 | `agrippa`                                      | Run `agrippa gateway setup` + `agrippa gateway start`, then send the bot a message |
| Start fresh conversation       | `/new` or `/reset`                            | `/new` or `/reset`                                                               |
| Change model                   | `/model [provider:model]`                     | `/model [provider:model]`                                                        |
| Set a personality              | `/personality [name]`                         | `/personality [name]`                                                            |
| Retry or undo the last turn    | `/retry`, `/undo`                             | `/retry`, `/undo`                                                                |
| Compress context / check usage | `/compress`, `/usage`, `/insights [--days N]` | `/compress`, `/usage`, `/insights [days]`                                        |
| Browse skills                  | `/skills` or `/<skill-name>`                  | `/<skill-name>`                                                                  |
| Interrupt current work         | `Ctrl+C` or send a new message                | `/stop` or send a new message                                                    |
| Platform-specific status       | `/platforms`                                  | `/status`, `/sethome`                                                            |

For the full command lists, see the [CLI guide](website/docs/user-guide/cli.md) and the [Messaging Gateway guide](website/docs/user-guide/messaging/index.md).

---

## Documentation

All documentation lives at **[website/docs](website/docs/index.mdx)**:

| Section                                                                                             | What's Covered                                             |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| [Quickstart](website/docs/getting-started/quickstart.md)                 | Install → setup → first conversation in 2 minutes          |
| [CLI Usage](website/docs/user-guide/cli.md)                              | Commands, keybindings, personalities, sessions             |
| [Configuration](website/docs/user-guide/configuration.md)                | Config file, providers, models, all options                |
| [Messaging Gateway](website/docs/user-guide/messaging/index.md)                | Telegram, Discord, Slack, WhatsApp, Signal, Home Assistant |
| [Security](website/docs/user-guide/security.md)                          | Command approval, DM pairing, container isolation          |
| [Tools & Toolsets](website/docs/user-guide/features/tools.md)            | 40+ tools, toolset system, terminal backends               |
| [Skills System](website/docs/user-guide/features/skills.md)              | Procedural memory, Skills Hub, creating skills             |
| [Memory](website/docs/user-guide/features/memory.md)                     | Persistent memory, user profiles, best practices           |
| [MCP Integration](website/docs/user-guide/features/mcp.md)               | Connect any MCP server for extended capabilities           |
| [Cron Scheduling](website/docs/user-guide/features/cron.md)              | Scheduled tasks with platform delivery                     |
| [Context Files](website/docs/user-guide/features/context-files.md)       | Project context that shapes every conversation             |
| [Architecture](website/docs/developer-guide/architecture.md)             | Project structure, agent loop, key classes                 |
| [Contributing](website/docs/developer-guide/contributing.md)             | Development setup, PR process, code style                  |
| [CLI Reference](website/docs/reference/cli-commands.md)                  | All commands and flags                                     |
| [Environment Variables](website/docs/reference/environment-variables.md) | Complete env var reference                                 |

---

## Migrating from OpenClaw

If you're coming from OpenClaw, Agrippa can automatically import your settings, memories, skills, and API keys.

**During first-time setup:** The setup wizard (`agrippa setup`) automatically detects `~/.openclaw` and offers to migrate before configuration begins.

**Anytime after install:**

```bash
agrippa claw migrate              # Interactive migration (full preset)
agrippa claw migrate --dry-run    # Preview what would be migrated
agrippa claw migrate --preset user-data   # Migrate without secrets
agrippa claw migrate --overwrite  # Overwrite existing conflicts
```

What gets imported:

- **SOUL.md** — persona file
- **Memories** — MEMORY.md and USER.md entries
- **Skills** — user-created skills → `~/.agrippa/skills/openclaw-imports/`
- **Command allowlist** — approval patterns
- **Messaging settings** — platform configs, allowed users, working directory
- **API keys** — allowlisted secrets (Telegram, OpenRouter, OpenAI, Anthropic, ElevenLabs)
- **TTS assets** — workspace audio files
- **Workspace instructions** — AGENTS.md (with `--workspace-target`)

See `agrippa claw migrate --help` for all options, or use the `openclaw-migration` skill for an interactive agent-guided migration with dry-run previews.

---

## Contributing

Run the test runner from this directory. See [the development guide](AGENTS.md) and keep the [MIT license](LICENSE) with any redistribution.

```sh
./scripts/run_tests.sh -j 4 tests/guardian_harness tests/tui_gateway
```
