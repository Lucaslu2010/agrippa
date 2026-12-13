# Agrippa for iPhone and iPad

适用于 iOS 和 iPadOS 17 及以上版本。此目录提供 0.3.0 原生开发版与测试。暂未上架 App Store。没有安装原生应用时可用 [网页对话](https://agrippa.wh1spered.com/#chat)。

## 第一次用

1. 打开 [官网注册](https://agrippa.wh1spered.com/#register)。有账户可跳过。模型服务商账号与 Agrippa 账号分开管理。
2. 在 Windows、Linux 或 macOS 桌面端选好模型，进入「设置 → 连接 → 联网模式」，登录 Agrippa。点击「配对设备」，复制配对码，保持这台电脑在线。
3. 打开 iPhone 或 iPad 上的 Agrippa，登录同一账户。选中正在共享的电脑，粘贴 64 个十六进制字符的配对码，保留分组短横线也可以。如果电脑仍显示旧的短码，请先更新桌面端，停止共享再重新开启。找不到设备时，检查电脑的联网模式、账户和共享状态，再点「重新查找」。
4. 从列表选择对话。在工作会话发送第一条消息时，Agrippa 会新建纯文本对话，带入最近最多 20 轮完整问答，超长内容会节选。模型服务会收到这些文字。之后可在网页和移动端继续这条纯文本对话。
5. 离开前，点「断开」结束这台设备上的配对并清除草稿。要停止所有已配对的访问，在桌面端点「停止共享」。账号和设备管理在[官网](https://agrippa.wh1spered.com/#account)。

手机和平板只显示用户与助手的文字。工具调用、命令、文件操作和审批留在桌面。若重试同一条内容，应用会复用原消息编号，减少断线重复提交。草稿按对话隔离，旋转屏幕或切换对话时保留。退出、断开和结束进程会清除内存中的草稿和配对信息。

## Interface

The app follows the system language and appearance. It selects one or two panes using the actual window width, size class and accessibility text size. A compact window opens one conversation at a time. On a wide iPad, the conversation list stays visible beside the reader. iPhone supports portrait and both landscape orientations. iPad also supports upside-down portrait. A hardware keyboard supports Command-N and Command-Return.

Only the login session is stored in a device-local Keychain item accessible while unlocked. Pairing material and drafts stay in memory. A restart restores sign-in and asks you to pair again. The host's sharing session lasts up to eight hours. Backgrounding covers the transcript. A paired, online desktop and a configured model are needed to receive a generated reply.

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

[PortalTests](Tests/PortalTests.swift) is a separate opt-in interoperation test for an authorized disposable site account. It skips when no temporary fixture is supplied. For local interoperability without a public account, run `./scripts/check-agrippa-clients.sh` from the [Cargo workspace](../../README.md).
