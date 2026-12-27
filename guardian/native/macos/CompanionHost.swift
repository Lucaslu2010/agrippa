import CryptoKit
import Foundation

final class CompanionHost {
    private let key: CompanionHostKey
    var publicKey: String { key.publicKey }
    private var seen: [String: Date] = [:]

    init(deviceID: String) { key = CompanionHostKey(deviceID: deviceID) }

    func receive(deviceID: String, id: String, payload: String,
                 perform: (CompanionRequest) -> CompanionReply) -> String {
        guard key.deviceID == deviceID, let (request, exchange) = try? key.receive(payload, id: id) else { return "" }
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
        return (try? exchange.sealReply(result)) ?? ""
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
                                     state: row.completion.rawValue, timestampMs: row.timestampMs)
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
        guard request.action == "send" || request.action == "continue" else {
            return (CompanionReply(error: "unavailable"), nil)
        }
        let receiptSuffix = "-" + messageID.lowercased()
        let id = "companion" + receiptSuffix
        func matchesReceipt(_ row: ChatMessage) -> Bool {
            row.role == "user" && row.id.hasSuffix(receiptSuffix)
        }
        if let match = store.sessions.first(where: { $0.effectiveRuntimeOwner == owner && $0.textOnly == true &&
            $0.messages.contains(where: matchesReceipt) }) {
            guard !match.archived, match.messages.contains(where: { matchesReceipt($0) && $0.text == text }) else {
                return (CompanionReply(error: "changed"), nil)
            }
            return (CompanionReply(thread: thread(match, busy: busy(match.id))), nil)
        }
        var chat = Session(id: UUID().uuidString, title: "Untitled", pinned: false,
                           archived: false, messages: [], runtimeOwner: owner)
        chat.textOnly = true
        if let sourceID = request.session {
            guard let source = visible(store, owner: owner).first(where: { $0.id == sourceID }),
                  source.transcriptRevision == request.revision else { return (CompanionReply(error: "changed"), nil) }
            guard !busy(sourceID) else { return (CompanionReply(error: "busy"), nil) }
            if source.textOnly == true && request.action == "send" {
                chat = source
            } else if source.textOnly != true && request.action == "continue" {
                chat.messages = history(source).map { ChatMessage(role: $0.role, text: $0.text, timestampMs: $0.timestampMs) }
            } else { return (CompanionReply(error: "read_only"), nil) }
        } else if request.action != "send" { return (CompanionReply(error: "unavailable"), nil) }
        chat.messages.append(ChatMessage.authoredUser(id: id, text: text))
        chat.fillDefaultTitle()
        return (CompanionReply(thread: thread(chat, busy: true)), chat)
    }
}

/// Runs on the host's main queue, using only the current owner's profile.
/// No routes, environment variables or provider credentials go over the wire.
enum CompanionManagement {
    private static func bytes(_ value: Any) -> Data {
        (try? JSONSerialization.data(withJSONObject:value, options:[.sortedKeys,.withoutEscapingSlashes])) ?? Data()
    }
    private static func digest(_ value: Any) -> String {
        SHA256.hash(data:bytes(value)).map { String(format:"%02x", $0) }.joined()
    }
    private static func model(_ key: String, store: DesktopStore, effort: String) -> Bool {
        guard let slash = key.firstIndex(of:"/"),
              let provider = store.providers.first(where: { !$0.paused && $0.id == key[..<slash] }) else { return false }
        let name = String(key[key.index(after:slash)...])
        return provider.models.contains(name) && (effort == "default" || provider.supportsEffort(effort, for:name))
    }
    private static let fields: Set<String> = ["id","name","source","interval","prompt","model","effort",
        "enabled","field","budget","contains","deadline","timezone","workspace"]

