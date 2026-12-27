import SwiftUI

struct AlertsView: View {
    let model: ChatModel
    @ObservedObject var push: PushCoordinator
    @State private var editing = false

    var body: some View {
        NavigationStack {
            List {
                if model.loadingAlerts || model.working { ProgressView() }
                if let error = model.warning ?? model.noticeWarning ?? push.warning { WarningText(text: error) }
                if model.notices.isEmpty && !model.loadingAlerts {
                    ContentUnavailableView(words("暂无提醒", "No alerts"), systemImage: "bell",
                        description: Text(words("此处显示各台电脑发出的 Heartbeat 提醒。",
                                                "Heartbeat alerts from your computers will appear here.")))
                }
                ForEach(model.notices) { notice in
                    Button { Task { await model.receiveNotice(notice.id) } } label: {
                        row(notice)
                    }
                    .accessibilityIdentifier("notice-" + notice.id)
                    .buttonStyle(.plain)
                    .disabled(model.working)
                    .contextMenu {
                        if notice.unread {
                            Button(words("标记已读", "Mark read")) { Task { await model.markRead(notice) } }
                        }
                        if notice.supportsActions && notice.ignored != true && notice.status != "resolved" {
                            Button(words("一小时后提醒", "Remind me in an hour")) {
                                Task { await model.markRead(notice, action: .snooze) }
                            }
                            Button(words("忽略本次", "Ignore this issue")) {
                                Task { await model.markRead(notice, action: .ignore) }
                            }
                        }
                    }
                    .swipeActions {
                        if notice.unread {
                            Button(words("已读", "Mark read")) { Task { await model.markRead(notice) } }
                                .tint(.agrippaGreen)
                        }
                    }
                }
            }
            .scrollContentBackground(.hidden).background(Color.paper)
            .navigationTitle(words("提醒", "Alerts"))
            .toolbar {
                Button { editing = true } label: {
                    Label(words("通知设置", "Notification settings"), systemImage: "slider.horizontal.3")
                }.accessibilityIdentifier("push-settings")
            }
            .refreshable { await model.refreshNotices() }
            .sheet(isPresented: $editing) {
                PushPreferencesView(model: model, push: push, draft: push.preferences)
            }
            .onChange(of: model.stage) { editing = false }
        }
    }

    private func row(_ notice: MobileNotice) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 7) {
                if notice.unread { Circle().fill(Color.agrippaGreen).frame(width: 8, height: 8) }
                Text(notice.origin_name + " · " + notice.device_code).font(.subheadline.weight(.medium))
                Spacer()
                Text(Date(timeIntervalSince1970: Double(notice.updated_at_ms) / 1000), style: .relative)
                    .font(.caption).foregroundStyle(.secondary)
            }
            HStack {
                Text("Heartbeat · " + notice.stateLabel).font(.headline)
                Spacer()
                Image(systemName: "chevron.right").foregroundStyle(.secondary)
            }
            if notice.ignored == true {
                Text(words("已忽略本次", "Ignored")).font(.footnote).foregroundStyle(.secondary)
            } else if let end = notice.snoozed_until_ms, end > Int64(Date().timeIntervalSince1970 * 1000) {
                Text(words("稍后提醒 · ", "Snoozed until · ") + Date(timeIntervalSince1970: Double(end) / 1000).formatted(date: .omitted, time: .shortened))
                    .font(.footnote).foregroundStyle(.secondary)
            }
            if !notice.online {
                Text(words("执行设备离线，稍后重试", "Computer offline. Retry later."))
                    .font(.footnote).foregroundStyle(.secondary)
            } else if notice.executor_device_id != notice.origin_device_id {
                let holder = model.devices.first { $0.id == notice.executor_device_id }
                Text(words("当前执行设备 · ", "Running on · ") +
                     (holder.map(model.deviceLabel) ?? String(notice.executor_device_id.prefix(8))))
                    .font(.footnote).foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 7)
        .contentShape(Rectangle())
    }
}

private struct PushPreferencesView: View {
    let model: ChatModel
    @ObservedObject var push: PushCoordinator
    @State var draft: PushPreferences
    @Environment(\.dismiss) private var dismiss

    private func time(_ field: Binding<Int>) -> Binding<Date> {
        Binding(get: {
            let instant = field.wrappedValue
            return Calendar.current.date(bySettingHour: instant / 60, minute: instant % 60, second: 0, of: Date()) ?? Date()
        }, set: { value in
            let parts = Calendar.current.dateComponents([.hour,.minute], from: value)
            field.wrappedValue = (parts.hour ?? 0) * 60 + (parts.minute ?? 0)
        })
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Toggle(words("接收系统通知", "Receive push notifications"), isOn: $draft.enabled)
                    if draft.enabled {
                        Toggle(words("仅重要提醒", "Critical alerts only"), isOn: $draft.criticalOnly)
                        Toggle(words("免打扰时段", "Quiet hours"), isOn: $draft.quietHours)
                        if draft.quietHours {
                            DatePicker(words("开始", "Start"), selection: time($draft.quietStart), displayedComponents: .hourAndMinute)
                            DatePicker(words("结束", "End"), selection: time($draft.quietEnd), displayedComponents: .hourAndMinute)
                            Text(TimeZone.current.identifier).font(.footnote)
                        }
                    }
                } footer: {
                    Text(words("仅影响本机推送，电脑上的巡检和站内提醒仍照常运行。",
                               "This only affects pushes on this device. Checks and the in-app inbox stay active."))
                }
                if draft.enabled {
                    Section {
                        ForEach(model.devices) { device in
                            Toggle(model.deviceLabel(device), isOn: Binding(get: { !draft.muted.contains(device.id) },
                                set: { enabled in
                                    if enabled { draft.muted.remove(device.id) }
                                    else { draft.muted.insert(device.id) }
                                }))
                            TextField(words("公开别名（可选）", "Public alias (optional)"),
                                      text: Binding(get: { draft.aliases[device.id] ?? "" }, set: { value in
                                draft.aliases[device.id] = value.isEmpty ? nil : value
                            }))
                        }
                    } header: {
                        Text(words("订阅的设备", "Subscriptions"))
                    } footer: {
                        Text(words("锁屏默认只显示设备短码。填写的别名会随通知发送并在锁屏公开显示。",
                                   "Only a device code appears by default. An alias is sent with the notification and shown on the lock screen."))
                    }
                }
                if let problem = push.warning { WarningText(text: problem) }
                if push.saving { ProgressView() }
            }
            .navigationTitle(words("通知设置", "Notification settings"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(words("关闭", "Close")) { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(words("保存", "Save")) {
                        Task {
                            await push.save(draft)
                            if !push.saving && push.warning == nil { dismiss() }
                        }
                    }.disabled(push.saving || draft.quietHours && draft.quietStart == draft.quietEnd && draft.enabled)
                }
            }
            .onChange(of: push.saving) {
                if !push.saving && push.warning == nil && push.preferences == draft { dismiss() }
            }
        }
    }
}
