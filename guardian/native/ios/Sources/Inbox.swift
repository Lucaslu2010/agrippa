import SwiftUI

struct Inbox: View {
    let model: ChatModel
    @Environment(\.scenePhase) private var phase
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.horizontalSizeClass) private var sizeClass
    @State private var disconnecting = false

    var body: some View {
        GeometryReader { area in
            let split = Self.showsBoth(width: area.size.width, height: area.size.height,
                                      compact: sizeClass == .compact, accessibility: typeSize.isAccessibilitySize)
            HStack(spacing: 0) {
                if split || !model.reading {
                    conversations
                        .frame(width: split ? min(345, max(258, 0.30 * area.size.width)) : nil)
                }
                if split { Divider() }
                if split || model.reading {
                    Reader(model: model, split: split, short: area.size.height < 455)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
        }
        .task(id: phase == .active && model.stage == .inbox) {
            guard phase == .active, model.stage == .inbox else { return }
            await model.refresh()
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(model.current?.busy == true ? 2 : 9)) }
                catch { return }
                if !Task.isCancelled { await model.refresh() }
            }
        }
    }

    static func showsBoth(width: CGFloat, height: CGFloat, compact: Bool, accessibility: Bool) -> Bool {
        // Width tracks the actual window, including Split View and Stage Manager.
        // Keep the list stable when a software keyboard shortens an iPad window.
        width >= (accessibility ? 1050 : 740) && (!compact || height > 520)
    }

    private var conversations: some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                Brand(small: true)
                Spacer(minLength: 4)
                Button { Task { await model.select(nil) } } label: {
                    Image(systemName: "square.and.pencil").font(.title3).frame(width: 44, height: 44)
                }
                .accessibilityLabel(words("新对话", "New chat")).accessibilityIdentifier("new-chat")
                .disabled(model.sending).keyboardShortcut("n", modifiers: .command)
            }
            .padding(.horizontal, 18).frame(minHeight: 62)
            HStack {
                Button { model.switchTab(.devices) } label: {
                    Label(model.host.map(model.deviceLabel) ?? words("电脑", "Computer"), systemImage: "desktopcomputer")
                        .lineLimit(1)
                }.disabled(model.sending)
                Spacer(minLength: 4)
                Button(words("断开", "Disconnect")) { disconnecting = true }
                    .frame(minHeight: 44).accessibilityIdentifier("disconnect")
                    .confirmationDialog(words("断开后会清除未发送的草稿，返回电脑列表。",
                                              "Disconnecting clears unsent drafts and returns to your computers."),
                                        isPresented: $disconnecting, titleVisibility: .visible) {
                        Button(words("断开连接", "Disconnect"), role: .destructive) { model.disconnect(); Task { await model.findDevices() } }
                        Button(words("取消", "Cancel"), role: .cancel) {}
                    }
            }.font(.subheadline).padding(.horizontal, 18)
            Divider()
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Text(words("对话", "Conversations")).font(.headline)
                        Spacer()
                        RefreshButton(model: model)
                    }.padding(.horizontal, 10)
                    if !model.reading { WarningText(text: model.warning).padding(.horizontal, 10) }
                    ForEach(model.threads) { item in
                        Button { Task { await model.select(item) } } label: {
                            VStack(alignment: .leading, spacing: 5) {
                                Text(item.title.isEmpty ? words("未命名", "Untitled") : item.title)
                                    .font(.body.weight(.medium)).lineLimit(2)
                                Text(item.waiting == true ? words("等待你处理", "Needs attention") : item.busy ? words("正在回复…", "Working…") :
                                     item.chat ? words("纯文本对话", "Text chat") : words("工作会话", "Work thread"))
                                    .font(.footnote).foregroundStyle(.secondary)
                            }
                            .multilineTextAlignment(.leading)
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(model.current?.id == item.id ? Color.agrippaGreen.opacity(0.12) : Color.clear,
                                        in: RoundedRectangle(cornerRadius: 11))
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain).disabled(model.sending)
                        .accessibilityIdentifier("thread-" + item.id)
                        .accessibilityAddTraits(item.id == model.current?.id ? .isSelected : [])
                    }
                    if model.more {
                        Button(words("更多对话", "More conversations")) {
                            Task { await model.refresh(moreThreads: true) }
                        }.padding().disabled(model.refreshing || model.sending)
                    }
                    if model.threads.isEmpty {
                        Text(words("还没有对话", "No conversations yet")).foregroundStyle(.secondary).padding(10)
                        Button(words("开始新对话", "Start a chat")) {
                            Task { await model.select(nil) }
                        }.padding(10)
                    }
                }.padding(.horizontal, 8).padding(.bottom, 14)
            }.refreshable { await model.refresh() }
        }.background(Color.paper)
    }
}