    static func replace(_ watches: [HeartbeatProfile.Watch], owner: String, store: inout DesktopStore, remote: Bool) -> Bool {
        guard watches.count <= 32, bytes(watches).count <= 24000 else { return false }
        var profile = store.heartbeats[owner] ?? HeartbeatProfile()
        var states = [String:Data]()
        var seen = Set<UUID>()
        for watch in watches {
            guard watch.allSatisfy({ fields.contains($0.key) && $0.value.count <= 2048 }),
                  let id = watch["id"], let uuid = UUID(uuidString:id), seen.insert(uuid).inserted,
                  let name = watch["name"], !name.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty, name.count <= 100,
                  let source = watch["source"], let enabled = watch["enabled"], ["true","false"].contains(enabled),
                  let key = watch["model"], watch["prompt"] != nil,
                  let interval = watch["interval"],
                  interval.range(of:#"^(?:[1-9][0-9]{0,4}[mhd]|(?:[01][0-9]|2[0-3]):[0-5][0-9])$"#, options:.regularExpression) != nil
            else { return false }
            let previous = profile.watches.first { $0["id"] == id }
            if source.hasPrefix("https://") {
                guard let url = URLComponents(string:source), url.host?.isEmpty == false,
                      url.user == nil, url.password == nil, url.fragment == nil, url.port == nil || url.port == 443 else { return false }
            } else {
                guard source.hasPrefix("/") else { return false }
                if remote {
                    // A management grant does not authorize resampling a
                    // different local file or changing what goes to a model.
                    guard let previous else { return false }
                    let editable: Set<String> = ["name","interval","timezone","enabled"]
                    guard watch.filter({ !editable.contains($0.key) }) == previous.filter({ !editable.contains($0.key) }) else { return false }
                }
            }
            if let path = watch["workspace"], !path.isEmpty {
                guard path.hasPrefix("/"), !remote || previous?["workspace"] == path else { return false }
            }
            if let value = watch["budget"], !value.isEmpty {
                guard let n = Int(value), (1...288).contains(n) else { return false }
            }
            if let zone = watch["timezone"], !zone.isEmpty, TimeZone(identifier:zone) == nil { return false }
            if let deadline = watch["deadline"], !deadline.isEmpty {
                let format = ISO8601DateFormatter()
                if format.date(from:deadline) == nil {
                    format.formatOptions.insert(.withFractionalSeconds)
                    guard format.date(from:deadline) != nil else { return false }
                }
            }
            if !key.isEmpty && enabled == "true" && !model(key, store:store, effort:watch["effort"] ?? "default") { return false }
            if previous == watch { states[id] = profile.states[id] }
            else if previous?["source"] == source {
                var state = profile.state(id)
                state["next"] = 0
                state.removeValue(forKey:"digest")
                states[id] = bytes(state)
            }
        }
        // The in-flight prepare cannot resume on another configuration.
        // Keep an audit status even after removal, without resurrecting the watch.
        for (id, issue) in profile.issues where issue.status == "running" {
            if let old = profile.watches.first(where:{ $0["id"] == issue.watchID }), !watches.contains(old) {
                profile.issues[id]?.status = "blocked"
                profile.issues[id]?.seq += 1
                if let data = states[issue.watchID], var state = try? JSONSerialization.jsonObject(with:data) as? [String:Any],
                   state["issueID"] as? String == id {
                    state["status"] = "blocked"
                    state["seq"] = issue.seq + 1
                    state["error"] = "repair_unconfirmed"
                    states[issue.watchID] = bytes(state)
                }
            }
        }
        profile.repairs = profile.repairs.filter { id, _ in
            guard let original = profile.watches.first(where:{ $0["id"] == id }) else { return false }
            return watches.contains(original)
        }
        profile.states = states
        profile.watches = watches
        profile.generation = UUID().uuidString
        store.heartbeats[owner] = profile
        return true
    }

    private static func snapshot(_ store: DesktopStore, _ owner: String, _ profile: HeartbeatProfile) -> CompanionSettings {
        let p = store.preferences
        var models = [String:String]()
        let single = p.singleModelMode ? (p.singleModel ?? "") : ""
        let current = single.isEmpty ? store.modelHierarchy.first : single
        var efforts = [String]()
        for provider in store.providers where !provider.paused {
            for name in provider.models {
                let key = provider.id + "/" + name
                models[key] = provider.title + " / " + name
                if key == current {
                    efforts = ["none","minimal","low","medium","high","xhigh","max"].filter { provider.supportsEffort($0, for:name) }
                }
            }
        }
        var values = ["singleModel":single, "effort":p.modelEfforts[single] ?? "default",
                      "notifications":String(p.notifications), "watches":String(decoding:bytes(profile.watches), as:UTF8.self)]
        if profile.approval {
            values["autoMode"] = String(p.autoMode)
            values["commandReviewerModel"] = p.approvalReviewerHierarchy.first ?? ""
        }
        let rev = digest([owner, profile.generation, models, values, efforts, store.modelHierarchy, p.approvalReviewerHierarchy] as [Any])
        return CompanionSettings(revision:rev, values:values, models:models, editable:values.keys.sorted(), efforts:efforts)
    }

    static func handle(_ request: CompanionRequest, owner: String, store: DesktopStore, busy: Bool,
                       save: (DesktopStore, Bool) -> Bool) -> CompanionReply {
        let forbidden = CompanionReply(error:"forbidden")
        let invalid = CompanionReply(error:"invalid_settings")
        guard let profile = store.heartbeats[owner], profile.management else { return forbidden }
        let current = snapshot(store, owner, profile)
        func response(_ settings: CompanionSettings) -> CompanionReply {
            guard let size = try? JSONEncoder().encode(settings).count, size < 45_900 else { return CompanionReply(error:"desktop_required") }
            return CompanionReply(settings:settings)
        }
        if request.action == "settings.read" { return response(current) }
        guard let op = request.operationID?.lowercased(), UUID(uuidString:op) != nil else { return invalid }
        let receipt = profile.receipts.first { $0.id == op }
        if request.action == "settings.result" { return receipt != nil ? response(current) : CompanionReply(error:"unknown") }
        guard request.action == "settings.patch", let changes = request.changes, !changes.isEmpty,
              changes.keys.allSatisfy(current.editable.contains), let expected = request.expectedRevision else { return forbidden }
        let fingerprint = digest([expected, changes] as [Any])
        if let receipt { return receipt.fingerprint == fingerprint ? response(current) : CompanionReply(error:"conflict") }
        guard expected == current.revision else { return CompanionReply(error:"conflict", settings:current) }
        let restart = changes.keys.contains { !["watches","notifications"].contains($0) }
        guard !restart || !busy else { return CompanionReply(error:"changed") }
        var candidate = store
        if let key = changes["singleModel"] {
            guard current.models[key] != nil else { return invalid }
            candidate.preferences.singleModel = key
            candidate.preferences.singleModelMode = true
        }
        if let effort = changes["effort"] {
            guard candidate.preferences.singleModelMode, let key = candidate.preferences.singleModel,
                  model(key, store:candidate, effort:effort) else { return invalid }
            candidate.preferences.modelEfforts[key] = effort == "default" ? nil : effort
        }
        for key in ["autoMode","notifications"] {
            guard let raw = changes[key] else { continue }
            guard let value = Bool(raw) else { return invalid }
            if key == "autoMode" { candidate.preferences.autoMode = value }
            else { candidate.preferences.notifications = value }
        }
        if let key = changes["commandReviewerModel"] {
            guard key.isEmpty || current.models[key] != nil else { return invalid }
            candidate.preferences.commandReviewerModel = key.isEmpty ? nil : key
            candidate.preferences.approvalReviewerHierarchy = key.isEmpty ? [] : [key]
        }
        if let raw = changes["watches"] {
            guard let rows = try? JSONDecoder().decode([HeartbeatProfile.Watch].self, from:Data(raw.utf8)),
                  replace(rows, owner:owner, store:&candidate, remote:true) else { return invalid }
        }
        var next = candidate.heartbeats[owner] ?? profile
        next.receipts = Array(profile.receipts.suffix(63)) + [.init(id:op, fingerprint:fingerprint)]
        next.generation = UUID().uuidString
        candidate.heartbeats[owner] = next
        let reply = response(snapshot(candidate, owner, next))
        guard reply.error == nil else { return reply }
        return save(candidate, restart) ? reply : CompanionReply(error:"storage")
    }
}
