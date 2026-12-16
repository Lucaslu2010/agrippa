import Foundation

@main
struct OnlineDesktopFixture {
    static func emit(_ object: [String: String]) throws {
        let data = try JSONEncoder().encode(object)
        FileHandle.standardOutput.write(data + Data([10]))
    }

    static func main() throws {
        let owner = "synthetic-profile"
        let device = CommandLine.arguments[1]
        var host: CompanionHost? = CompanionHost(deviceID: device)
        var store = DesktopStore.defaultValue
        let messages = [
            ChatMessage(role: "user", text: "周五只有 15 分钟，演示怎么安排？"),
            ChatMessage(role: "assistant", text: "先让大家看到成品。\n\n00–02   从用户的问题讲起\n02–10   演示一次完整操作\n10–15   提问和下一步"),
            ChatMessage(role: "tool", text: "NOT_FOR_COMPANION")
        ]
        store.sessions = [Session(id: "work-example", title: "周五的产品演示", pinned: true, archived: false, messages: messages, runtimeOwner: owner)]
        var long = Session(id: "long-example", title: "历史记录", pinned: false, archived: false,
                           messages: [ChatMessage(role: "user", text: "第一条消息"),
                                      ChatMessage(role: "assistant", text: String(repeating: "long 🔬 example ", count: 3200))],
                           runtimeOwner: owner)
        long.textOnly = true
        store.sessions.append(long)
        try emit(["public_key": host!.publicKey])
        while let line = readLine() {
            let input = try JSONDecoder().decode([String: String].self, from: Data(line.utf8))
            if let enabled = input["sharing"] {
                host = enabled == "on" ? CompanionHost(deviceID: device) : nil
                try emit(["public_key": host?.publicKey ?? ""])
                continue
            }
            let id = input["request_id"]!
            guard let host else {
                try emit(["request_id": id, "payload": ""])
                continue
            }
            let response = host.receive(deviceID: device, id: id, payload: input["payload"]!) { request in
                if ["list","read"].contains(request.action) {
                    return CompanionTranscript.page(store, owner: owner, request: request) { _ in false }
                }
                let (receipt, chat) = CompanionTranscript.prepare(request, store: store, owner: owner) { _ in false }
                guard var chat else { return receipt }
                let prompt = chat.messages.last!.text
                DesktopTranscript.receive(&chat.messages, text: "Agrippa received · " + prompt, delta: false)
                store.sessions.removeAll { $0.id == chat.id }
                store.sessions.insert(chat, at: 0)
                return CompanionReply(thread: CompanionTranscript.thread(chat, busy: false))
            }
            try emit(["request_id":id,"payload":response])
        }
    }
}
