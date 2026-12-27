import SwiftUI

struct DeviceSettingsView: View {
    let model: ChatModel
    let device: MobileDevice
    @Environment(\.dismiss) private var dismiss
    @State private var saved: CompanionSettings?
    @State private var values: [String:String] = [:]
    @State private var loading = false
    @State private var problem: String?
    @State private var receipt: Date?
    @State private var confirming = false

    private var changes: [String:String] {
        guard let saved else { return [:] }
        return values.filter { saved.editable.contains($0.key) && $0.value != saved.values[$0.key] }
    }

    private func apply(_ settings: CompanionSettings) {
        saved = settings
        values = settings.values
        receipt = Date()
    }

    private func load(reread: Bool = false) async {
        guard !loading else { return }
        loading = true
        problem = nil
        defer { loading = false }
        do { apply(try await model.loadSettings(on: device, reread: reread)) }
        catch { saved = nil; problem = message(for: error) }
    }

    private func save() async {
        guard let saved, !changes.isEmpty, !loading else { return }
        loading = true
        problem = nil
        receipt = nil
        defer { loading = false }
        do { apply(try await model.saveSettings(on: device, current: saved, changes: changes)) }
        catch { problem = message(for: error) }
    }

    private func boolean(_ key: String) -> Binding<Bool> {
        Binding(get: { values[key] == "true" }, set: { values[key] = String($0) })
    }

    private func key(_ value: String, fallback: String = "") -> Binding<String> {
        Binding(get: { values[value] ?? fallback }, set: { values[value] = $0 })
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Label(model.deviceLabel(device), systemImage: "desktopcomputer")
                        .font(.headline)
                    if loading { ProgressView() }
                    WarningText(text: problem)
                    if let saved {
                        HStack {
                            Text(words("版本", "Version"))
                            Spacer()
                            Text(String(saved.revision.prefix(12))).monospaced()
                            if let receipt { Text(receipt, style: .time) }
                        }.font(.footnote).foregroundStyle(.secondary)
                    }
                    Button(model.checkingSave(for: device.id)
                           ? words("查询保存结果", "Check save result")
                           : words("重新读取", "Reload")) { Task { await load() } }
                    if problem != nil && model.checkingSave(for: device.id) {
                        Button(words("仅查看最新设置，不重发", "Reload current settings without resending")) {
                            Task { await load(reread: true) }
                        }
                    }
                }
                if let saved {
                    Section(words("模型与审批", "Model and approval")) {
                        modelPicker("singleModel", words("默认模型", "Default model"), saved)
                        if saved.values["effort"] != nil {
                            Picker(words("推理强度", "Effort"), selection: key("effort", fallback: "default")) {
                                ForEach(efforts(saved), id: \.self) { Text($0).tag($0) }
                            }.disabled(!saved.editable.contains("effort") || values["singleModel"]?.isEmpty != false)
                        }
                        modelPicker("commandReviewerModel", words("审批模型", "Approval model"), saved)
                        if saved.values["autoMode"] != nil {
                            Toggle(words("自动审批", "Auto approval"), isOn: boolean("autoMode"))
                                .disabled(!saved.editable.contains("autoMode"))
                        }
                        if saved.values["notifications"] != nil {
                            Toggle(words("桌面通知", "Desktop notifications"), isOn: boolean("notifications"))
                                .disabled(!saved.editable.contains("notifications"))
                        }
                    }
                    if let raw = values["watches"] {
                        if let watches = try? JSONDecoder().decode([[String:String]].self, from: Data(raw.utf8)) {
                            Section("Heartbeat") {
                                ForEach(watches.indices, id: \.self) { i in
                                    let watch = watches[i]
                                    NavigationLink {
                                        WatchEditor(watch: watch, settings: saved) { updated in
                                            var rows = watches
                                            if let updated { rows[i] = updated } else { rows.remove(at: i) }
                                            setWatches(rows)
                                        }
                                    } label: {
                                        LabeledContent(watch["name"] ?? "", value: watch["enabled"] == "false"
                                            ? words("已暂停", "Paused") : watch["interval"] ?? "")
                                    }
                                }
                                if saved.editable.contains("watches") {
                                    NavigationLink(words("添加巡检", "Add check")) {
                                        WatchEditor(watch: [:], settings: saved) { updated in
                                            if let updated { setWatches(watches + [updated]) }
                                        }
                                    }
                                }
                            }
                        } else {
                            Text(words("无法读取此版本的巡检，原有配置已保留。",
                                       "These checks require another app version. The original settings are preserved."))
                        }
                    }
                    if saved.editable.isEmpty {
                        Text(words("此设备仅允许查看设置。", "This computer allows read-only access."))
                    } else {
                        Section {
                            Button(words("保存到电脑", "Save to computer")) { confirming = true }
                                .disabled(changes.isEmpty || model.checkingSave(for: device.id))
                                .accessibilityIdentifier("save-device-settings")
                        } footer: {
                            Text(words("修改仅应用到这台电脑。离线时不会排队发送。",
                                       "Changes apply to this computer only. Offline changes are never queued."))
                        }
                    }
                }
            }
            .disabled(loading)
            .navigationTitle(words("设备设置", "Computer settings"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { Button(words("关闭", "Close")) { dismiss() }.disabled(loading) }
            .interactiveDismissDisabled(loading)
            .confirmationDialog(words("保存到 ", "Save to ") + model.deviceLabel(device) + "?",
                                isPresented: $confirming, titleVisibility: .visible) {
                Button(words("确认保存", "Confirm changes")) { Task { await save() } }
                Button(words("取消", "Cancel"), role: .cancel) {}
            } message: {
                Text(changes.keys.sorted().joined(separator: ", "))
            }
            .task { await load() }
        }
    }

    @ViewBuilder
    private func modelPicker(_ field: String, _ label: String, _ settings: CompanionSettings) -> some View {
        if settings.values[field] != nil {
            Picker(label, selection: key(field)) {
                if values[field]?.isEmpty == true || field == "commandReviewerModel" {
                    Text(words("未指定", "Not set")).tag("")
                }
                ForEach(settings.models.keys.sorted(), id: \.self) { id in Text(settings.models[id] ?? id).tag(id) }
            }.disabled(!settings.editable.contains(field))
        }
    }

    private func setWatches(_ rows: [[String:String]]) {
        guard let bytes = try? JSONEncoder().encode(rows) else { return }
        values["watches"] = String(decoding: bytes, as: UTF8.self)
    }
}

