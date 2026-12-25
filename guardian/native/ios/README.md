# Agrippa for iPhone and iPad

适用于 iOS 和 iPadOS 17 及以上版本。此目录提供 0.3.0 原生开发版与测试。暂未上架 App Store。没有安装原生应用时可用 [网页对话](https://agrippa.wh1spered.com/#chat)。

每条消息旁的时间按 iPhone 或 iPad 的时区和 12／24 小时设置显示。切换界面语言不会改变时制。没有记录发送时间的旧消息不显示时间。

## 第一次用

1. 打开 [官网注册](https://agrippa.wh1spered.com/#register)。有账户可跳过。模型服务商账号与 Agrippa 账号分开管理。
2. 在 Windows、Linux 或 macOS 桌面端选好模型，进入「设置 → 连接 → 联网模式」，登录 Agrippa。保持这台电脑在线。同账号设备默认可以访问对话。
3. 打开 iPhone 或 iPad 上的 Agrippa，登录同一账户。如果只有一台电脑可用，应用会直接打开它的对话。有多台时，可自行选择。找不到设备时，检查电脑的联网模式、账户和共享状态，再点「重新查找」。
4. 从列表选择对话。在工作会话发送第一条消息时，Agrippa 会新建纯文本对话，带入最近最多 20 轮完整问答，超长内容会节选。模型服务会收到这些文字。之后可在网页和移动端继续这条纯文本对话。
5. 离开前，点「断开」返回电脑列表并清除草稿。要停止共享，在这台电脑的「设置 → 连接」中关闭对话共享。此账户的设置会保存到下次开启为止。账号和设备管理在[官网](https://agrippa.wh1spered.com/#account)。

手机和平板只显示用户与助手的文字。工具调用、命令、文件操作和审批留在桌面。若重试同一条内容，应用会复用原消息编号，减少断线重复提交。草稿按对话隔离，旋转屏幕或切换对话时保留。退出、断开和结束进程会清除内存中的草稿和连接信息。

## Interface

The app follows the system language and appearance. Assistant messages with delimited LaTeX formulas use the bundled offline KaTeX/MathML renderer in a nonpersistent WebKit view, with Dynamic Type sizing and horizontal scrolling for wide equations. User text, code examples and copied source stay literal; no remote scripts, fonts or message requests are permitted by the math view. Other messages retain native selectable text.

It selects one or two panes using the actual window width, size class and accessibility text size. A compact window opens one conversation at a time. On a wide iPad, the conversation list stays visible beside the reader. iPhone supports portrait and both landscape orientations. iPad also supports upside-down portrait. A hardware keyboard supports Command-N and Command-Return.

Only the login session is stored in a device-local Keychain item accessible while unlocked. Desktop sharing is enabled by default for each account. Turn it off in Settings → Connection on that computer. Requests and replies are encrypted between the app and the desktop. Drafts and encryption keys stay in memory. After a restart, the app restores sign-in and opens the only available desktop, or lets you choose among several. Backgrounding covers the transcript. An online desktop with a configured model generates replies.

## Build

Open `Agrippa.xcodeproj` and select the Agrippa scheme. The source of truth is [project.yml](project.yml). To regenerate the project, run `xcodegen generate` in this directory using XcodeGen 2.40 or later. The [shared message protocol](../macos/CompanionProtocol.swift) is compiled into the iOS target.

Select your own development team in Xcode for a physical device. The team identifier and provisioning profile are intentionally kept out of the project. Choose a connected iPhone or iPad as the destination. A development-signed Release build remains subject to the installed profile's expiration. Public App Store distribution would require separate signing and submission.

## Tests

List available simulators with `xcrun simctl list devices available`. Set `SIMULATOR_UDID` to an iOS simulator identifier and run these commands in `native/ios/`.

```sh
xcodebuild -project Agrippa.xcodeproj -scheme Agrippa -configuration Debug \
  -destination "platform=iOS Simulator,id=$SIMULATOR_UDID" \
  -parallel-testing-enabled NO -skip-testing:AgrippaTests/PortalTests test
xcodebuild -project Agrippa.xcodeproj -scheme Agrippa -configuration Release \
  -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
```

[ChatTests](Tests/ChatTests.swift) exercises authentication, replies, receipt reuse, paging, stale responses, sign-out and window geometry. [FlowTests](UITests/FlowTests.swift) drives login, device selection, typing with the keyboard open, rotation, sending and reading earlier messages. The offline peer and launch option are compiled only into Debug. These tests use synthetic data.

[PortalTests](Tests/PortalTests.swift) is a separate opt-in interoperation test for an authorized disposable site account. It skips when no temporary fixture is supplied. For local interoperability without a public account, run `./scripts/check-agrippa-clients.sh` from the [project workspace](../../README.md).
