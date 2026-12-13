import Foundation

@main
struct CompanionTests {
    static func main() throws {
        let device = UUID().uuidString.lowercased()
        let host = CompanionHost()
        host.enable(deviceID: device)
        let code = host.pairingCode!
        let groups = code.components(separatedBy: "-")
        precondition(groups.count == 16 && groups.allSatisfy { $0.utf8.count == 4 })
        let client = try CompanionCipher(deviceID: device, code: groups.joined(separator: " -\n").lowercased())
        for invalid in [String(repeating: "a", count: 32), String(repeating: "g", count: 64), code + "0"] {
            precondition((try? CompanionCipher(deviceID: device, code: invalid)) == nil)
        }
        let request = CompanionRequest(action: "list")
        let envelope = try client.envelope(request)
        let id = envelope.request_id
        var count = 0
        func respond(_ req: CompanionRequest) -> CompanionReply {
            precondition(req.action == request.action)
            count += 1
            return CompanionReply(threads: [], more: false)
        }
        let payload = host.receive(deviceID: device, id: id, payload: envelope.payload, perform: respond)
        let reply = try client.open(CompanionReply.self, from: payload, id: id, reply: true)
        precondition(reply.threads?.isEmpty == true && count == 1)
        precondition(host.receive(deviceID: device, id: id, payload: envelope.payload, perform: respond).isEmpty)
        precondition(host.receive(deviceID: device, id: UUID().uuidString, payload: envelope.payload, perform: respond).isEmpty)
        precondition((try? client.open(CompanionRequest.self, from: envelope.payload, id: id, reply: true)) == nil)
        let stale = try client.envelope(CompanionRequest(action: "list", issued: 0))
        let rejection = host.receive(deviceID: device, id: stale.request_id, payload: stale.payload, perform: respond)
        let reason = try client.open(CompanionReply.self, from: rejection, id: stale.request_id, reply: true)
        precondition(reason.error == "clock" && count == 1)
        host.disable()
        let next = try client.envelope(request)
        precondition(host.receive(deviceID: device, id: next.request_id, payload: next.payload, perform: respond).isEmpty)
        host.enable(deviceID: device)
        precondition(host.pairingCode != code)
        precondition(host.receive(deviceID: device, id: next.request_id, payload: next.payload, perform: respond).isEmpty)

        var store = DesktopStore.defaultValue
        let owner = "example|user"
        let longAnswer = String(repeating: "答🔏e\u{0301}\"/\n", count: 9000)
        let rows = [ChatMessage(role: "system", text: "internal"), ChatMessage(role: "tool", text: "internal"),
                    ChatMessage(role: "user", text: "hello"), ChatMessage(role: "assistant", text: longAnswer)]
        let source = Session(id: "open", title: "open", pinned: false, archived: false, messages: rows, runtimeOwner: owner)
        store.sessions = [source,
            Session(id: "local", title: "local", pinned: false, archived: false, messages: rows),
            Session(id: "old", title: "old", pinned: false, archived: true, messages: rows, runtimeOwner: owner),
            Session(id: "other", title: "private", pinned: false, archived: false, messages: rows, runtimeOwner: "other")]
        let list = CompanionTranscript.page(store, owner: owner, request: request) { _ in false }
        precondition(list.threads?.map(\.id) == ["open"])
        var before: String?
        var reconstructed = ""
        repeat {
            let read = CompanionRequest(action: "read", session: source.id, revision: source.transcriptRevision, before: before)
            let page = CompanionTranscript.page(store, owner: owner, request: read) { _ in false }
            let size = try client.seal(page, id: id, reply: true).utf8.count
            precondition(size < 61440)
            reconstructed = page.messages!.map(\.text).joined() + reconstructed
            before = page.before
        } while before != nil
        precondition(reconstructed == "hello" + longAnswer)
        var followup = CompanionRequest(action: "send", session: source.id, revision: source.transcriptRevision,
                                        text: "Continue on iPad", messageID: UUID().uuidString)
        let blocked = CompanionTranscript.prepare(followup, store: store, owner: owner) { _ in false }
        precondition(blocked.0.error == "read_only" && blocked.1 == nil)
        followup = CompanionRequest(action: "continue", session: source.id, revision: source.transcriptRevision,
                                    text: "Continue on iPad", messageID: UUID().uuidString)
        let (receipt, chat) = CompanionTranscript.prepare(followup, store: store, owner: owner) { _ in false }
        precondition(chat?.textOnly == true && chat?.id != source.id && receipt.thread?.chat == true)
        precondition(chat?.messages.map(\.role) == ["user", "assistant", "user"])
        precondition(chat!.messages[1].text.contains("excerpt") && source.messages.last!.text == longAnswer)
        precondition(chat!.messages[1].text.utf8.count < 110_000)
        store.sessions.append(chat!)
        let (retry, duplicate) = CompanionTranscript.prepare(followup, store: store, owner: owner) { _ in true }
        precondition(duplicate == nil && retry.thread?.id == chat?.id)
        let roundTrip = try JSONDecoder().decode(Session.self, from: JSONEncoder().encode(chat!))
        precondition(roundTrip.textOnly == true)
        print("PASS paired chat encryption, expiry, replay, isolation, Unicode pagination, text-only copy and retry")
    }
}