private func efforts(_ settings: CompanionSettings) -> [String] {
    ["default"] + (settings.efforts ?? []).filter { $0 != "default" && !$0.isEmpty }
}

private struct WatchEditor: View {
    @Environment(\.dismiss) private var dismiss
    @State var watch: [String:String]
    let settings: CompanionSettings
    let onEdit: ([String:String]?) -> Void
    @State private var deleting = false

    private var editable: Bool { settings.editable.contains("watches") }
    private var existing: Bool { watch["id"] != nil }
    private func field(_ key: String, fallback: String = "") -> Binding<String> {
        Binding(get: { watch[key] ?? fallback }, set: { watch[key] = $0 })
    }
    private let localSource: Bool

    init(watch: [String:String], settings: CompanionSettings, onEdit: @escaping ([String:String]?) -> Void) {
        _watch = State(initialValue: watch)
        localSource = watch["id"] != nil && watch["source"]?.lowercased().hasPrefix("https://") != true
        self.settings = settings
        self.onEdit = onEdit
    }
    private var valid: Bool {
        guard !(watch["name"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !(watch["interval"] ?? "15m").isEmpty, let source = watch["source"], !source.isEmpty else { return false }
        let period = watch["interval"] ?? "15m"
        guard period.range(of: #"^(?:[1-9][0-9]{0,4}[mhd]|(?:[01][0-9]|2[0-3]):[0-5][0-9])$"#, options: .regularExpression) != nil
        else { return false }
        if let raw = watch["budget"], !raw.isEmpty, !(1...288).contains(Int(raw) ?? 0) { return false }
        if let zone = watch["timezone"], !zone.isEmpty, TimeZone(identifier: zone) == nil { return false }
        if let raw = watch["deadline"], !raw.isEmpty {
            let iso = ISO8601DateFormatter()
            if iso.date(from: raw) == nil {
                iso.formatOptions.insert(.withFractionalSeconds)
                if iso.date(from: raw) == nil { return false }
            }
        }
        if localSource { return true }
        guard let url = URL(string: source) else { return false }
        return url.scheme == "https" && url.host != nil && url.user == nil && url.password == nil && url.fragment == nil && (url.port == nil || url.port == 443)
    }

    var body: some View {
        Form {
            Section {
                TextField(words("名称", "Check name"), text: field("name"))
                if localSource {
                    Text(watch["source"] ?? "").font(.footnote.monospaced())
                } else {
                    TextField("HTTPS URL", text: field("source")).textInputAutocapitalization(.never)
                        .autocorrectionDisabled().keyboardType(.URL)
                }
                LabeledContent(words("间隔", "Interval")) {
                    TextField("15m", text: field("interval", fallback: "15m")).multilineTextAlignment(.trailing)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                }
                if watch["interval"]?.contains(":") == true {
                    LabeledContent(words("时区", "Time zone")) {
                        TextField("UTC", text: field("timezone")).multilineTextAlignment(.trailing)
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                    }
                }
                Toggle(words("启用", "Active"), isOn: Binding(get: { watch["enabled"] != "false" },
                                                           set: { watch["enabled"] = String($0) }))
            } footer: {
                Text(words("输入 15m、2h 或每日时间 09:00。默认时区为 UTC。本地路径和模型请在电脑上修改。", "Use 15m, 2h or a daily time like 09:00. Default time zone is UTC. Change local file sources and their models on the computer."))
            }
            Section("Monitor") {
                Picker(words("模型", "Model"), selection: field("model")) {
                    Text(words("仅检测变化", "Detect changes only")).tag("")
                    ForEach(settings.models.keys.sorted(), id: \.self) { id in Text(settings.models[id] ?? id).tag(id) }
                }.disabled(localSource)
                Picker(words("推理强度", "Effort"), selection: field("effort", fallback: "default")) {
                    ForEach(efforts(settings), id: \.self) { Text($0).tag($0) }
                }
                TextField(words("检查指令", "Instructions"), text: field("prompt"), axis: .vertical)
                    .lineLimit(3...10)
                if watch["model"]?.isEmpty == false {
                    LabeledContent(words("每日调用上限", "Daily call limit")) {
                        TextField("24", text: field("budget")).keyboardType(.numberPad).multilineTextAlignment(.trailing)
                    }
                } else {
                    TextField(words("包含此文本时提醒", "Alert if text contains"), text: field("contains"))
                }
                TextField(words("JSON 字段（可选）", "JSON field (optional)"), text: field("field"))
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                TextField(words("截止时间（ISO 8601，可选）", "Deadline (ISO 8601, optional)"), text: field("deadline"))
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
            }
            if editable {
                Section {
                    Button(words("应用到草稿", "Apply to draft")) {
                        let initial = ["id":UUID().uuidString.lowercased(), "interval":"15m", "model":"",
                                       "effort":"default", "prompt":"", "enabled":"true"]
                        var updated = watch.merging(initial) { old, _ in old }
                        if updated["budget"] == "" { updated["budget"] = nil }
                        onEdit(updated)
                        dismiss()
                    }.disabled(!valid)
                    if existing {
                        Button(words("删除巡检", "Delete check"), role: .destructive) { deleting = true }
                            .confirmationDialog(words("删除巡检？", "Delete check?"), isPresented: $deleting) {
                                Button(words("删除", "Delete"), role: .destructive) { onEdit(nil); dismiss() }
                            }
                    }
                } footer: {
                    Text(words("返回设备设置并保存后生效。", "Save on the computer settings page to apply."))
                }
            }
        }
        .disabled(!editable)
        .navigationTitle("Heartbeat")
    }
}
