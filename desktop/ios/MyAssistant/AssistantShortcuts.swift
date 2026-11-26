import AppIntents
import Foundation

enum AssistantShortcutBridge {
    static let notificationName = Notification.Name("AssistantShortcutActionTriggered")
    private static let pendingKey = "AssistantPendingShortcutPayload"

    static func enqueue(action: String, text: String? = nil) {
        var payload: [String: String] = ["action": action]
        if let text, !text.isEmpty { payload["text"] = text }
        UserDefaults.standard.set(payload, forKey: pendingKey)
        DispatchQueue.main.async {
            NotificationCenter.default.post(name: notificationName, object: nil, userInfo: payload)
        }
    }

    static func consumePending() -> [String: String]? {
        guard let dict = UserDefaults.standard.dictionary(forKey: pendingKey) as? [String: String] else {
            return nil
        }
        UserDefaults.standard.removeObject(forKey: pendingKey)
        return dict
    }
}

@available(iOS 16.0, *)
struct AskAssistantIntent: AppIntent {
    static var title: LocalizedStringResource = "Ask My Assistants"
    static var description = IntentDescription("Send a question, link, or instruction to My Assistants.")
    static var openAppWhenRun: Bool = true

    @Parameter(title: "Prompt", requestValueDialog: "What would you like to ask My Assistants?")
    var prompt: String

    func perform() async throws -> some IntentResult {
        AssistantShortcutBridge.enqueue(action: "ask", text: prompt)
        return .result()
    }
}

@available(iOS 16.0, *)
struct StartAssistantCallIntent: AppIntent {
    static var title: LocalizedStringResource = "Call My Assistants"
    static var description = IntentDescription("Open My Assistants and start a live voice conversation.")
    static var openAppWhenRun: Bool = true

    func perform() async throws -> some IntentResult {
        AssistantShortcutBridge.enqueue(action: "call")
        return .result()
    }
}

@available(iOS 16.0, *)
struct ShareContentToAssistantIntent: AppIntent {
    static var title: LocalizedStringResource = "Interpret Reel or Link"
    static var description = IntentDescription("Send an Instagram Reel, TikTok, YouTube link, or webpage to My Assistants for interpretation.")
    static var openAppWhenRun: Bool = true

    @Parameter(title: "Link or Text", requestValueDialog: "Paste the Instagram Reel or social media link:")
    var content: String

    func perform() async throws -> some IntentResult {
        AssistantShortcutBridge.enqueue(action: "ask", text: "Interpret this social media post/reel and summarize what happens:\n\(content)")
        return .result()
    }
}

@available(iOS 16.0, *)
struct AssistantShortcutsProvider: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: AskAssistantIntent(),
            phrases: [
                "Ask \(.applicationName)",
                "Message \(.applicationName)",
            ],
            shortTitle: "Ask Assistant",
            systemImageName: "bubble.left.and.bubble.right.fill"
        )
        AppShortcut(
            intent: ShareContentToAssistantIntent(),
            phrases: [
                "Interpret a reel with \(.applicationName)",
                "Summarize a link with \(.applicationName)",
            ],
            shortTitle: "Interpret Reel / Link",
            systemImageName: "play.rectangle.on.rectangle.fill"
        )
        AppShortcut(
            intent: StartAssistantCallIntent(),
            phrases: [
                "Call \(.applicationName)",
                "Talk to \(.applicationName)",
            ],
            shortTitle: "Voice Call",
            systemImageName: "waveform"
        )
    }
}
