#if DEBUG
import Foundation

// In-memory XCUITest peer. It never touches the real account service or Keychain.
final class PreviewStorage: SessionStorage {
    private var saved: String?
    func read() throws -> String? { saved }
    func save(_ token: String) throws { saved = token }
    func clear() throws { saved = nil }
}

actor PreviewDesktop: MobileTransport {
    static let code = "0001-0203-0405-0607-0809-0A0B-0C0D-0E0F-1011-1213-1415-1617-1819-1A1B-1C1D-1E1F"
    let user = MobileAccount(id: "example", username: "studio")
    let device = MobileDevice(id: "desktop", name: "Studio", online: true, chat_available: true)
    var didLogout = false
    var lostReply = false
    var invalidated = false
    var repeatedIDs: [String] = []
    var readDelay: UInt64 = 0
    private var pageSize = 20
    func useSmallPages() { pageSize = 1 }
    func openDesktopConversation() {
        existing.insert(CompanionThread(id: "new", title: "排练", chat: false, busy: false, revision: "3"), at: 0)
    }
    func removeFirstConversation() { existing.removeFirst() }
    var existing = [
        CompanionThread(id: "demo", title: "周五的产品演示", chat: false, busy: false, revision: "1"),
        CompanionThread(id: "notes", title: "访谈记录整理", chat: true, busy: false, revision: "2")
    ]
    var history = [
        CompanionLine(id: "a", role: "user", text: "周五只有 15 分钟，演示怎么安排？", state: "complete"),
        CompanionLine(id: "b", role: "assistant", text: "先让大家看到成品。\n\n00–02   从用户的问题讲起\n02–10   演示一次完整操作\n10–15   提问和下一步", state: "complete")
    ]
    func dropReply() { lostReply = true }
    func expire() { invalidated = true }
    func slowRead() { readDelay = 120_000_000 }
    func login(username: String, password: String) throws -> MobileSession {
        guard username == "studio", password == "example" else { throw ServiceIssue("credentials") }
        return MobileSession(account: user, token: "test-only")
    }
    func account(_ token: String) throws -> MobileAccount {
        guard !invalidated else { throw ServiceIssue("expired") }
        return user
    }
    func logout(_ token: String) { didLogout = true }
    func devices(_ token: String) -> [MobileDevice] { [device] }
    func relay(_ envelope: CompanionEnvelope, token: String) async throws -> String {
        guard !invalidated else { throw ServiceIssue("expired") }
        let cipher = try CompanionCipher(deviceID: device.id, code: Self.code)
        let id = envelope.request_id
        guard let request = try? cipher.open(CompanionRequest.self, from: envelope.payload, id: id, reply: false) else {
            throw ServiceIssue("pairing_required")
        }
        let response: CompanionReply
        switch request.action {
        case "list":
            let start = max(0, request.offset ?? 0)
            let page = Array(existing.dropFirst(start).prefix(pageSize))
            response = CompanionReply(threads: page, more: start + page.count < existing.count)
        case "read":
            if readDelay > 0 { try await Task.sleep(nanoseconds: readDelay) }
            let match = existing.first { $0.id == request.session }
            if request.before != nil {
                response = CompanionReply(thread: match, messages: [
                    CompanionLine(id: "first", role: "user", text: "Earlier", state: "complete"),
                    CompanionLine(id: "a", role: "user", text: "Part 1 · ", state: "complete")])
            } else {
                let items = match?.id == "demo" ? Array(history.prefix(2)) : history
                response = CompanionReply(thread: match, messages: items, before: match?.id == "notes" ? "1:0" : nil)
            }
        case "send", "continue":
            guard let message = request.messageID, let text = request.text else { throw ServiceIssue("invalid_text") }
            repeatedIDs.append(message)
            if !history.contains(where: { $0.id == message }) {
                history.append(CompanionLine(id: message, role: "user", text: text, state: "complete"))
                history.append(CompanionLine(id: message + "-a", role: "assistant",
                    text: "开场先说清楚今天要解决的一个问题，再直接展示操作。", state: "complete"))
                let next = CompanionThread(id: "chat", title: text, chat: true, busy: false, revision: String(history.count))
                existing.removeAll { $0.id == next.id }
                existing.insert(next, at: 0)
            }
            if lostReply { lostReply = false; throw ServiceIssue("offline") }
            response = CompanionReply(thread: existing[0])
        default: throw ServiceIssue("unavailable")
        }
        return try cipher.seal(response, id: id, reply: true)
    }
}
#endif