private struct RefreshButton: View {
    let model: ChatModel
    var body: some View {
        Button { Task { await model.refresh() } } label: {
            Image(systemName: "arrow.clockwise").frame(width: 44, height: 44)
        }
        .accessibilityLabel(words("刷新", "Refresh")).disabled(model.sending || model.refreshing)
    }
}

private struct Reader: View {
    @Bindable var model: ChatModel
    let split: Bool
    let short: Bool
    @FocusState private var focus: Bool

    private var title: String { model.current?.title ?? words("新对话", "New chat") }
    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                if !split {
                    Button { focus = false; model.showList() } label: {
                        Image(systemName: "chevron.backward").font(.headline).frame(width: 44, height: 44)
                    }
                    .disabled(model.sending).accessibilityLabel(words("对话列表", "Conversations"))
                    .accessibilityIdentifier("back")
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.headline).lineLimit(1).accessibilityAddTraits(.isHeader)
                    if let host = model.host {
                        Text(model.deviceLabel(host)).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
                Spacer(minLength: 4)
                RefreshButton(model: model)
            }
            .frame(minHeight: short ? 44 : 62).padding(.horizontal, split ? 19 : 6)
            Divider()
            timeline
            composer
        }
        .background(Color(uiColor: .systemBackground))
    }
    private var timeline: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: short ? 8 : 19) {
                    if model.before != nil {
                        Button(words("查看更早的消息", "Load earlier messages")) {
                            let anchor = model.lines.first?.id
                            Task {
                                await model.earlier()
                                if let anchor { proxy.scrollTo(anchor, anchor: .top) }
                            }
                        }.disabled(model.sending || model.refreshing)
                            .frame(maxWidth: .infinity, minHeight: 44).accessibilityIdentifier("earlier")
                    }
                    if model.lines.isEmpty && model.current != nil && model.refreshing {
                        ProgressView().frame(maxWidth: .infinity)
                    } else if model.current == nil && !short {
                        Text(words("选择已有对话，或从一个新问题开始。", "Choose a conversation or start with a new question."))
                            .foregroundStyle(.secondary).multilineTextAlignment(.center)
                            .frame(maxWidth: .infinity).padding(.top, 58)
                    }
                    ForEach(model.lines) { line in
                        MessageRow(line: line).id(line.id)
                    }
                    if let item = model.interaction {
                        RemoteRequest(model:model, item:item).id(item.id)
                    } else if model.current?.busy == true {
                        HStack { ProgressView(); Text(words("正在等待电脑回复…", "Waiting for your computer…")) }
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                    Color.clear.frame(height: 1).id("end-anchor")
                }
                .padding(.horizontal, split ? 24 : 16).padding(.top, 18)
                .frame(maxWidth: 760).frame(maxWidth: .infinity)
            }
            .scrollDismissesKeyboard(.interactively)
            .transcriptAlignment()
            // Focus changes before the keyboard or a rotation finishes resizing
            // the view. Follow the end only while composing, without moving
            // someone who is just browsing the transcript.
            .onGeometryChange(for: CGSize.self) { $0.size } action: { _ in
                if focus { proxy.scrollTo("end-anchor", anchor: .bottom) }
            }
            .onChange(of: model.jump) { proxy.scrollTo("end-anchor", anchor: .bottom) }
            .onChange(of: focus) { if focus { proxy.scrollTo("end-anchor", anchor: .bottom) } }
        }
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: 8) {
            WarningText(text: model.warning)
            if model.agentEnabled, let turn = model.current?.turnID {
                Button(words("停止本轮", "Stop turn"), role: .destructive) {
                    Task { await model.respond("stop",id:turn) }
                }.disabled(model.sending)
            }
            if model.isNotice && !model.agentMode {
                Text(words("在电脑上开启远程智能体后可在此会话继续。", "Enable remote agent access on the computer to continue here."))
                    .font(.footnote).foregroundStyle(.secondary)
            } else if model.agentEnabled && !model.isNotice && model.current?.chat != true && model.current?.busy != true {
                Toggle(words("使用电脑上的智能体和工具", "Use desktop agent and tools"), isOn:$model.useAgent)
                    .font(.subheadline).disabled(model.sending || model.retry)
            }
            if model.agentMode || model.isNotice {
                EmptyView()
            } else if model.current?.chat == false {
                Text(short ? words("发送会新建纯文本对话", "Sends in a new text chat") :
                        words("发送会新建纯文本对话，带入最近最多 20 轮，长消息会节选。原会话不变。",
                              "Opens a text chat with up to 20 recent turns. Long messages may be excerpted. The original stays unchanged."))
                    .font(.footnote).foregroundStyle(.secondary)
            } else if !short {
                Text(words("纯文本对话 · 使用电脑上的模型", "Text only · Uses your computer’s model"))
                    .font(.footnote).foregroundStyle(.secondary)
            }
            HStack(alignment: .bottom, spacing: 6) {
                TextField(words("给 Agrippa 发消息", "Message Agrippa"), text: $model.draft, axis: .vertical)
                    .lineLimit(1...(short ? 2 : 6)).focused($focus)
                    .padding(.leading, 10).padding(.vertical, 11)
                    .disabled(model.sending || model.isNotice && !model.agentMode).accessibilityIdentifier("draft")
                Button {
                    focus = false
                    Task { await model.send() }
                } label: {
                    Group {
                        if model.sending { ProgressView() }
                        else if model.retry { Text(words("重试", "Retry")).padding(.horizontal, 10) }
                        else {
                            VStack(spacing: 0) {
                                Image(systemName: "arrow.up").font(.headline)
                                if let host = model.host {
                                    Text(model.deviceLabel(host).components(separatedBy: " · ").last ?? "")
                                        .font(.caption2.monospaced().weight(.semibold)).lineLimit(1)
                                        .frame(maxWidth: 62).minimumScaleFactor(0.7)
                                }
                            }
                        }
                    }.frame(minWidth: 44, minHeight: 44)
                        .background(model.canSend ? Color.agrippaGreen : Color.secondary.opacity(0.17), in: Capsule())
                        .foregroundStyle(model.canSend ? Color.paper : Color.secondary)
                }
                .disabled(!model.canSend).accessibilityIdentifier("send")
                .accessibilityLabel(model.retry ? words("重试", "Retry") : words("发送", "Send"))
                .keyboardShortcut(.return, modifiers: .command)
            }
            .padding(5)
            .background(Color.paper, in: RoundedRectangle(cornerRadius: 17))
            .overlay(RoundedRectangle(cornerRadius: 17).stroke(focus ? Color.agrippaGreen : Color.secondary.opacity(0.22)))
        }
        .padding(.horizontal, split ? 22 : 14).padding(.bottom, short ? 5 : 12).padding(.top, 6)
        .frame(maxWidth: 780)
    }
}

