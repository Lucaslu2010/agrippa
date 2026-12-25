import Foundation
import Observation

func words(_ chinese: String, _ english: String) -> String {
    Locale.preferredLanguages.first?.hasPrefix("zh") == true ? chinese : english
}

func message(for error: Error) -> String {
    switch (error as? ServiceIssue)?.error {
    case "agent_disabled": return words("请在电脑连接设置中开启远程智能体。", "Enable remote agent access in Connection settings on your computer.")
    case "desktop_required": return words("请在电脑上查看完整请求。", "Review the full request on your computer.")
    case "expired": return words("登录已过期，请重新登录。", "Your session expired. Sign in again.")
    case "credentials": return words("用户名或密码不正确。", "Check your username and password.")
    case "store": return words("暂时无法使用钥匙串。请解锁设备后再试。", "Could not access Keychain. Unlock this device and retry.")
    case "rate_limited": return words("操作太频繁，请稍后重试。", "Too many requests. Try again shortly.")
    case "model": return words("请先在电脑上选择可用的模型，再重试。", "Choose an available model on your computer, then retry.")
    case "storage": return words("电脑暂时无法保存这条消息。请检查它的剩余空间。", "Your computer could not save the message. Check the space available on it.")
    case "read_only": return words("这条对话只能查看。请新建纯文本对话。", "This conversation is read-only. Start a new text chat.")
    case "clock": return words("两台设备时间不一致。请检查系统时间。", "Check the date and time on both devices.")
    case "busy": return words("电脑正在忙，请稍后重试。", "Your computer is busy. Try again shortly.")
    case "offline": return words("电脑没有响应。请确认它仍在线。", "Your computer did not respond. Check that it is online.")
    case "unavailable": return words("对话或设备不可用。请检查电脑的共享状态。", "Conversation unavailable. Check sharing on your computer.")
    case "invalid_text": return words("消息过长，请分段发送。", "This message is too long. Send it in smaller parts.")
    case "changed": return words("对话已更新。请刷新并查看最新消息后再发送。", "Refresh to read the latest messages before sending.")
    default: return words("连接未完成。请检查网络后重试。", "Could not connect. Check your network and try again.")
    }
}

@MainActor @Observable
final class ChatModel {
    enum Stage { case starting, login, devices, inbox }
    private(set) var stage: Stage = .starting
    private(set) var account: MobileAccount?
    private(set) var devices: [MobileDevice] = []
    private(set) var host: MobileDevice?
    private(set) var threads: [CompanionThread] = []
    private(set) var more = false
    private(set) var current: CompanionThread?
    private(set) var lines: [CompanionLine] = []
    private(set) var before: String?
    private(set) var reading = false
    private(set) var working = false
    private(set) var sending = false
    private(set) var refreshing = false
    private(set) var warning: String?
    private(set) var jump = 0
    private var drafts: [String: String] = [:]
    private var retries: [String: (id: String, text: String, action: String)] = [:]
    private(set) var agentEnabled = false
    private(set) var interaction: CompanionInteraction?
    var useAgent = false
    var agentMode: Bool { agentEnabled && current?.chat != true && useAgent }

    @ObservationIgnored private let transport: MobileTransport
    @ObservationIgnored private let storage: SessionStorage
    @ObservationIgnored private var token = ""
    @ObservationIgnored private var generation = 0

    init(transport: MobileTransport = AccountClient(), storage: SessionStorage = LocalSession()) {
        self.transport = transport
        self.storage = storage
    }

    var shareable: [MobileDevice] { devices.filter { $0.peer != nil } }
    private var threadID: String { current?.id ?? "" }
    var draft: String {
        get { drafts[threadID, default: ""] }
        set {
            guard !sending else { return }
            drafts[threadID] = newValue
            if retries[threadID]?.text != newValue.trimmingCharacters(in: .whitespacesAndNewlines) {
                retries[threadID] = nil
            }
        }
    }
    var retry: Bool { retries[threadID] != nil }
    var canSend: Bool {
        stage == .inbox && !sending && current?.busy != true &&
        !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
        (current == nil || !lines.isEmpty)
    }

