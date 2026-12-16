import XCTest
@testable import Agrippa

/// Uses a single disposable website signup and an in-memory desktop peer.
/// The test bundle alone receives its short-lived fixture via the test runner.
/// Ordinary test runs, the application bundle and Keychain never need it.
@MainActor
final class PortalTests: XCTestCase {
    private struct Fixture: Decodable {
        let username: String
        let password: String
    }

    func testDeployedPortal() async throws {
        let input = ProcessInfo.processInfo.environment["AGRIPPA_SYNTHETIC_PORTAL"]
        guard let input else {
            throw XCTSkip("Only run with the temporary Agrippa portal fixture")
        }
        let fixture = try JSONDecoder().decode(Fixture.self, from: Data(input.utf8))
        guard fixture.username.hasPrefix("agrippa_qa_"), fixture.username.utf8.count <= 32 else {
            XCTFail("A synthetic account is required")
            return
        }
        let transport = AccountClient()
        let storage = PreviewStorage()
        let model = ChatModel(transport: transport, storage: storage)
        await model.start()
        await model.login(fixture.username, password: fixture.password)
        guard model.account != nil, let token = try storage.read() else {
            XCTFail("Website sign-in failed")
            return
        }
        do {
            let user = try await transport.account(token)
            XCTAssertEqual(user.username, fixture.username)
            if model.stage == .devices {
                await model.findDevices()
                let desktop = try XCTUnwrap(model.shareable.first { $0.name == "Studio" })
                await model.connect(desktop)
            }
            XCTAssertEqual(model.host?.name, "Studio")
            XCTAssertEqual(model.stage, .inbox)
            let example = try XCTUnwrap(model.threads.first { $0.id == "work-example" })
            await model.select(example)
            XCTAssertEqual(model.lines.count, 2)
            XCTAssertEqual(model.lines.first?.text, "周五只有 15 分钟，演示怎么安排？")
            model.draft = "iPad 演示"
            await model.send()
            XCTAssertEqual(model.current?.chat, true)
            XCTAssertEqual(model.lines.last?.text, "Agrippa received · iPad 演示")
            model.draft = "One more question"
            await model.send()
            XCTAssertEqual(model.lines.last?.text, "Agrippa received · One more question")
            await model.select(example)
            XCTAssertEqual(model.lines.count, 2)
        } catch {
            await model.logout()
            throw error
        }
        await model.logout()
        XCTAssertEqual(model.stage, .login)
        XCTAssertNil(try storage.read())
        do {
            _ = try await transport.account(token)
            XCTFail("Sign-out was not confirmed")
        } catch let issue as ServiceIssue {
            XCTAssertEqual(issue.error, "expired")
        }
    }
}
