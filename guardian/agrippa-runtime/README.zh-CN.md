<p align="center">
  <img src="assets/mark.png" alt="Agrippa" width="96">
</p>

# Agrippa Runtime

[English](README.md) · [中文](README.zh-CN.md) · [Español](README.es.md) · [اردو](README.ur-pk.md)

这里是 Agrippa 桌面端随附的运行时源码。它基于 [Nous Research 的上游项目](https://api.github.com/repositories/1024554267)，加入了 Agrippa 的会话和工作区适配。桌面包内置运行时。以下独立安装命令仅供开发使用。

[构建和验证桌面端](../README.md#build-the-clients) · [运行时集成说明](../AGRIPPA_HARNESS_NOTES.md) · [MIT](LICENSE)

<table>
<tr><td><b>真正的终端界面</b></td><td>完整的 TUI，支持多行编辑、斜杠命令自动补全、对话历史、中断重定向和流式工具输出。</td></tr>
<tr><td><b>随你所在</b></td><td>Telegram、Discord、Slack、WhatsApp、Signal 和 CLI——全部从单个网关进程运行。语音备忘录转写、跨平台对话连续性。</td></tr>
<tr><td><b>闭环学习</b></td><td>代理管理记忆并定期自我提醒。复杂任务后自动创建技能。技能在使用中自我改进。FTS5 会话搜索配合 LLM 摘要实现跨会话回溯。<a href="https://github.com/plastic-labs/honcho">Honcho</a> 辩证式用户建模。兼容 <a href="https://agentskills.io">agentskills.io</a> 开放标准。</td></tr>
<tr><td><b>定时自动化</b></td><td>内置 cron 调度器，支持向任何平台投递。日报、夜间备份、周审计——全部用自然语言描述，无人值守运行。</td></tr>
<tr><td><b>委派与并行</b></td><td>生成隔离子代理处理并行工作流。编写 Python 脚本通过 RPC 调用工具，将多步管道压缩为零上下文开销的轮次。</td></tr>
<tr><td><b>随处运行</b></td><td>六种终端后端——本地、Docker、SSH、Daytona、Singularity 和 Modal。Daytona 和 Modal 提供 Serverless 持久化——代理环境空闲时休眠、按需唤醒，空闲期间几乎零成本。$5 VPS 或 GPU 集群都能跑。</td></tr>
<tr><td><b>研究就绪</b></td><td>批量轨迹生成、轨迹压缩——用于训练下一代工具调用模型。</td></tr>
</table>

---

## 独立开发环境

```sh
uv sync --frozen
uv run --frozen agrippa --help
```

如需使用独立[安装脚本](scripts/install.sh)或 [Windows 脚本](scripts/install.ps1)，请先将 `AGRIPPA_RUNTIME_OWNER` 设为可信 `agrippa-runtime` 仓库的 GitHub 所有者。桌面用户直接安装 Agrippa 更新包。配置 Telegram 机器人可直接使用 BotFather，也可以用 `TELEGRAM_ONBOARDING_URL` 指定可信服务。

## 快速入门

```bash
agrippa              # 交互式 CLI — 开始对话
agrippa model        # 选择 LLM 提供商和模型
agrippa tools        # 配置启用的工具
agrippa config set   # 设置单个配置项
agrippa gateway      # 启动消息网关（Telegram、Discord 等）
agrippa setup        # 运行完整设置向导（一次性配置所有内容）
agrippa claw migrate # 从 OpenClaw 迁移（如果来自 OpenClaw）
agrippa doctor       # 诊断问题
```

📖 **[完整文档 →](website/docs/index.mdx)**

---

## 省去到处收集 API Key — Nous Portal

Agrippa 始终允许你使用任意服务商，这点不会改变。但如果你不想为模型、网页搜索、图像生成、TTS、云浏览器分别去申请五个不同的 API Key，**[Nous Portal](https://portal.nousresearch.com)** 用一个订阅就能覆盖全部：

- **300+ 模型** — 用 `/model <name>` 随时切换
- **Tool Gateway** — 网页搜索（Firecrawl）、图像生成（FAL）、文本转语音（OpenAI）、云浏览器（Browser Use），全部通过订阅托管。无需额外注册任何账户。

全新安装时一条命令即可：

```bash
agrippa setup --portal
```

它会通过 OAuth 登录、把 Nous 设为推理服务商，并启用 Tool Gateway。随时用 `agrippa portal info` 查看路由状态。完整说明见 [Tool Gateway 文档](website/docs/user-guide/features/tool-gateway.md)。

你随时可以按工具单独切回自己的 API Key — Gateway 是按工具粒度生效的，不是一刀切。

---

## CLI 与消息平台 快速对照

Agrippa 有两种入口：用 `agrippa` 启动终端 UI，或运行网关从 Telegram、Discord、Slack、WhatsApp、Signal 或 Email 与之对话。进入对话后，许多斜杠命令在两种界面中通用。

| 操作 | CLI | 消息平台 |
|------|-----|----------|
| 开始对话 | `agrippa` | 运行 `agrippa gateway setup` + `agrippa gateway start`，然后给机器人发消息 |
| 开始新对话 | `/new` 或 `/reset` | `/new` 或 `/reset` |
| 更换模型 | `/model [provider:model]` | `/model [provider:model]` |
| 设置人格 | `/personality [name]` | `/personality [name]` |
| 重试或撤销上一轮 | `/retry`、`/undo` | `/retry`、`/undo` |
| 压缩上下文 / 查看用量 | `/compress`、`/usage`、`/insights [--days N]` | `/compress`、`/usage`、`/insights [days]` |
| 浏览技能 | `/skills` 或 `/<skill-name>` | `/skills` 或 `/<skill-name>` |
| 中断当前工作 | `Ctrl+C` 或发送新消息 | `/stop` 或发送新消息 |
| 平台特定状态 | `/platforms` | `/status`、`/sethome` |

完整命令列表请参阅 [CLI 指南](website/docs/user-guide/cli.md) 和 [消息网关指南](website/docs/user-guide/messaging/index.md)。

---

## 文档

所有文档位于 **[website/docs](website/docs/index.mdx)**：

| 章节 | 内容 |
|------|------|
| [快速开始](website/docs/getting-started/quickstart.md) | 安装 → 设置 → 2 分钟内开始首次对话 |
| [CLI 使用](website/docs/user-guide/cli.md) | 命令、快捷键、人格、会话 |
| [配置](website/docs/user-guide/configuration.md) | 配置文件、提供商、模型、所有选项 |
| [消息网关](website/docs/user-guide/messaging/index.md) | Telegram、Discord、Slack、WhatsApp、Signal、Home Assistant |
| [安全](website/docs/user-guide/security.md) | 命令审批、DM 配对、容器隔离 |
| [工具与工具集](website/docs/user-guide/features/tools.md) | 40+ 工具、工具集系统、终端后端 |
| [技能系统](website/docs/user-guide/features/skills.md) | 过程记忆、技能中心、创建技能 |
| [记忆](website/docs/user-guide/features/memory.md) | 持久记忆、用户画像、最佳实践 |
| [MCP 集成](website/docs/user-guide/features/mcp.md) | 连接任意 MCP 服务器扩展能力 |
| [定时调度](website/docs/user-guide/features/cron.md) | 定时任务与平台投递 |
| [上下文文件](website/docs/user-guide/features/context-files.md) | 影响每次对话的项目上下文 |
| [架构](website/docs/developer-guide/architecture.md) | 项目结构、代理循环、关键类 |
| [贡献](website/docs/developer-guide/contributing.md) | 开发设置、PR 流程、代码风格 |
| [CLI 参考](website/docs/reference/cli-commands.md) | 所有命令和标志 |
| [环境变量](website/docs/reference/environment-variables.md) | 完整环境变量参考 |

---

## 从 OpenClaw 迁移

如果你来自 OpenClaw，Agrippa 可以自动导入你的设置、记忆、技能和 API 密钥。

**首次安装时：** 安装向导（`agrippa setup`）会自动检测 `~/.openclaw` 并在配置开始前提供迁移选项。

**安装后任意时间：**

```bash
agrippa claw migrate              # 交互式迁移（完整预设）
agrippa claw migrate --dry-run    # 预览将要迁移的内容
agrippa claw migrate --preset user-data   # 仅迁移用户数据，不含密钥
agrippa claw migrate --overwrite  # 覆盖已有冲突
```

导入内容：
- **SOUL.md** — 人格文件
- **记忆** — MEMORY.md 和 USER.md 条目
- **技能** — 用户创建的技能 → `~/.agrippa/skills/openclaw-imports/`
- **命令白名单** — 审批模式
- **消息设置** — 平台配置、允许用户、工作目录
- **API 密钥** — 白名单中的密钥（Telegram、OpenRouter、OpenAI、Anthropic、ElevenLabs）
- **TTS 资产** — 工作区音频文件
- **工作区指令** — AGENTS.md（使用 `--workspace-target`）

使用 `agrippa claw migrate --help` 查看所有选项，或使用 `openclaw-migration` 技能进行交互式代理引导迁移（含干运行预览）。

---

## 参与开发

在本目录运行测试脚本。请参阅[开发指南](AGENTS.md)，再分发时保留 [MIT 许可证](LICENSE)。

```sh
./scripts/run_tests.sh -j 4 tests/guardian_harness tests/tui_gateway
```