    private func invalidate() {
        generation += 1
        refreshing = false
        sending = false
        working = false
        warning = nil
    }

    private func fail(_ error: Error, at epoch: Int) {
        guard generation == epoch, !(error is CancellationError), (error as? URLError)?.code != .cancelled else { return }
        if let issue = error as? ServiceIssue {
            if ["changed","unavailable","desktop_required","agent_disabled"].contains(issue.error) {
                interaction = nil
            }
            if issue.error == "agent_disabled" { agentEnabled = false; useAgent = false }
            if issue.error == "expired" {
                reset()
                try? storage.clear()
            } else if issue.error == "unavailable", stage == .inbox { lines = []; before = nil }
        }
        warning = message(for: error)
    }

    func start() async {
        guard stage == .starting, !working else { return }
        working = true
        let epoch = generation
        warning = nil
        defer { if epoch == generation { working = false } }
        do {
            guard let saved = try storage.read() else { stage = .login; return }
            let user = try await transport.account(saved)
            guard epoch == generation else { return }
            await signedIn(user, token: saved, epoch: epoch)
        } catch { fail(error, at: epoch) }
    }

    func login(_ username: String, password: String) async {
        guard stage == .login, !working else { return }
        warning = nil
        working = true
        let epoch = generation
        defer { if epoch == generation { working = false } }
        do {
            let session = try await transport.login(username: username.trimmingCharacters(in: .whitespacesAndNewlines),
                                                    password: password)
            guard epoch == generation else { try? await transport.logout(session.token); return }
            do { try storage.save(session.token) }
            catch { try? await transport.logout(session.token); throw error }
            await signedIn(session.account, token: session.token, epoch: epoch)
        } catch { fail(error, at: epoch) }
    }

    private func signedIn(_ user: MobileAccount, token: String, epoch: Int) async {
        self.account = user
        self.token = token
        do {
            let result = try await transport.devices(token)
            guard generation == epoch else { return }
            devices = result
            if shareable.count == 1, let desktop = shareable.first {
                try await open(desktop, epoch: epoch)
            } else { stage = .devices }
        } catch {
            guard generation == epoch else { return }
            stage = .devices
            fail(error, at: epoch)
        }
    }

    private func reset() {
        disconnect()
        devices = []
        account = nil
        token = ""
        stage = .login
    }
    func logout() async {
        let previous = token
        do { try storage.clear() } catch { warning = message(for: error); return }
        reset()
        guard !previous.isEmpty else { return }
        let epoch = generation
        do { try await transport.logout(previous) }
        catch {
            if generation == epoch && stage == .login && error as? ServiceIssue != ServiceIssue("expired") {
                warning = words("已从本机退出。网络恢复后，可在官网退出其他会话。",
                                "Signed out locally. You can also end other sessions on the website.")
            }
        }
    }
    func disconnect() {
        invalidate()
        host = nil
        current = nil
        threads = []
        lines = []
        drafts = [:]
        retries = [:]
        agentEnabled = false
        useAgent = false
        interaction = nil
        before = nil
        reading = false
        more = false
        stage = .devices
    }
    func findDevices() async {
        guard stage == .devices, !working else { return }
        working = true
        warning = nil
        let epoch = generation
        defer { if epoch == generation { working = false } }
        do {
            let result = try await transport.devices(token)
            if generation == epoch { devices = result }
        } catch { fail(error, at: epoch) }
    }
    private func exchange(_ request: CompanionRequest, with device: MobileDevice) async throws -> CompanionReply {
        guard let peer = device.peer else { throw ServiceIssue("unavailable") }
        guard let outgoing = try? peer.send(request) else { throw ServiceIssue("invalid_text") }
        let payload = try await transport.relay(outgoing.envelope, token: token)
        guard let reply = try? outgoing.exchange.openReply(payload) else { throw ServiceIssue("unavailable") }
        return reply
    }

