import SwiftUI

struct DevicesView: View {
    let model: ChatModel
    @State private var signingOut = false
    @State private var renaming: MobileDevice?
    @State private var removing: MobileDevice?
    @State private var settings: MobileDevice?
    @State private var name = ""

    private var sorted: [MobileDevice] {
        model.devices.sorted {
            if $0.online != $1.online { return $0.online }
            if $0.last_seen_ms != $1.last_seen_ms { return ($0.last_seen_ms ?? 0) > ($1.last_seen_ms ?? 0) }
            return $0.name < $1.name
        }
    }

    var body: some View {
        NavigationStack {
            List {
                if let warning = model.warning { WarningText(text: warning) }
                if sorted.isEmpty {
                    if model.working { ProgressView() }
                    else {
                        ContentUnavailableView(words("暂无设备", "No computers yet"), systemImage: "desktopcomputer",
                                               description: Text(words("在电脑上登录此账户并开启共享。", "Sign in and enable sharing on a computer.")))
                    }
                }
                ForEach(sorted) { device in
                    Section { deviceCard(device) }
                }
                Section {
                    Label(model.account?.username ?? "", systemImage: "person.circle")
                    Button(words("退出登录", "Sign out"), role: .destructive) { signingOut = true }
                        .accessibilityIdentifier("sign-out")
                        .confirmationDialog(words("退出当前账户？", "Sign out of this account?"),
                                            isPresented: $signingOut, titleVisibility: .visible) {
                            Button(words("退出登录", "Sign out"), role: .destructive) { Task { await model.logout() } }
                            Button(words("取消", "Cancel"), role: .cancel) {}
                        }
                }
            }
            .scrollContentBackground(.hidden).background(Color.paper)
            .refreshable { await model.findDevices() }
            .navigationTitle(words("我的设备", "My devices"))
            .toolbar {
                Button { Task { await model.findDevices() } } label: {
                    Label(words("刷新", "Refresh"), systemImage: "arrow.clockwise")
                }.disabled(model.working).accessibilityIdentifier("find-devices")
            }
        }
        .sheet(item: $settings) { device in DeviceSettingsView(model: model, device: device) }
        .onChange(of: model.stage) {
            if model.stage != .devices { settings = nil; renaming = nil; removing = nil }
        }
        .onChange(of: model.devices) {
            if let settings {
                self.settings = model.shareable.first { $0.id == settings.id && $0.chat_public_key == settings.chat_public_key }
            }
        }
        .alert(words("重命名设备", "Rename computer"),
               isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } }),
               presenting: renaming) { device in
            TextField(words("设备名称", "Computer name"), text: $name)
                .textInputAutocapitalization(.never).accessibilityIdentifier("device-name")
            Button(words("保存", "Save")) {
                let value = name
                Task { await model.manage(device, newName: value) }
            }.disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || name.utf8.count > 128)
            Button(words("取消", "Cancel"), role: .cancel) {}
        } message: { device in Text(model.deviceLabel(device)) }
        .alert(words("从账户移除设备？", "Remove from your account?"),
               isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
               presenting: removing) { device in
            Button(words("移除设备", "Remove computer"), role: .destructive) { Task { await model.manage(device, newName: nil) } }
            Button(words("取消", "Cancel"), role: .cancel) {}
        } message: { device in
            Text(model.deviceLabel(device) + "\n" + words("此电脑将立即断开，停止共享和同步。不会删除电脑上的文件。",
                                                      "Sharing and sync will stop immediately. Files on this computer will stay intact."))
        }
    }

    private func deviceCard(_ device: MobileDevice) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: "desktopcomputer").font(.title2).foregroundStyle(Color.agrippaGreen)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text(model.deviceLabel(device)).font(.headline)
                    Text([device.platform, device.status].compactMap { $0 }.joined(separator: " · "))
                        .font(.footnote).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
                Menu {
                    Button { name = device.name; renaming = device } label: {
                        Label(words("重命名", "Rename"), systemImage: "pencil")
                    }
                    Button(role: .destructive) { removing = device } label: {
                        Label(words("移除", "Remove"), systemImage: "trash")
                    }
                } label: { Image(systemName: "ellipsis.circle").font(.title3).frame(width: 44, height: 44) }
                .accessibilityLabel(words("管理设备", "Manage computer")).accessibilityIdentifier("manage-" + device.id)
            }
            if device.peer != nil {
                HStack(spacing: 12) {
                    Button { Task { await model.connect(device) } } label: {
                        Label(words("打开对话", "Open chats"), systemImage: "bubble.left")
                            .frame(minHeight: 32)
                    }
                    .buttonStyle(.borderedProminent)
                    .accessibilityIdentifier(model.shareable.count == 1 ? "connect" : "connect-" + device.id)
                    SettingsLink(model: model, device: device) { settings = device }
                }.font(.subheadline.weight(.medium))
            }
        }
        .padding(.vertical, 6).disabled(model.working)
    }
}

/// Probe only rows rendered by the directory. The sheet renegotiates before fetching any values.
private struct SettingsLink: View {
    let model: ChatModel
    let device: MobileDevice
    let open: () -> Void
    @State private var supported: Bool?
    @State private var retry = false

    var body: some View {
        Group {
            if supported == true {
                Button(action: open) {
                    Label(words("设置", "Settings"), systemImage: "gearshape").frame(minHeight: 32)
                }
                .buttonStyle(.bordered).accessibilityIdentifier("settings-" + device.id)
            } else if supported == false {
                Text(words("未开放设置", "Settings unavailable")).font(.caption).foregroundStyle(.secondary)
                    .accessibilityIdentifier("no-settings-" + device.id)
            } else if retry {
                Button(words("重试连接", "Retry")) { Task { await model.findDevices() } }
                    .buttonStyle(.bordered)
            } else {
                ProgressView().controlSize(.small)
            }
        }
        .task(id: model.stage == .devices && !model.working ? model.directoryVersion : nil) {
            guard model.stage == .devices, !model.working else { return }
            let version = model.directoryVersion
            retry = false
            supported = nil
            do {
                let available = try await model.settingsAvailable(on: device)
                guard version == model.directoryVersion, !Task.isCancelled else { return }
                supported = available
            } catch {
                if version == model.directoryVersion, !Task.isCancelled { retry = true }
            }
        }
    }
}
