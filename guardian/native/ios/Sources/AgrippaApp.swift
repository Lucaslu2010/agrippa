import SwiftUI

@main
struct AgrippaApp: App {
    @Environment(\.scenePhase) private var phase
    @State private var model: ChatModel
    @UIApplicationDelegateAdaptor(PushCoordinator.self) private var push

    init() {
        #if DEBUG
        if CommandLine.arguments.contains("-agrippa-test-fixture") {
            _model = State(initialValue: ChatModel(transport: PreviewDesktop(multiDevice: CommandLine.arguments.contains("-multi-device")), storage: PreviewStorage()))
            return
        }
        #endif
        _model = State(initialValue: ChatModel())
    }

    var body: some Scene {
        WindowGroup {
            Group {
                switch model.stage {
                case .starting:
                    VStack(spacing: 20) {
                        Brand()
                        if let warning = model.warning {
                            Text(warning).multilineTextAlignment(.center)
                            Button(words("重新连接", "Reconnect")) { Task { await model.start() } }
                            Button(words("在本机退出登录", "Sign out on this device"), role: .destructive) {
                                Task { await model.logout() }
                            }
                        } else { ProgressView() }
                    }.padding().task { await model.start() }
                case .login: LoginView(model: model)
                case .devices, .inbox, .alerts:
                    TabView(selection: Binding(get: { model.stage }, set: { model.switchTab($0) })) {
                        DevicesView(model: model)
                            .tabItem { Label(words("设备", "Devices"), systemImage: "desktopcomputer") }
                            .tag(ChatModel.Stage.devices)
                        Group {
                            if model.host != nil { Inbox(model: model) }
                            else {
                                ContentUnavailableView {
                                    Label(words("选择目标电脑", "Choose a computer"), systemImage: "bubble.left.and.bubble.right")
                                } actions: {
                                    Button(words("查看设备", "View devices")) { model.switchTab(.devices) }
                                }
                            }
                        }
                        .tabItem { Label(words("对话", "Chats"), systemImage: "bubble.left.and.bubble.right") }
                        .tag(ChatModel.Stage.inbox)
                        AlertsView(model: model, push: push)
                            .tabItem { Label(words("提醒", "Alerts"), systemImage: "bell") }
                            .badge(model.notices.filter(\.unread).count)
                            .tag(ChatModel.Stage.alerts)
                    }
                    .task(id: model.account?.id) {
                        await push.bind(model)
                        await model.refreshNotices()
                    }
                    .task(id: phase == .active ? model.stage : .starting) {
                        guard phase == .active else { return }
                        switch model.stage {
                        case .devices: await model.findDevices()
                        case .alerts:
                            await model.refreshNotices()
                            while !Task.isCancelled && model.stage == .alerts && phase == .active {
                                do { try await Task.sleep(for: .seconds(30)) } catch { return }
                                await model.refreshNotices()
                            }
                        default: break
                        }
                    }
                    .onChange(of: phase) {
                        if phase == .active {
                            Task {
                                if model.stage != .alerts { await model.refreshNotices() }
                                await push.bind(model)
                            }
                        }
                    }
                    .onChange(of: model.working || model.sending) {
                        if !model.working && !model.sending { Task { await model.openPendingNotice() } }
                    }
                }
            }
            .onAppear { push.attach(model) }
            .onChange(of: model.account?.id) { if model.account == nil { push.clearSession() } }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color.paper.ignoresSafeArea())
            .tint(.agrippaGreen)
            .overlay {
                if phase != .active {
                    ZStack { Color.paper.ignoresSafeArea(); Brand() }
                        .accessibilityHidden(true)
                }
            }
        }
    }
}

extension Color {
    static let paper = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.10, green: 0.11, blue: 0.11, alpha: 1)
            : UIColor(red: 0.98, green: 0.977, blue: 0.965, alpha: 1)
    })
    static let agrippaGreen = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.57, green: 0.79, blue: 0.68, alpha: 1)
            : UIColor(red: 0.19, green: 0.36, blue: 0.30, alpha: 1)
    })
}

