# Agrippa CLI Reference

Live sources when anything looks stale: `agrippa --help`, `agrippa <command> --help`,
https://api.github.com/repositories/1024554267/contents/website/docs/reference/cli-commands

### Global Flags

```
agrippa [flags] [command]        (no subcommand = interactive chat)

  --version, -V             Show version
  -z, --oneshot PROMPT      One-shot: print ONLY the final response (for scripts/pipes)
  -m MODEL  --provider P    Model/provider override for this invocation
  -t, --toolsets LIST       Comma-separated toolsets for this invocation
  --resume, -r SESSION      Resume session by ID or title
  --continue, -c [NAME]     Resume by name, or most recent session
  --worktree, -w            Isolated git worktree mode (parallel agents)
  --skills, -s SKILL        Preload skills (comma-separate or repeat)
  --profile, -p NAME        Use a named profile
  --yolo                    Skip dangerous command approval
  --tui / --cli             Force the Ink TUI / classic REPL
  --ignore-rules            Skip AGENTS.md/SOUL.md/memory/skill injection
  --safe-mode               Disable ALL customizations (troubleshooting)
  --pass-session-id         Include session ID in system prompt
```

### Chat

```
agrippa chat [flags]
  -q, --query TEXT          Single query, non-interactive
  --image PATH              Attach a local image to a single query
  -Q, --quiet               Suppress banner, spinner, tool previews
  --checkpoints             Enable filesystem checkpoints (/rollback)
  --max-turns N             Cap tool-calling iterations
  --source TAG              Session source tag (default: cli)
```
(plus the global flags above)

### Configuration

```
agrippa setup [section]      Wizard (model|tts|terminal|gateway|tools|agent)
agrippa model                Interactive model/provider picker
agrippa fallback [add|remove|list]  Fallback provider chain
agrippa config [show|edit|get|set|unset|path|env-path|check|migrate]
agrippa login / logout       OAuth sign-in / clear stored auth
agrippa doctor [--fix]       Check dependencies and config
agrippa status [--all]       Component status
```

### Tools & Skills

```
agrippa tools [list|enable NAME|disable NAME]   Per-platform toolsets (curses UI with no args)

agrippa skills list|browse|search QUERY|inspect ID
agrippa skills install ID    Hub identifier OR a direct https://…/SKILL.md URL
agrippa skills config        Enable/disable skills per platform
agrippa skills check|update|uninstall|publish PATH
agrippa skills tap add REPO  Add a GitHub repo as a skill source
agrippa bundles              Skill bundles (one /<name> alias loads several skills)
```

### MCP Servers

```
agrippa mcp add NAME (--url or --command) | remove | list | test NAME
agrippa mcp catalog | install NAME     Curated catalog install
agrippa mcp configure NAME             Toggle tool selection
agrippa mcp serve                      Run Agrippa as an MCP server
```
Details (transport, tool discovery, catalog): `references/native-mcp.md`.

### Gateway (Messaging Platforms)

```
agrippa gateway run|install|start|stop|restart|status|setup
```

20+ platforms: Telegram, Discord, Slack, WhatsApp (Baileys + Business Cloud API), iMessage (Photon — `agrippa photon setup`), Signal, Email, SMS, Matrix, Mattermost, Teams, LINE, SimpleX, ntfy, Google Chat, Home Assistant, DingTalk, Feishu, WeCom, Weixin, API Server, Webhooks. Open WebUI connects via the API Server adapter. Most adapters ship under `plugins/platforms/`.
Docs: https://api.github.com/repositories/1024554267/contents/website/docs/user-guide/messaging/

### Sessions

```
agrippa sessions list|browse|rename ID TITLE|delete ID|export OUT|prune|stats
```

### Cron / Webhooks

```
agrippa cron list|create SCHED|edit ID|pause|resume|run ID|remove|status
    Schedules: '30m', 'every 2h', '0 9 * * *', ISO timestamp
agrippa webhook subscribe NAME|list|remove NAME|test NAME
```
Webhook payloads/routes: `references/webhooks.md`.

### Profiles

```
agrippa profile list|create NAME (--clone|--clone-all|--clone-from)|use|show|delete
agrippa profile rename A B | alias NAME | export NAME | import FILE
agrippa profile migrate-identity A B   Retry a completed rename's session/routing identity migration
```

### Credentials & Pools

```
agrippa auth                 Interactive credential manager
agrippa auth add [PROVIDER]  Add OAuth or API-key credential (nous, openai-codex, qwen-oauth, …)
agrippa auth list|remove P IDX|reset PROVIDER|status
```
Multiple credentials per provider form a pool that rotates automatically and skips exhausted keys.

### Other

```
agrippa desktop / gui        Native desktop app
agrippa dashboard            Web admin panel + embedded chat (--stop / --status)
agrippa proxy                OpenAI-compatible local proxy backed by an OAuth provider
agrippa portal               Quick setup / sign in via Nous Portal
agrippa kanban <verb>        Multi-agent work-queue board
agrippa project              Named multi-folder workspaces
agrippa skin list|use|set    Switch/tweak skins (see references/themes.md)
agrippa pets <verb>          Pet mascots (see references/petdex.md)
agrippa memory setup|status|off|reset   Memory provider
agrippa secrets bitwarden|onepassword   External secret stores
agrippa moa                  Mixture-of-Agents slots
agrippa hooks / security / backup / import / checkpoints / console
agrippa logs [-f] [errors]   View agent/error logs
agrippa send                 One-off message through a gateway platform
agrippa pairing / plugins / insights / journey / computer-use
agrippa acp                  ACP server (IDE integration)
agrippa completion bash|zsh|fish
agrippa update / uninstall / claw migrate
```

Plugin- and provider-supplied subcommands (e.g. `agrippa photon setup`) only appear once their plugin is installed/active.

### Where to Find Things

| Looking for... | Location |
|---|---|
| Config options | `agrippa config edit` · [Configuration docs](../../../../website/docs/user-guide/configuration.md) |
| Tools / toolsets | `agrippa tools list` · [Tools reference](../../../../website/docs/reference/tools-reference.md) |
| Skills catalog | `agrippa skills browse` · [Skills catalog](../../../../website/docs/reference/skills-catalog.md) |
| Provider setup | `agrippa model` · [Providers guide](../../../../website/docs/integrations/providers.md) |
| Env variables | `agrippa config env-path` · [Env vars reference](../../../../website/docs/reference/environment-variables.md) |
| Gateway logs | `~/.agrippa/logs/gateway.log` (or `agrippa logs`) |
| Sessions | `agrippa sessions browse` (reads state.db) |
