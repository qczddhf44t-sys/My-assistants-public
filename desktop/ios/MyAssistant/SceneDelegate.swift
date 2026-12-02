import UIKit

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }
        let controller = AssistantViewController()
        let window = UIWindow(windowScene: windowScene)
        window.backgroundColor = UIColor(red: 247/255, green: 247/255, blue: 245/255, alpha: 1)
        window.rootViewController = controller
        window.makeKeyAndVisible()
        self.window = window

        if let url = connectionOptions.urlContexts.first?.url {
            Self.handleIncomingURL(url)
        }
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        guard let url = URLContexts.first?.url else { return }
        Self.handleIncomingURL(url)
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        AssistantNotificationBridge.shared.applicationDidBecomeActive()
    }

    func sceneWillResignActive(_ scene: UIScene) {
        AssistantNotificationBridge.shared.syncCookiesFromWebView()
    }

    func sceneDidEnterBackground(_ scene: UIScene) {
        AssistantNotificationBridge.shared.applicationDidEnterBackground()
    }

    private static func handleIncomingURL(_ url: URL) {
        guard url.scheme?.lowercased() == "myassistant" else { return }
        let host = (url.host ?? "").lowercased()
        let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
        let queryItems = comps?.queryItems ?? []
        let param = { (name: String) -> String? in
            queryItems.first(where: { $0.name.lowercased() == name })?.value
        }

        if host == "call" || host == "talk" {
            AssistantShortcutBridge.enqueue(action: "call")
            return
        }

        var parts: [String] = []
        if let title = param("title"), !title.isEmpty { parts.append(title) }
        if let text = param("text") ?? param("prompt") ?? param("q"), !text.isEmpty { parts.append(text) }
        if let sharedURL = param("url"), !sharedURL.isEmpty { parts.append(sharedURL) }
        let combined = parts.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        if !combined.isEmpty {
            AssistantShortcutBridge.enqueue(action: "ask", text: combined)
        }
    }
}
