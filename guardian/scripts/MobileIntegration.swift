import Foundation

@main
struct MobileIntegration {
    struct Input: Decodable {
        let origin: URL
        let username: String
        let password: String
        let code: String
    }
    @MainActor static func main() async throws {
        let input = try JSONDecoder().decode(Input.self, from: FileHandle.standardInput.readDataToEndOfFile())
        let client = AccountClient(loopback: input.origin)
        let cache = PreviewStorage()
        let model = ChatModel(transport: client, storage: cache)
        await model.start()
        await model.login(input.username, password: input.password)
        guard model.stage == .devices, let token = try cache.read() else { throw ServiceIssue("login") }
        let user = try await client.account(token)
        guard user.username == input.username else { throw ServiceIssue("account") }
        await model.findDevices()
        guard let desktop = model.shareable.first else { throw ServiceIssue("devices") }
        await model.pair(desktop, code: input.code)
        guard model.threads.count == 2 else { throw ServiceIssue("pair") }
        await model.select(model.threads.last)
        for _ in 0..<15 where model.before != nil { await model.earlier() }
        guard model.lines.first?.text == "第一条消息", model.before == nil,
              model.lines.last?.text == String(repeating: "long 🔬 example ", count: 3200) else {
            throw ServiceIssue("history")
        }
        await model.select(model.threads.first)
        guard model.current?.chat == false, model.lines.count == 2 else { throw ServiceIssue("read") }
        model.draft = "你好，Agrippa"
        await model.send()
        guard model.current?.chat == true, model.lines.last?.text == "Agrippa received · 你好，Agrippa",
              model.threads.count == 3 else { throw ServiceIssue("continue") }
        model.draft = "Part two"
        await model.send()
        guard model.threads.count == 3, model.lines.last?.text == "Agrippa received · Part two" else {
            throw ServiceIssue("chat")
        }
        await model.logout()
        do { _ = try await client.account(token); throw ServiceIssue("logout") }
        catch let issue as ServiceIssue where issue.error == "expired" {}
        print("PASS native Swift account + Rust relay/device + paired desktop: login, list, page, read, continue, send, logout")
    }
}
