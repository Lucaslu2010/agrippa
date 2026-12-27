# Agrippa for iPhone and iPad

适用于 iOS 和 iPadOS 17 及以上版本。此目录提供 0.3.0 原生开发版与测试。暂未上架 App Store。没有安装原生应用时可用 [网页对话](https://agrippa.wh1spered.com/#chat)。

每条消息旁的时间按 iPhone 或 iPad 的时区和 12／24 小时设置显示。切换界面语言不会改变时制。没有记录发送时间的旧消息不显示时间。

## 第一次用

1. 打开 [官网注册](https://agrippa.wh1spered.com/#register)。有账户可跳过。模型服务商账号与 Agrippa 账号分开管理。
2. 在 Windows、Linux 或 macOS 桌面端选好模型，进入「设置 → 连接 → 联网模式」，登录 Agrippa。保持这台电脑在线。同账号设备默认可以访问对话。
3. 登录同一账户。仅有一台已共享的电脑时自动进入对话。多台电脑时在「设备」页按名称、设备短码和最近在线时间选机。点「打开对话」连接这台电脑。离线和未共享的设备仍可在目录中查看、改名或确认后移除。
4. 「对话」页保留当前电脑的工作会话与纯文本会话。电脑已开启远程智能体时，可以直接在工作会话发送任务、停止本轮、回答问题。仅在 Manual 模式处理人工审批。关闭智能体后，普通工作会话发送时会带入最近最多 20 轮问答，创建纯文本副本。Heartbeat 的工作会话不允许自动复制成纯文本。
5. 普通切机时草稿与重试按账户、设备和对话隔离。切回原电脑后选择原对话即可恢复。断开、退出登录或结束进程会清除内存中的草稿，移除设备会清除该设备的草稿。手机不会保存可重放的离线改动。

## 单台电脑设置

在「设备」页点对应电脑的「设置」。仅能编辑电脑明确允许的字段，例如默认模型、推理强度、自动审批、审批模型、桌面通知和 Heartbeat。要允许远程修改，先在电脑上开启相应权限。在手机上选择已配置的模型，无法读取服务密钥。较旧的电脑仍可对话。未提供管理能力时，设备页显示「未开放设置」。

修改巡检后先点「应用到草稿」，回到设备设置确认保存。修改只作用于标题显示的电脑。如果保存结果未知，先点「查询保存结果」。两个客户端同时编辑时以电脑当前版本为准，遇到冲突先重新读取。

## Heartbeat 提醒与推送

「提醒」页按时间列出每台设备的事件。锁屏仅显示通用提醒和设备短码。公开别名可在本机的通知设置中自行填写。点开提醒后，应用使用当前登录账户向 Central 查询原设备和当前执行设备。已接管的任务跟随当前执行者，未授权、未共享或离线时不切换到无关电脑。滑动标记已读不影响修复状态。长按提醒可延后一小时或忽略本次问题。

系统推送需用户在「提醒」右上角启用，可以按来源静音、仅接收重要提醒、设置免打扰时段。通知设置只影响当前接收终端。关闭推送或拒绝系统通知权限时仍可进入站内提醒页刷新。锁屏不显示项目、命令、文件或对话内容。

## Interface

The app follows the system language and appearance. Assistant messages with delimited LaTeX formulas use the bundled offline KaTeX/MathML renderer in a nonpersistent WebKit view, with Dynamic Type sizing and horizontal scrolling for wide equations. User text, code examples and copied source stay literal; no remote scripts, fonts or message requests are permitted by the math view. Other messages retain native selectable text.

It selects one or two panes using the actual window width, size class and accessibility text size. A compact window opens one conversation at a time. On a wide iPad, the conversation list stays visible beside the reader. iPhone supports portrait and both landscape orientations. iPad also supports upside-down portrait. A hardware keyboard supports Command-N and Command-Return.

The login session is stored in a device-local Keychain item accessible while unlocked. This install’s random push identifier and account-specific notification preferences use local app storage. Desktop sharing is enabled by default for each account. Turn it off in Settings → Connection on that computer. Requests and replies are encrypted between the app and the desktop. Drafts and encryption keys stay in memory. After a restart, the app restores sign-in and opens the only available desktop, or lets you choose among several. Backgrounding covers the transcript. An online desktop with a configured model generates replies.

## Build

Open `Agrippa.xcodeproj` and select the Agrippa scheme. The source of truth is [project.yml](project.yml). To regenerate the project, run `xcodegen generate` in this directory using XcodeGen 2.40 or later. The [shared message protocol](../macos/CompanionProtocol.swift) is compiled into the iOS target.

Select your own development team in Xcode for a physical device. The team identifier and provisioning profile are intentionally kept out of the project. Choose a connected iPhone or iPad as the destination. A development-signed Release build remains subject to the installed profile's expiration. Public App Store distribution would require separate signing and submission.

### Push signing

Use the Apple App ID matching the bundle identifier. Enable Push Notifications and regenerate the provisioning profile. The project uses `Agrippa.entitlements` and the `AGRIPPA_APS_ENTITLEMENT` build setting. Debug uses `development` with `AGRIPPA_PUSH_ENVIRONMENT=sandbox`. A distributed Release uses `production` for both settings. When using a development-signed Release on a test device, set the entitlement to `development` and the push environment to `sandbox`. The Central provider must be configured for the same environment and topic. Server signing keys never go in this app.

## Tests

List available simulators with `xcrun simctl list devices available`. Set `SIMULATOR_UDID` to an iOS simulator identifier and run these commands in `native/ios/`.

```sh
xcodebuild -project Agrippa.xcodeproj -scheme Agrippa -configuration Debug \
  -destination "platform=iOS Simulator,id=$SIMULATOR_UDID" \
  -parallel-testing-enabled NO -skip-testing:AgrippaTests/PortalTests test
xcodebuild -project Agrippa.xcodeproj -scheme Agrippa -configuration Release \
  -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
```

[ChatTests](Tests/ChatTests.swift) exercises authentication, replies, receipt reuse, paging, stale responses, sign-out and window geometry. [FlowTests](UITests/FlowTests.swift) drives login, device selection, typing with the keyboard open, rotation, sending and reading earlier messages. The offline peer and launch option are compiled only into Debug. The additional `-multi-device` fixture exercises same-name devices, remote settings and alerts routed to another computer. It does not send pushes. These tests use synthetic data.

[PortalTests](Tests/PortalTests.swift) is a separate opt-in interoperation test for an authorized disposable site account. It skips when no temporary fixture is supplied. For local interoperability without a public account, run `./scripts/check-agrippa-clients.sh` from the [project workspace](../../README.md).
