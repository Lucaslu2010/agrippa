import UIKit
import UserNotifications
import Combine

@MainActor
final class PushCoordinator: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate, ObservableObject {
    @Published private(set) var preferences = PushPreferences()
    @Published private(set) var warning: String?
    @Published private(set) var saving = false

    private weak var model: ChatModel?
    private var account: String?
    private var pendingID: String?
    private var deviceToken: String?
    private var pendingPreferences: PushPreferences?
    private var lastRegistration: PushRegistration?
    private var registrationTimeout: Task<Void, Never>?
    private var requestID = UUID()
    private let installation: String = {
        let key = "push.installation"
        if let saved = UserDefaults.standard.string(forKey: key), UUID(uuidString: saved) != nil { return saved }
        let id = UUID().uuidString.lowercased()
        UserDefaults.standard.set(id, forKey: key)
        return id
    }()

    private var environment: String {
        Bundle.main.object(forInfoDictionaryKey: "AgrippaPushEnvironment") as? String == "production"
            ? "production" : "sandbox"
    }

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey:Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        if let payload = options?[.remoteNotification] as? [AnyHashable:Any],
           let id = payload["notice_id"] as? String, MobileNotice.validID(id) {
            pendingID = id
        }
        return true
    }

    func attach(_ model: ChatModel) {
        self.model = model
        if let id = pendingID {
            pendingID = nil
            Task { await model.receiveNotice(id) }
        }
    }

    func clearSession() {
        requestID = UUID()
        registrationTimeout?.cancel()
        account = nil
        pendingID = nil
        deviceToken = nil
        if UIApplication.shared.isRegisteredForRemoteNotifications {
            UIApplication.shared.unregisterForRemoteNotifications()
        }
        pendingPreferences = nil
        lastRegistration = nil
        preferences = PushPreferences()
        saving = false
        warning = nil
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
    }

    func bind(_ model: ChatModel) async {
        attach(model)
        guard let id = model.account?.id else { return }
        if account != id {
            account = id
            if let data = UserDefaults.standard.data(forKey: "push.preferences." + id),
               let saved = try? JSONDecoder().decode(PushPreferences.self, from: data) {
                preferences = saved
            } else { preferences = PushPreferences() }
        }
        guard preferences.enabled, !saving else { return }
        let status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        guard account == id, !saving else { return }
        if status == .denied {
            var disabled = preferences
            disabled.enabled = false
            await save(disabled)
        } else if status == .authorized || status == .provisional {
            UIApplication.shared.registerForRemoteNotifications()
        }
    }

    func save(_ input: PushPreferences) async {
        guard !saving, let account, account == model?.account?.id else { return }
        saving = true
        warning = nil
        let operation = UUID()
        requestID = operation
        if input.enabled {
            do {
                let allowed = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
                guard requestID == operation else { return }
                guard allowed else {
                    warning = words("系统通知未开启，仍可在此查看提醒。", "System notifications are off. Alerts are still available here.")
                    saving = false
                    return
                }
                if deviceToken == nil {
                    pendingPreferences = input
                    registrationTimeout?.cancel()
                    registrationTimeout = Task { [weak self] in
                        do { try await Task.sleep(for: .seconds(20)) } catch { return }
                        guard let self, self.requestID == operation, self.pendingPreferences != nil else { return }
                        self.pendingPreferences = nil
                        self.saving = false
                        self.warning = words("注册未完成，请检查网络后重试。", "Registration timed out. Check your network and retry.")
                    }
                    UIApplication.shared.registerForRemoteNotifications()
                    return
                }
            } catch {
                guard requestID == operation else { return }
                saving = false
                warning = message(for: error)
                return
            }
        }
        await submit(input, operation: operation)
    }

    private func submit(_ input: PushPreferences, operation: UUID) async {
        guard let model, let account, account == model.account?.id, requestID == operation else { return }
        defer { if requestID == operation { saving = false } }
        let registration = input.enabled ? deviceToken.map {
            PushRegistration(token: $0, environment: environment, preferences: input)
        } : nil
        do {
            try await model.updatePush(installation, registration: registration)
            guard requestID == operation else { return }
            preferences = input
            lastRegistration = registration
            if !input.enabled {
                UIApplication.shared.unregisterForRemoteNotifications()
                deviceToken = nil
                UNUserNotificationCenter.current().removeAllDeliveredNotifications()
            }
            warning = nil
            UserDefaults.standard.set(try JSONEncoder().encode(input), forKey: "push.preferences." + account)
        } catch {
            guard requestID == operation else { return }
            warning = message(for: error)
        }
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
        let hex = token.map { String(format: "%02x", $0) }.joined()
        deviceToken = hex
        let value = pendingPreferences ?? preferences
        guard value.enabled, account != nil, pendingPreferences != nil || !saving,
              pendingPreferences != nil || lastRegistration?.token != hex ||
                lastRegistration?.timezone != TimeZone.current.identifier else { return }
        registrationTimeout?.cancel()
        pendingPreferences = nil
        let operation = requestID
        saving = true
        Task { await submit(value, operation: operation) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        guard account != nil else { return }
        registrationTimeout?.cancel()
        pendingPreferences = nil
        saving = false
        warning = words("推送注册失败，仍可查看站内提醒。", "Push registration failed. You can still check Alerts.")
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter,
                                             willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        await model?.refreshNotices()
        return []
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter,
                                             didReceive response: UNNotificationResponse) async {
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
              let id = response.notification.request.content.userInfo["notice_id"] as? String,
              MobileNotice.validID(id) else { return }
        await navigate(id)
    }

    private func navigate(_ id: String) async {
        if let model { await model.receiveNotice(id) }
        else { pendingID = id }
    }
}
