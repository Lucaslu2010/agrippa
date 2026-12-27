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
    let user = MobileAccount(id: "example", username: "studio")
    private let multiDevice: Bool

    init(multiDevice: Bool = false) { self.multiDevice = multiDevice }
    private var desktopName = "Studio"
    private var desktopRemoved = false
    private var hostKey: CompanionHostKey? = CompanionHostKey(deviceID: "desktop")
    var device: MobileDevice {
        MobileDevice(id: "desktop", name: desktopName, online: true,
                     chat_available: hostKey != nil, chat_public_key: hostKey?.publicKey)
    }
    func setSharing(_ enabled: Bool) { hostKey = enabled ? CompanionHostKey(deviceID: "desktop") : nil }
    private var otherDevices: [MobileDevice] = []
    func addDevice(_ device: MobileDevice) { otherDevices.append(device) }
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
    private static var nowMs: Int64 { Int64(Date().timeIntervalSince1970 * 1000) }
    var history = [
        CompanionLine(id: "a", role: "user", text: "周五只有 15 分钟，演示怎么安排？", state: "complete",
                      timestampMs: PreviewDesktop.nowMs - 120_000),
        CompanionLine(id: "b", role: "assistant", text: "先让大家看到成品。\n\n00–02   从用户的问题讲起\n02–10   演示一次完整操作\n10–15   提问和下一步", state: "complete",
                      timestampMs: PreviewDesktop.nowMs - 60_000)
    ]
    private var agentEnabled = false
    func setAgentAccess(_ value: Bool) { agentEnabled = value }
    private var pending: CompanionInteraction?
    func present(_ item: CompanionInteraction?) {
        if item != nil { agentEnabled = true }
        pending = item
        existing[0].waiting = item != nil
    }
    func dropReply() { lostReply = true }
    func expire() { invalidated = true }
    func slowRead() { readDelay = 120_000_000 }
    func login(username: String, password: String) throws -> MobileSession {
        guard username == "studio", password == "example" else { throw ServiceIssue("credentials") }
        if multiDevice && peer == nil {
            addPeer(PreviewDesktop())
            addDevice(MobileDevice(id: "offline", name: "Offline", online: false, chat_available: false,
                                   chat_public_key: nil, platform: "Linux", last_seen_ms: Self.nowMs - 1_000_000))
            savedSettings = CompanionSettings(revision: "initial", values: [
                "singleModel":"demo/a", "commandReviewerModel":"demo/b", "autoMode":"false",
                "notifications":"true", "effort":"default", "watches":"[]"
            ], models: ["demo/a":"Terminal", "demo/b":"Reviewer"],
                editable: ["singleModel", "commandReviewerModel", "autoMode", "notifications", "effort", "watches"],
                efforts: ["low", "high"])
            alertList = [MobileNotice(notice_id: "example", issue_id: "ci", origin_device_id: "other",
                origin_name: "Studio", device_code: "OTHE", executor_device_id: "desktop", logical_session_id: "task",
                epoch: 2, status: "open", seq: 1, created_at_ms: Self.nowMs, updated_at_ms: Self.nowMs,
                read_at_ms: 0, online: true)]
        }
        return MobileSession(account: user, token: "test-only")
    }
    func account(_ token: String) throws -> MobileAccount {
        guard !invalidated else { throw ServiceIssue("expired") }
        return user
    }
    func logout(_ token: String) { didLogout = true; pushRegistration = nil }
    private var peer: PreviewDesktop?
    private var secondaryKey: CompanionHostKey?
    private var savedSettings: CompanionSettings?
    private var operations: [String:CompanionSettings] = [:]
    private var lostSave = false
    private(set) var writes = 0
    private(set) var alertList: [MobileNotice] = []
    private(set) var pushRegistration: PushRegistration?
    func setNotices(_ list: [MobileNotice]) { alertList = list }
    func dropSettingsReceipt() { lostSave = true }
    func configure(_ settings: CompanionSettings?) { savedSettings = settings }
    func addPeer(_ desktop: PreviewDesktop) {
        let key = CompanionHostKey(deviceID: "other")
        peer = desktop
        secondaryKey = key
        otherDevices.append(MobileDevice(id: "other", name: desktopName, online: true,
            chat_available: true, chat_public_key: key.publicKey, platform: "macOS"))
    }
    func devices(_ token: String) -> [MobileDevice] { (desktopRemoved ? [] : [device]) + otherDevices }
    func renameDevice(_ id: String, name: String, token: String) throws {
        if id == device.id { desktopName = name }
        else if let index = otherDevices.firstIndex(where: { $0.id == id }) { otherDevices[index].name = name }
        else { throw ServiceIssue("unavailable") }
    }
    func removeDevice(_ id: String, token: String) {
        if id == device.id { desktopRemoved = true; hostKey = nil }
        else { otherDevices.removeAll { $0.id == id } }
    }
    func notices(cursor: Int64, token: String) -> NoticePage {
        NoticePage(notices: alertList, cursor: Int64(alertList.count), more: false)
    }
    func notice(_ id: String, token: String) throws -> MobileNotice {
        guard let item = alertList.first(where: { $0.id == id }) else { throw ServiceIssue("unavailable") }
        return item
    }
    func readNotice(_ notice: MobileNotice, action: NoticeAction?, token: String) throws {
        guard let index = alertList.firstIndex(where: { $0.id == notice.id && $0.seq == notice.seq }) else {
            throw ServiceIssue("changed")
        }
        alertList[index].read_at_ms = Self.nowMs
        if action == .snooze { alertList[index].snoozed_until_ms = Self.nowMs + 3_600_000 }
        if action == .ignore { alertList[index].ignored = true }
    }
    func updatePush(_ id: String, registration: PushRegistration?, token: String) { pushRegistration = registration }
    func relay(_ envelope: CompanionEnvelope, token: String) async throws -> String {
        guard !invalidated else { throw ServiceIssue("expired") }
        if let peer, let secondaryKey, envelope.device_id == secondaryKey.deviceID,
           otherDevices.contains(where: { $0.id == envelope.device_id }) {
            let (request, exchange) = try secondaryKey.receive(envelope.payload, id: envelope.request_id)
            return try await peer.respond(request, exchange: exchange)
        }
        guard envelope.device_id == device.id, let hostKey,
              let (request, exchange) = try? hostKey.receive(envelope.payload, id: envelope.request_id)
        else { throw ServiceIssue("unavailable") }
        return try await respond(request, exchange: exchange)
    }
    private func respond(_ request: CompanionRequest, exchange: CompanionExchange) async throws -> String {
        let response: CompanionReply
        switch request.action {
        case "list":
            let start = max(0, request.offset ?? 0)
            let page = Array(existing.dropFirst(start).prefix(pageSize))
            var caps = ["notice.open"]
            if savedSettings != nil { caps += ["settings.read","settings.patch"] }
            response = CompanionReply(threads: page, more: start + page.count < existing.count,
                                      agentEnabled: agentEnabled, capabilities: caps)
        case "notice.open":
            guard request.noticeID != nil, request.issueID != nil else { throw ServiceIssue("unavailable") }
            existing[0].noticeID = request.noticeID
            response = CompanionReply(thread: existing[0])
        case "settings.read":
            response = CompanionReply(settings: savedSettings)
        case "settings.patch":
            guard let settings = savedSettings, let operation = request.operationID, let changes = request.changes,
                  request.expectedRevision == settings.revision else { throw ServiceIssue("conflict") }
            writes += 1
            let next = CompanionSettings(revision: "updated", values: settings.values.merging(changes) { _, new in new },
                                         models: settings.models, editable: settings.editable)
            operations[operation] = next
            savedSettings = next
            if lostSave { lostSave = false; throw ServiceIssue("offline") }
            response = CompanionReply(settings: next)
        case "settings.result":
            response = CompanionReply(settings: operations[request.operationID ?? ""])
        case "agent.inspect":
            response = CompanionReply(interaction: pending)
        case "agent.answer", "agent.deny":
            guard let pending, request.session == existing[0].id, request.requestID == pending.id,
                  pending.kind == "approval" ? request.action == "agent.deny" : request.answers?["q0"] == "Here"
            else { throw ServiceIssue("changed") }
            present(nil)
            response = CompanionReply(thread:existing[0])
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
                history.append(CompanionLine(id: message, role: "user", text: text, state: "complete", timestampMs: Self.nowMs))
                history.append(CompanionLine(id: message + "-a", role: "assistant",
                    text: "开场先说清楚今天要解决的一个问题，再直接展示操作。", state: "complete", timestampMs: Self.nowMs))
                let next = CompanionThread(id: "chat", title: text, chat: true, busy: false, revision: String(history.count))
                existing.removeAll { $0.id == next.id }
                existing.insert(next, at: 0)
            }
            if lostReply { lostReply = false; throw ServiceIssue("offline") }
            response = CompanionReply(thread: existing[0])
        default: throw ServiceIssue("unavailable")
        }
        return try exchange.sealReply(response)
    }
}
#endif
