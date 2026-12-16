import Foundation

@main
struct MobileIntegration {
    struct Input: Decodable {
        let origin: URL
        let username: String
        let password: String
    }
    @MainActor static func main() async throws {
        let input = try JSONDecoder().decode(Input.self, from: FileHandle.standardInput.readDataToEndOfFile())
        let client = AccountClient(loopback: input.origin)
        let cache = PreviewStorage()
        let model = ChatModel(transport: client, storage: cache)
        await model.start()
        await model.login(input.username, password: input.password)
        guard model.account != nil, let token = try cache.read() else { throw ServiceIssue("login") }
        let user = try await client.account(token)
        guard user.username == input.username else { throw ServiceIssue("account") }
        if model.stage == .devices {
            await model.findDevices()
            guard let desktop = model.shareable.first else { throw ServiceIssue("devices") }
            await model.connect(desktop)
        }
        guard model.stage == .inbox, model.threads.count == 2 else { throw ServiceIssue("desktop") }
        await model.select(model.threads.last)
        for _ in 0..<15 where model.before != nil { await model.earlier() }
        guard model.lines.first?.text == "第一条消息", model.before == nil,
              model.lines.last?.text == String(repeating: "long 🔬 example ", count: 3200) else {
            throw ServiceIssue("history")
        }
        await model.select(model.threads.first)
        guard model.current?.chat == false, model.lines.count == 2,
              model.lines.allSatisfy({ $0.timestampMs == nil }) else { throw ServiceIssue("read") }
        model.draft = "你好，Agrippa"
        await model.send()
        guard model.current?.chat == true, model.lines.last?.text == "Agrippa received · 你好，Agrippa",
              model.threads.count == 3 else { throw ServiceIssue("continue") }
        let sent = model.lines.suffix(2).compactMap(\.timestampMs)
        guard sent.count == 2, sent.allSatisfy({ $0 > 0 }) else { throw ServiceIssue("message times") }
        model.draft = "Part two"
        await model.send()
        guard model.threads.count == 3, model.lines.last?.text == "Agrippa received · Part two",
              Array(model.lines.compactMap(\.timestampMs).prefix(2)) == sent,
              model.lines.compactMap(\.timestampMs).count == 4 else {
            throw ServiceIssue("chat")
        }
        await model.logout()
        do { _ = try await client.account(token); throw ServiceIssue("logout") }
        catch let issue as ServiceIssue where issue.error == "expired" {}
        print("PASS native Swift account + Rust relay/device + online desktop: login, list, page, read, continue, send, logout")
    }
}