    private func call(_ request: CompanionRequest) async throws -> CompanionReply {
        guard let host else { throw ServiceIssue("unavailable") }
        let epoch = generation
        let reply: CompanionReply
        do { reply = try await exchange(request, with: host) }
        catch let issue as ServiceIssue where issue.error == "unavailable" || issue.error == "offline" {
            guard generation == epoch else { throw CancellationError() }
            let fresh = try await transport.devices(token)
            guard generation == epoch else { throw CancellationError() }
            devices = fresh
            guard let updated = shareable.first(where: { $0.id == host.id }) else {
                disconnect()
                warning = message(for: issue)
                throw CancellationError()
            }
            guard updated.chat_public_key != host.chat_public_key else { throw issue }
            self.host = updated
            reply = try await exchange(request, with: updated)
        }
        if let code = reply.error { throw ServiceIssue(code) }
        return reply
    }

    private func open(_ device: MobileDevice, epoch: Int) async throws {
        let result = try await exchange(CompanionRequest(action: "list"), with: device)
        guard epoch == generation else { return }
        if let error = result.error { throw ServiceIssue(error) }
        guard let list = result.threads else { throw ServiceIssue("invalid_response") }
        host = device
        agentEnabled = result.agentEnabled == true
        threads = list
        more = result.more == true
        stage = .inbox
    }

    func connect(_ device: MobileDevice) async {
        guard stage == .devices, !working, shareable.contains(device) else { return }
        working = true
        warning = nil
        let epoch = generation
        defer { if epoch == generation { working = false } }
        do { try await open(device, epoch: epoch) }
        catch { fail(error, at: epoch) }
    }

    func select(_ thread: CompanionThread?) async {
        guard stage == .inbox, !sending else { return }
        invalidate()
        current = thread
        interaction = nil
        useAgent = retries[threadID].map { $0.action == "agent.send" } ?? (thread?.chat == false && agentEnabled)
        reading = true
        lines = []
        before = nil
        if thread != nil { await refresh() }
    }
    func showList() {
        guard !sending else { return }
        reading = false
    }
    func refresh(moreThreads: Bool = false) async {
        guard stage == .inbox, !sending, !refreshing else { return }
        let epoch = generation
        refreshing = true
        defer { if generation == epoch { refreshing = false } }
        do {
            let result = try await call(CompanionRequest(action: "list", offset: moreThreads ? threads.count : 0))
            guard epoch == generation else { return }
            guard let page = result.threads else { throw ServiceIssue("invalid_response") }
            agentEnabled = result.agentEnabled == true
            if !agentEnabled { interaction = nil; useAgent = false }
            let incoming = Set(page.map(\.id))
            if moreThreads {
                let existing = Set(threads.map(\.id))
                threads += page.filter { !existing.contains($0.id) }
                more = result.more == true
                return
            }
            var refreshed = page
            var hasMore = result.more == true
            if hasMore, threads.count > page.count {
                let previousHead = Set(threads.prefix(page.count).map(\.id))
                if previousHead == incoming {
                    // A title or busy indicator changed, but no row crossed
                    // the page boundary. Keep the previously loaded tail.
                    refreshed += threads.dropFirst(page.count)
                    hasMore = more
                } else {
                    // A desktop insertion, reorder or archive shifted offsets.
                    // Read the affected pages again so displaced rows do not
                    // vanish and removed rows are not appended from the cache.
                    let added = incoming.subtracting(threads.map(\.id)).count
                    let desired = threads.count + added
                    var seen = incoming
                    // Limit background work on very large lists. The rest
                    // can always be retrieved with More conversations.
                    for _ in 0..<3 {
                        guard hasMore, refreshed.count < desired else { break }
                        let next = try await call(CompanionRequest(action: "list", offset: refreshed.count))
                        guard generation == epoch else { return }
                        guard let rows = next.threads, !rows.isEmpty || next.more != true,
                              rows.allSatisfy({ seen.insert($0.id).inserted }) else {
                            throw ServiceIssue("changed")
                        }
                        refreshed += rows
                        hasMore = next.more == true
                    }
                }
            }
            if threads != refreshed { threads = refreshed }
            if more != hasMore { more = hasMore }
            if !retry, warning != nil { warning = nil }
            guard let selected = current else { return }
            if let updated = page.first(where: { $0.id == selected.id }), !lines.isEmpty,
               !updated.busy, !selected.busy, updated.waiting != true, selected.waiting != true, updated.revision == selected.revision {
                if updated != selected { current = updated }
                return
            }
            let reply = try await call(CompanionRequest(action: "read", session: selected.id))
            guard epoch == generation else { return }
            guard let info = reply.thread, info.id == selected.id, let messages = reply.messages else {
                throw ServiceIssue("invalid_response")
            }
            if agentEnabled && info.waiting == true {
                let details = try await call(CompanionRequest(action:"agent.inspect",session:selected.id))
                guard generation == epoch else { return }
                if interaction?.id != details.interaction?.id { jump += 1 }
                interaction = details.interaction
            } else { interaction = nil }
            // Reading a thread outside the first page still needs a visibility
            // check. An unchanged revision must not discard loaded older pages.
            if !lines.isEmpty, info.revision == selected.revision, !info.busy, !selected.busy {
                if info != selected { current = info }
                return
            }
            let shouldJump = lines.isEmpty || lines.last?.id != messages.last?.id || selected.busy && !info.busy
            current = info
            lines = messages
            before = reply.before
            if shouldJump { jump += 1 }
        } catch { fail(error, at: epoch) }
    }
    func earlier() async {
        guard !refreshing, !sending, let current, let cursor = before else { return }
        let epoch = generation
        refreshing = true
        defer { if generation == epoch { refreshing = false } }
        do {
            let result = try await call(CompanionRequest(action: "read", session: current.id,
                                                       revision: current.revision, before: cursor))
            guard epoch == generation else { return }
            guard result.thread?.revision == current.revision, var older = result.messages else {
                throw ServiceIssue("changed")
            }
            if let last = older.last, last.id == lines.first?.id {
                lines[0].text = last.text + lines[0].text
                older.removeLast()
            }
            lines = older + lines
            before = result.before
            warning = nil
        } catch { fail(error, at: epoch) }
    }

