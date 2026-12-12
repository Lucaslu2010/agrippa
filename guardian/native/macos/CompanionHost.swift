import Foundation

/// One interactive pairing. Never put the key or code in WebKit state,
/// preferences, the transcript, or a URL.
final class CompanionHost {
    private var cipher: CompanionCipher?
    private var expires = Date.distantPast
    private var seen: [String: Date] = [:]
    var active: Bool { cipher != nil && expires > Date() }
    var pairingCode: String? { active ? cipher?.pairingCode : nil }

    func enable(deviceID: String) {
        cipher = CompanionCipher(deviceID: deviceID)
        seen.removeAll()
        expires = Date().addingTimeInterval(8 * 3600)
    }

    func disable() {
        cipher = nil
        expires = .distantPast
        seen.removeAll()
    }

    func receive(deviceID: String, id: String, payload: String,
                 perform: (CompanionRequest) -> CompanionReply) -> String {
        guard active, let cipher, cipher.deviceID == deviceID,
              let request = try? cipher.open(CompanionRequest.self, from: payload, id: id, reply: false) else { return "" }
        let now = Date()
        seen = seen.filter { $0.value > now }
        guard seen[id] == nil, seen.count < 2048 else { return "" }
        let result: CompanionReply
        if abs(now.timeIntervalSince1970 - Double(request.issued) / 1000) > 120 {
            result = CompanionReply(error: "clock")
        } else {
            seen[id] = now.addingTimeInterval(245)
            result = perform(request)
        }
        return (try? cipher.seal(result, id: id, reply: true)) ?? ""
    }
}

enum CompanionTranscript {
    static func thread(_ session: Session, busy: Bool) -> CompanionThread {
        let title = String(decoding: session.title.utf8.prefix(256), as: UTF8.self)
        return CompanionThread(id: session.id, title: title, chat: session.textOnly == true,
                               busy: busy, revision: session.transcriptRevision)
    }

    static func visible(_ store: DesktopStore, owner: String) -> [Session] {
        store.sessions.filter {
            !$0.archived && $0.repairTicketID == nil && $0.effectiveRuntimeOwner == owner &&
            $0.displayMessages.contains(where: { $0.role == "user" || $0.role == "assistant" })
        }
    }

    static func page(_ store: DesktopStore, owner: String, request: CompanionRequest,
                     busy: (String) -> Bool) -> CompanionReply {
        let allowed = visible(store, owner: owner)
        if request.action == "list" {
            let start = request.offset ?? 0
            guard start >= 0 && start <= allowed.count else { return CompanionReply(error: "changed") }
            let items = allowed.dropFirst(start).prefix(20).map { thread($0, busy: busy($0.id)) }
            return CompanionReply(threads: items, more: start + items.count < allowed.count)
        }
        guard request.action == "read", let session = allowed.first(where: { $0.id == request.session }) else {
            return CompanionReply(error: "unavailable")
        }
        let info = thread(session, busy: busy(session.id))
        let rows = session.displayMessages.filter { $0.role == "user" || $0.role == "assistant" }
        var index = rows.count - 1
        var end: Int?
        if let cursor = request.before {
            let parts = cursor.components(separatedBy: ":")
            guard request.revision == info.revision, parts.count == 2,
                  let position = Int(parts[0]), rows.indices.contains(position),
                  let limit = Int(parts[1]), limit >= 0, limit <= rows[position].text.utf8.count else {
                return CompanionReply(error: "changed")
            }
            index = position
            end = limit
        }
        // Page backwards by encoded size, splitting oversized UTF-8 messages
        // on scalar boundaries. The client joins adjacent pieces by stable ID.
        var lines: [CompanionLine] = []
        var bytes = 0
        var before: String?
        while index >= 0 {
            let row = rows[index]
            let data = Data(row.text.utf8)
            let limit = end ?? data.count
            guard limit == data.count || (data[limit] & 0xc0) != 0x80 else {
                return CompanionReply(error: "changed")
            }
            var line = CompanionLine(id: row.id, role: row.role,
                                     text: String(decoding: data.prefix(limit), as: UTF8.self),
                                     state: row.completion.rawValue)
            let size = (try? JSONEncoder().encode(line).count) ?? Int.max
            if size > 38_000 - bytes || lines.count == 60 {
                if lines.isEmpty {
                    // 6 bytes is the largest JSON escape for a single ASCII byte.
                    var begin = max(0, limit - 6000)
                    while begin < limit && (data[begin] & 0xc0) == 0x80 { begin += 1 }
                    line.text = String(decoding: data[begin..<limit], as: UTF8.self)
                    lines.append(line)
                    before = "\(index):\(begin)"
                } else {
                    before = "\(index):\(limit)"
                }
                break
            }
            bytes += size + 1
            lines.append(line)
            index -= 1
            end = nil
        }
        return CompanionReply(thread: info, messages: lines.reversed(), before: before)
    }