private struct MessageRow: View {
    let line: CompanionLine
    @State private var copied = false
    private var user: Bool { line.role == "user" }
    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 10) {
                Text(user ? words("你", "You") : "Agrippa").font(.subheadline.weight(.semibold))
                if let ms = line.timestampMs, ms > 0, ms <= 8_640_000_000_000_000 {
                    let instant = Date(timeIntervalSince1970: Double(ms) / 1000)
                    Text(instant, style: .time)
                        .font(.caption).monospacedDigit().foregroundStyle(.secondary)
                        .accessibilityLabel(instant.formatted(date: .abbreviated, time: .standard))
                        .accessibilityIdentifier("message-time-" + line.id)
                }
                if !line.text.isEmpty {
                    Button {
                        UIPasteboard.general.setItems([["public.utf8-plain-text": line.text]], options: [.localOnly: true])
                        copied = true
                    } label: {
                        Image(systemName: copied ? "checkmark" : "doc.on.doc").font(.footnote)
                            .foregroundStyle(.secondary).frame(width: 44, height: 44)
                    }
                    .accessibilityLabel(copied ? words("已复制", "Copied") : words("复制消息", "Copy message"))
                    .task(id: copied) {
                        guard copied else { return }
                        try? await Task.sleep(for: .seconds(2))
                        copied = false
                    }
                }
            }
            if !user && MathMessage.containsMath(line.text) {
                MathMessage(text: line.text)
            } else {
                Text(verbatim: line.text).lineSpacing(4).textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if line.state == "interrupted" {
                Text(words("回复已中断", "Response interrupted")).font(.footnote).foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, user ? 15 : 0).padding(.bottom, user ? 14 : 0)
        .background(user ? Color.paper : Color.clear, in: RoundedRectangle(cornerRadius: 15))
        .padding(user ? .leading : .trailing, 18)
        .frame(maxWidth: .infinity, alignment: user ? .trailing : .leading)
    }
}