struct Brand: View {
    var small = false
    var body: some View {
        HStack(spacing: small ? 9 : 14) {
            Image("Mark").resizable().frame(width: small ? 33 : 57, height: small ? 33 : 57)
                .clipShape(RoundedRectangle(cornerRadius: small ? 8 : 13))
                .accessibilityHidden(true)
            Text("Agrippa").font(.system(small ? .title2 : .largeTitle, design: .serif, weight: .semibold))
        }
    }
}

private struct Welcome<Content: View>: View {
    @ViewBuilder let content: () -> Content
    var body: some View {
        GeometryReader { area in
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    Brand(small: area.size.height < 500)
                        .padding(.bottom, area.size.height > 700 ? 16 : 0)
                    content()
                }
                .frame(maxWidth: 410, alignment: .leading)
                .padding(.horizontal, 25)
                .padding(.vertical, 24)
                .frame(maxWidth: .infinity, minHeight: area.size.height)
            }
            .scrollDismissesKeyboard(.interactively)
        }
    }
}

private struct PrimaryAction: View {
    let name: String
    let busy: Bool
    let id: String
    let action: () -> Void
    var body: some View {
        Button(action: action) {
            HStack {
                if busy { ProgressView().tint(Color.paper) }
                Text(name).fontWeight(.semibold)
            }
            .frame(maxWidth: .infinity, minHeight: 52)
            .background(Color.primary, in: RoundedRectangle(cornerRadius: 13))
            .foregroundStyle(Color.paper)
        }
        .disabled(busy)
        .accessibilityIdentifier(id)
    }
}

private struct EntryStyle: ViewModifier {
    func body(content: Content) -> some View {
        content.textInputAutocapitalization(.never).autocorrectionDisabled()
            .padding(.horizontal, 15).padding(.vertical, 14)
            .frame(minHeight: 52)
            .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).stroke(.quaternary))
    }
}

struct WarningText: View {
    let text: String?
    var body: some View {
        if let text {
            Label(text, systemImage: "exclamationmark.circle")
                .font(.callout).foregroundStyle(.red)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("warning")
        }
    }
}

private struct LoginView: View {
    let model: ChatModel
    @State private var username = ""
    @State private var password = ""
    @FocusState private var focus: Field?
    enum Field { case username, password }
    private var ready: Bool { !username.trimmingCharacters(in: .whitespaces).isEmpty && !password.isEmpty }
    private func submit() {
        guard ready, !model.working else { return }
        focus = nil
        let value = password
        password = ""
        Task { await model.login(username, password: value) }
    }
    var body: some View {
        Welcome {
            VStack(alignment: .leading, spacing: 7) {
                Text(words("登录 Agrippa", "Sign in to Agrippa")).font(.title2.bold())
                Text(words("登录电脑端使用的账户，查看和继续对话。", "Use the same account as your computer to read and continue conversations."))
                    .foregroundStyle(.secondary)
            }
            VStack(alignment: .leading, spacing: 8) {
                Text(words("用户名", "Username")).font(.subheadline.weight(.medium))
                TextField(words("用户名", "Username"), text: $username)
                    .textContentType(.username).modifier(EntryStyle())
                    .focused($focus, equals: .username).submitLabel(.next).onSubmit { focus = .password }
                    .accessibilityIdentifier("username")
                Text(words("密码", "Password")).font(.subheadline.weight(.medium)).padding(.top, 9)
                SecureField(words("账户密码", "Password"), text: $password)
                    .textContentType(.password).modifier(EntryStyle())
                    .focused($focus, equals: .password).submitLabel(.go).onSubmit(submit)
                    .accessibilityIdentifier("password")
            }.disabled(model.working)
            WarningText(text: model.warning)
            PrimaryAction(name: model.working ? words("正在登录", "Signing in") : words("登录", "Sign in"),
                          busy: model.working, id: "sign-in", action: submit)
                .disabled(!ready).opacity(ready || model.working ? 1 : 0.62)
            Link(destination: AgrippaSite.register) {
                Label(words("在官网创建账户", "Create an account on the website"), systemImage: "arrow.up.right")
                    .font(.callout.weight(.medium)).frame(maxWidth: .infinity, minHeight: 44)
            }.accessibilityIdentifier("web-signup")
        }
    }
}