    func respond(_ action: String, id: String, answers: [String:String]? = nil) async {
        guard stage == .inbox, agentEnabled, !sending, let current,
              action == "stop" ? current.turnID == id : interaction?.id == id else { return }
        invalidate()
        let epoch = generation
        sending = true
        do {
            _ = try await call(CompanionRequest(action:"agent." + action, session:current.id, requestID:id, answers:answers))
            guard epoch == generation else { return }
            interaction = nil
            sending = false
            await refresh()
        } catch {
            guard epoch == generation else { return }
            sending = false
            fail(error, at:epoch)
        }
    }

    func send() async {
        guard canSend else { return }
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard text.utf8.count <= 16_384 else { warning = message(for: ServiceIssue("invalid_text")); return }
        invalidate()
        let epoch = generation
        sending = true
        let identifier = retries[threadID]?.id ?? UUID().uuidString.lowercased()
        let action = retries[threadID]?.action ?? (agentMode ? "agent.send" : current?.chat == false ? "continue" : "send")
        retries[threadID] = (identifier, text, action)
        let request = CompanionRequest(action: action,
                                       session: current?.id, revision: current?.revision,
                                       text: text, messageID: identifier)
        defer { if epoch == generation { sending = false } }
        do {
            let reply = try await call(request)
            guard epoch == generation else { return }
            guard let next = reply.thread, next.chat == (action != "agent.send") else { throw ServiceIssue("invalid_response") }
            drafts[threadID] = nil
            retries[threadID] = nil
            threads.removeAll { $0.id == next.id }
            threads.insert(next, at: 0)
            sending = false
            await select(next)
        } catch { fail(error, at: epoch) }
    }
}