    private static func excerpt(_ row: ChatMessage, limit: Int) -> ChatMessage {
        let bytes = row.text.utf8
        guard bytes.count > limit else { return row }
        var shortened = row
        let part = limit / 2 - 48
        shortened.text = String(decoding: bytes.prefix(part), as: UTF8.self) + "\n[… excerpt …]\n" +
            String(decoding: bytes.suffix(part), as: UTF8.self)
        return shortened
    }

    /// Use only recent complete user/assistant pairs, never a
    /// canonical agent prefix, tool output, system message or failed attempt.
    static func history(_ session: Session) -> [ChatMessage] {
        let rows = session.displayMessages
        var result: [ChatMessage] = []
        var bytes = 0
        for index in rows.indices.reversed() where index > 0 {
            let answer = rows[index], question = rows[index - 1]
            guard question.role == "user", answer.role == "assistant",
                  question.completion == .complete, answer.completion == .complete,
                  !question.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  !answer.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }
            bytes += answer.text.utf8.count + question.text.utf8.count
            if bytes > 110_000 || result.count >= 40 {
                if result.isEmpty {
                    let prompt = excerpt(question, limit: 40_000)
                    result = [excerpt(answer, limit: 110_000 - prompt.text.utf8.count), prompt]
                }
                break
            }
            result.append(answer)
            result.append(question)
        }
        return result.reversed()
    }

    static func prepare(_ request: CompanionRequest, store: DesktopStore, owner: String,
                        busy: (String) -> Bool) -> (CompanionReply, Session?) {
        guard let text = request.text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty,
              text.utf8.count <= 16_384, let messageID = request.messageID, UUID(uuidString: messageID) != nil else {
            return (CompanionReply(error: "invalid_text"), nil)
        }
        let id = "paired-" + messageID.lowercased()
        if let match = store.sessions.first(where: { $0.effectiveRuntimeOwner == owner && $0.textOnly == true &&
            $0.messages.contains(where: { $0.id == id }) }) {
            guard !match.archived, match.messages.contains(where: { $0.id == id && $0.text == text }) else {
                return (CompanionReply(error: "changed"), nil)
            }
            return (CompanionReply(thread: thread(match, busy: busy(match.id))), nil)
        }
        var chat = Session(id: UUID().uuidString, title: String(text.prefix(40)), pinned: false,
                           archived: false, messages: [], runtimeOwner: owner)
        chat.textOnly = true
        if let sourceID = request.session {
            guard let source = visible(store, owner: owner).first(where: { $0.id == sourceID }),
                  source.transcriptRevision == request.revision else { return (CompanionReply(error: "changed"), nil) }
            guard !busy(sourceID) else { return (CompanionReply(error: "busy"), nil) }
            if source.textOnly == true && request.action == "send" {
                chat = source
            } else if source.textOnly != true && request.action == "continue" {
                chat.messages = history(source).map { ChatMessage(role: $0.role, text: $0.text) }
            } else { return (CompanionReply(error: "read_only"), nil) }
        } else if request.action != "send" { return (CompanionReply(error: "unavailable"), nil) }
        chat.messages.append(ChatMessage(id: id, role: "user", text: text))
        return (CompanionReply(thread: thread(chat, busy: true)), chat)
    }
}