private extension View {
    @ViewBuilder func transcriptAlignment() -> some View {
        if #available(iOS 18.0, *) {
            defaultScrollAnchor(.bottom, for: .initialOffset)
                .defaultScrollAnchor(.top, for: .alignment)
        } else {
            defaultScrollAnchor(.bottom)
        }
    }
}

private struct RemoteRequest: View {
    let model: ChatModel
    let item: CompanionInteraction
    @State private var notes: [String:String] = [:]
    @State private var selected: [String:Set<String>] = [:]

    private func answers() -> [String:String] {
        var values = item.answers ?? [:]
        for q in item.questions ?? [] where values[q.qid] == nil {
            var entries = q.choices.filter { selected[q.qid]?.contains($0) == true }
            let extra = (notes[q.qid] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !extra.isEmpty { entries.append(extra) }
            if q.multi_select, !entries.isEmpty, let data = try? JSONEncoder().encode(entries) {
                values[q.qid] = String(decoding:data,as:UTF8.self)
            } else { values[q.qid] = entries.first ?? "" }
        }
        return values
    }

    @ViewBuilder private func question(_ q: CompanionQuestion) -> some View {
        Text(q.question).font(.headline)
        if let locked = item.answers?[q.qid] {
            Text(locked.isEmpty ? words("已跳过","Skipped") : locked).foregroundStyle(.secondary)
        } else {
            ForEach(q.choices.indices, id: \.self) { index in
                let option = q.choices[index]
                let checked = selected[q.qid]?.contains(option) == true
                Button {
                    if checked { selected[q.qid]?.remove(option) }
                    else if q.multi_select { selected[q.qid,default:[]].insert(option) }
                    else { selected[q.qid] = [option]; notes[q.qid] = "" }
                } label: {
                    Label(option,systemImage:checked ? "checkmark.circle.fill" : "circle")
                        .frame(maxWidth:.infinity, minHeight:40, alignment:.leading)
                }
            }
            TextField(words("输入回答，留空则跳过","Type an answer or leave blank to skip"),
                      text:Binding(get:{ notes[q.qid] ?? "" },set:{ value in
                          notes[q.qid] = value
                          if !q.multi_select { selected[q.qid] = [] }
                      }),axis:.vertical).textFieldStyle(.roundedBorder)
        }
    }

    var body: some View {
        VStack(alignment:.leading, spacing:12) {
            if let task = item.task { Text(task).font(.caption).foregroundStyle(.secondary) }
            if item.kind == "approval", let command = item.command {
                Text(words("命令审批","Command approval")).font(.headline)
                if let reason = item.reason { Text(reason).font(.subheadline) }
                Text(command).font(.system(.body, design:.monospaced)).textSelection(.enabled)
                    .fixedSize(horizontal:false, vertical:true)
                HStack {
                    Button(words("拒绝","Deny"), role:.destructive) { Task { await model.respond("deny",id:item.id) } }
                    Spacer()
                    Button(words("允许一次","Allow once")) { Task { await model.respond("approve",id:item.id) } }
                        .buttonStyle(.bordered)
                }
            } else if item.kind == "question" {
                ForEach(item.questions ?? [],id: \.qid) { q in question(q) }
                Button(words("提交回答","Submit answers")) {
                    let values = answers()
                    Task { await model.respond("answer",id:item.id,answers:values) }
                }.buttonStyle(.borderedProminent)
            }
        }
        .padding().background(Color.secondary.opacity(0.09),in:RoundedRectangle(cornerRadius:16))
        .disabled(model.sending)
    }
}
