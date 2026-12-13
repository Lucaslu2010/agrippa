import SwiftUI

@main
struct AgrippaApp: App {
    @Environment(\.scenePhase) private var phase
    @State private var model: ChatModel

    init() {
        #if DEBUG
        if CommandLine.arguments.contains("-agrippa-test-fixture") {
            _model = State(initialValue: ChatModel(transport: PreviewDesktop(), storage: PreviewStorage()))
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
                case .devices: PairView(model: model)
                case .inbox: Inbox(model: model)
                }
            }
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

private struct PairView: View {
    let model: ChatModel
    @State private var picked: String?
    @State private var code = ""
    @State private var signingOut = false
    @FocusState private var focus: Bool
    private var chosen: MobileDevice? {
        model.shareable.first { $0.id == picked } ?? model.shareable.first
    }
    private func connect() {
        guard let chosen, !code.isEmpty, !model.working else { return }
        focus = false
        let typed = code
        code = ""
        Task { await model.pair(chosen, code: typed) }
    }
    var body: some View {
        Welcome {
            VStack(alignment: .leading, spacing: 8) {
                Text(words("连接你的电脑", "Connect your computer")).font(.title2.bold())
                Text(words("在电脑上打开 Agrippa，前往「设置 → 连接 → 配对设备」。开启共享并复制配对码。",
                           "On your computer, open Agrippa → Settings → Connection → Pair a device. Enable sharing and copy the code."))
                    .foregroundStyle(.secondary)
            }
            if let chosen {
                VStack(alignment: .leading, spacing: 12) {
                    if model.shareable.count == 1 {
                        Label(chosen.name, systemImage: "desktopcomputer").font(.headline)
                    } else {
                        Picker(words("设备", "Device"), selection: Binding(
                            get: { chosen.id }, set: { picked = $0; code = "" }
                        )) {
                            ForEach(model.shareable) { Text($0.name).tag($0.id) }
                        }.pickerStyle(.menu)
                    }
                    SecureField(words("粘贴配对码", "Paste pairing code"), text: $code)
                        .keyboardType(.asciiCapable).textContentType(.oneTimeCode)
                        .modifier(EntryStyle()).focused($focus).submitLabel(.go).onSubmit(connect)
                        .accessibilityIdentifier("pair-code")
                    Text(words("配对码只在本次连接中使用。", "The code stays in memory for this connection."))
                        .font(.footnote).foregroundStyle(.secondary)
                }.disabled(model.working)
                PrimaryAction(name: model.working ? words("正在连接", "Connecting") : words("连接并查看对话", "Connect and view chats"),
                              busy: model.working, id: "pair", action: connect)
                    .disabled(code.isEmpty).opacity(code.isEmpty && !model.working ? 0.62 : 1)
            } else if model.working {
                ProgressView(words("正在查找设备…", "Looking for devices…"))
            } else if model.warning == nil {
                VStack(alignment: .leading, spacing: 8) {
                    Label(words("没有正在共享的电脑", "No computer is sharing yet"), systemImage: "desktopcomputer").font(.headline)
                    Text(words("确认电脑已联网并登录同一账户，再点「重新查找」。",
                               "Check that your computer is online and signed in to this account, then refresh."))
                        .foregroundStyle(.secondary)
                }
            }
            WarningText(text: model.warning)
            Button { Task { await model.findDevices() } } label: {
                Label(words("重新查找", "Refresh devices"), systemImage: "arrow.clockwise").frame(minHeight: 44)
            }.disabled(model.working).accessibilityIdentifier("find-devices")
            Divider()
            HStack {
                Label(model.account?.username ?? "", systemImage: "person.circle").lineLimit(1).foregroundStyle(.secondary)
                Spacer()
                Button(words("退出登录", "Sign out")) { signingOut = true }
                    .frame(minHeight: 44).accessibilityIdentifier("sign-out")
            }.font(.callout)
            .confirmationDialog(words("退出当前账户？", "Sign out of this account?"), isPresented: $signingOut, titleVisibility: .visible) {
                Button(words("退出登录", "Sign out"), role: .destructive) { Task { await model.logout() } }
                Button(words("取消", "Cancel"), role: .cancel) {}
            }
        }
        .task { await model.findDevices() }
    }
}
