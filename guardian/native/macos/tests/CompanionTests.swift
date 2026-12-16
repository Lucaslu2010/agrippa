import Foundation

@main
struct CompanionTests {
    static func main() throws {
        let device = UUID().uuidString.lowercased()
        let host = CompanionHost(deviceID: device)
        let client = try CompanionPeer(deviceID: device, publicKey: host.publicKey)
        for invalid in ["", String(repeating: "A", count: 87), host.publicKey + "=", String(host.publicKey.dropFirst())] {
            precondition((try? CompanionPeer(deviceID: device, publicKey: invalid)) == nil)
        }
        let request = CompanionRequest(action: "list")
        let (envelope, exchange) = try client.send(request)
        let (next, nextExchange) = try client.send(request)
        // 84 base64url characters cover only the first 63 of the 65 public-key bytes.
        precondition(envelope.payload.prefix(84) != next.payload.prefix(84))
        let id = envelope.request_id
        var count = 0
        func respond(_ req: CompanionRequest) -> CompanionReply {
            precondition(req.action == request.action)
            count += 1
            return CompanionReply(threads: [], more: false)
        }
        let payload = host.receive(deviceID: device, id: id, payload: envelope.payload, perform: respond)
        let reply = try exchange.openReply(payload)
        precondition(reply.threads?.isEmpty == true && count == 1)
        precondition(host.receive(deviceID: device, id: id, payload: envelope.payload, perform: respond).isEmpty)
        precondition(host.receive(deviceID: device, id: next.request_id, payload: envelope.payload, perform: respond).isEmpty)
        precondition((try? exchange.openReply(envelope.payload)) == nil && (try? nextExchange.openReply(payload)) == nil)
        let wrongDevice = try CompanionPeer(deviceID: "other", publicKey: host.publicKey).send(request).envelope
        precondition(host.receive(deviceID: device, id: wrongDevice.request_id, payload: wrongDevice.payload, perform: respond).isEmpty)
        for invalid in [next.payload + "=", payload, String(repeating: "A", count: 61_441)] {
            precondition(host.receive(deviceID: device, id: next.request_id, payload: invalid, perform: respond).isEmpty)
        }
        let oversized = CompanionRequest(action: "send", text: String(repeating: "x", count: 45_980))
        precondition((try? client.send(oversized)) == nil)
        precondition((try? exchange.sealReply(CompanionReply(error: String(repeating: "x", count: 46_000)))) == nil)
        let (stale, staleExchange) = try client.send(CompanionRequest(action: "list", issued: 0))
        let rejection = host.receive(deviceID: device, id: stale.request_id, payload: stale.payload, perform: respond)
        let reason = try staleExchange.openReply(rejection)
        precondition(reason.error == "clock" && count == 1)
        let replacement = CompanionHost(deviceID: device)
        precondition(replacement.publicKey != host.publicKey)
        precondition(replacement.receive(deviceID: device, id: next.request_id, payload: next.payload, perform: respond).isEmpty)

        var store = DesktopStore.defaultValue
        let owner = "example|user"
        let longAnswer = String(repeating: "答🔏e\u{0301}\"/\n", count: 9000)
        let responseTime: Int64 = 1_700_000_000_125
        let rows = [ChatMessage(role: "system", text: "internal"), ChatMessage(role: "tool", text: "internal"),
                    ChatMessage(role: "user", text: "hello"), ChatMessage(role: "assistant", text: longAnswer, timestampMs: responseTime)]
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
            let sealedPage = try exchange.sealReply(page)
            precondition(sealedPage.utf8.count < 61440)
            let openedPage = try exchange.openReply(sealedPage)
            precondition(openedPage.messages!.allSatisfy { $0.timestampMs == ($0.role == "assistant" ? responseTime : nil) },
                         "Companion pagination lost a timestamp or invented one for a legacy row")
            reconstructed = page.messages!.map(\.text).joined() + reconstructed
            before = page.before
        } while before != nil
        precondition(reconstructed == "hello" + longAnswer)
        var followup = CompanionRequest(action: "send", session: source.id, revision: source.transcriptRevision,
                                        text: "Continue on iPad", messageID: UUID().uuidString)
        let blocked = CompanionTranscript.prepare(followup, store: store, owner: owner) { _ in false }
        precondition(blocked.0.error == "read_only" && blocked.1 == nil)
        followup = CompanionRequest(action: "continue", session: source.id, revision: source.transcriptRevision,
                                    text: "## **Continue on iPad**\nSecond line", messageID: UUID().uuidString)
        let (receipt, chat) = CompanionTranscript.prepare(followup, store: store, owner: owner) { _ in false }
        precondition(chat?.textOnly == true && chat?.id != source.id && receipt.thread?.chat == true)
        precondition(chat?.title == "Continue on iPad" && receipt.thread?.title == "Continue on iPad", "Text-only continuation did not use the new prompt for its title")
        precondition(chat?.messages.map(\.role) == ["user", "assistant", "user"])
        precondition(chat?.messages[0].timestampMs == nil && chat?.messages[1].timestampMs == responseTime &&
                     chat?.messages.last?.timestampMs != nil, "Text-only continuation changed source times or missed admission time")
        precondition(chat!.messages[1].text.contains("excerpt") && source.messages.last!.text == longAnswer)
        precondition(chat!.messages[1].text.utf8.count < 110_000)
        store.sessions.append(chat!)
        let (retry, duplicate) = CompanionTranscript.prepare(followup, store: store, owner: owner) { _ in true }
        precondition(duplicate == nil && retry.thread?.id == chat?.id)
        for action in ["sync", "session.create", "prompt.submit", "tool"] {
            let denied = CompanionRequest(action: action, session: chat!.id, revision: chat!.transcriptRevision,
                                      text: followup.text, messageID: followup.messageID)
            let result = CompanionTranscript.prepare(denied, store: store, owner: owner) { _ in false }
            precondition(result.0.error == "unavailable" && result.1 == nil)
        }
        let roundTrip = try JSONDecoder().decode(Session.self, from: JSONEncoder().encode(chat!))
        precondition(roundTrip.textOnly == true && roundTrip.messages.map(\.timestampMs) == chat!.messages.map(\.timestampMs))
        print("PASS per-request encryption, key rotation, frame limits, replay, account isolation, role limits, Unicode pagination and retry")
    }
}
