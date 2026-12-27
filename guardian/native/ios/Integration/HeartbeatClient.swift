import Foundation

/// Driven by scripts/test-heartbeat-portal.cjs --local using a disposable loopback account.
@main
struct HeartbeatClient {
    struct Input: Decodable {
        let origin: URL
        let username: String
        let password: String
        let device_id: String
        let notice_id: String
    }

    @MainActor static func main() async {
        var step = "input"
        do {
            let input = try JSONDecoder().decode(Input.self, from: FileHandle.standardInput.readDataToEndOfFile())
            guard input.origin.host == "127.0.0.1", input.origin.scheme == "http", input.origin.port != nil,
                  input.origin.user == nil, input.origin.password == nil else { throw ServiceIssue("loopback") }
            let model = ChatModel(transport: AccountClient(loopback: input.origin), storage: PreviewStorage())
            step = "login"
            await model.start()
            await model.login(input.username, password: input.password)
            guard model.account?.username == input.username else { throw ServiceIssue("account") }
            step = "device"
            guard let host = model.shareable.first(where: { $0.id == input.device_id }) else {
                throw ServiceIssue("device")
            }

            step = "settings.read"
            let initial = try await model.loadSettings(on: host)
            guard initial.editable.contains("notifications"), let current = initial.values["notifications"],
                  ["true", "false"].contains(current) else { throw ServiceIssue("capabilities") }
            step = "settings.patch"
            let updated = current == "true" ? "false" : "true"
            let saved = try await model.saveSettings(on: host, current: initial, changes: ["notifications": updated])
            step = "settings.readback"
            let fresh = try await model.loadSettings(on: host)
            guard saved.revision != initial.revision, saved.revision == fresh.revision,
                  fresh.values["notifications"] == updated else { throw ServiceIssue("revision") }
            print("PASS Swift encrypted settings read, notification patch and revision readback")

            step = "notice inbox"
            await model.refreshNotices()
            guard model.notices.contains(where: {
                $0.id == input.notice_id && $0.executor_device_id == host.id && $0.online
            }) else { throw ServiceIssue("notice") }
            step = "notice.open"
            await model.receiveNotice(input.notice_id)
            guard model.host?.id == host.id, model.stage == .inbox, model.isNotice,
                  let thread = model.current, !thread.chat,
                  model.lines.contains(where: { $0.text.contains("Fixture alert") }) else {
                throw ServiceIssue("thread")
            }
            step = "notice receipt"
            await model.refreshNotices()
            guard model.notices.contains(where: { $0.id == input.notice_id && !$0.unread }) else {
                throw ServiceIssue("unread")
            }
            step = "notice reuse"
            model.showList()
            await model.receiveNotice(input.notice_id)
            guard model.current?.id == thread.id, model.isNotice else { throw ServiceIssue("changed") }
            await model.logout()
            guard model.account == nil, model.current == nil, model.notices.isEmpty else { throw ServiceIssue("logout") }
            print("PASS Swift inbox, notice routing, read receipt, thread reuse and logout")
        } catch {
            // The fixture supplies ephemeral credentials over stdin. Never print response data.
            print("FAIL Swift HeartbeatClient at \(step)")
            exit(1)
        }
    }
}
