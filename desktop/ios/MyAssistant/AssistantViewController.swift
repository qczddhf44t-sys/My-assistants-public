import UIKit
import WebKit
import WatchConnectivity
import ObjectiveC

private let appURL = URL(string: "https://YOUR_SERVER_HOST")!
private let appHost = "YOUR_SERVER_HOST"

private func isAppHost(_ url: URL?) -> Bool {
    guard let host = url?.host else { return false }
    return host == appHost || host.hasSuffix("." + appHost)
}


/// Hides the iOS form-assistant bar (prev/next arrows + checkmark) that WKWebView shows above the keyboard.
private enum InputAccessoryHider {
    private static var didInstall = false

    static func install() {
        guard !didInstall else { return }
        didInstall = true
        guard let cls = NSClassFromString("WKContentView") else { return }
        let selector = NSSelectorFromString("inputAccessoryView")
        let block: @convention(block) (AnyObject) -> UIView? = { _ in nil }
        let implementation = imp_implementationWithBlock(block)
        if let method = class_getInstanceMethod(cls, selector) {
            method_setImplementation(method, implementation)
        } else {
            class_addMethod(cls, selector, implementation, "@@:")
        }
    }
}

private func clearInputAssistant(on view: UIView) {
    if let responder = view as? UIResponder {
        responder.inputAssistantItem.leadingBarButtonGroups = []
        responder.inputAssistantItem.trailingBarButtonGroups = []
    }
    view.subviews.forEach { clearInputAssistant(on: $0) }
}

private let webCacheVersion = "14"

private func loadAssistantSite(in webView: WKWebView) {
    let finish = {
        let request = URLRequest(url: appURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 60)
        webView.load(request)
    }
    let key = "AssistantWebCacheVersion"
    if UserDefaults.standard.string(forKey: key) == webCacheVersion {
        finish()
        return
    }
    var types: Set<String> = [
        WKWebsiteDataTypeDiskCache,
        WKWebsiteDataTypeMemoryCache,
        WKWebsiteDataTypeOfflineWebApplicationCache,
    ]
    types.insert(WKWebsiteDataTypeFetchCache)
    types.insert(WKWebsiteDataTypeServiceWorkerRegistrations)
    webView.configuration.websiteDataStore.removeData(ofTypes: types, modifiedSince: Date.distantPast) {
        UserDefaults.standard.set(webCacheVersion, forKey: key)
        DispatchQueue.main.async { finish() }
    }
}

final class AssistantViewController: UIViewController, WKNavigationDelegate, WKUIDelegate {
    private var webView: WKWebView!
    private var popup: WKWebView?
    private let voiceBridge = AssistantVoiceBridge()

    override func viewDidLoad() {
        super.viewDidLoad()
        InputAccessoryHider.install()
        view.backgroundColor = UIColor(red: 247/255, green: 247/255, blue: 245/255, alpha: 1)

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.allowsAirPlayForMediaPlayback = true
        config.userContentController.add(voiceBridge, name: AssistantVoiceBridge.handlerName)
        config.userContentController.addUserScript(AssistantVoiceBridge.userScript)
        config.userContentController.add(AssistantNotificationBridge.shared, name: AssistantNotificationBridge.handlerName)
        config.userContentController.addUserScript(AssistantNotificationBridge.userScript)

        let webView = WKWebView(frame: view.bounds, configuration: config)
        webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.backgroundColor = view.backgroundColor
        webView.isOpaque = false
        if #available(iOS 16.4, *) {
            webView.isInspectable = true
        }
        view.addSubview(webView)
        self.webView = webView
        clearInputAssistant(on: webView)
        voiceBridge.attach(to: webView)
        AssistantNotificationBridge.shared.attach(to: webView, serverURL: appURL)
        loadAssistantSite(in: webView)
        if WCSession.isSupported() {
            WCSession.default.delegate = self
            WCSession.default.activate()
        }
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleShortcutNotification(_:)),
            name: AssistantShortcutBridge.notificationName,
            object: nil
        )
    }

    @objc private func handleShortcutNotification(_ notification: Notification) {
        flushPendingShortcutAction()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard webView === self.webView else { return }
        AssistantNotificationBridge.shared.syncCookiesFromWebView()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in
            self?.flushPendingShortcutAction()
        }
    }

    private func flushPendingShortcutAction() {
        guard let webView, !webView.isLoading,
              let payload = AssistantShortcutBridge.consumePending(),
              let action = payload["action"] else { return }
        let text = payload["text"] ?? ""
        guard let encoded = try? JSONSerialization.data(withJSONObject: ["action": action, "text": text]),
              let json = String(data: encoded, encoding: .utf8) else { return }
        let js = """
        (function(p) {
          if (p.action === 'call') {
            const btn = document.querySelector('.composer__talk:not(.is-active)');
            if (btn) btn.click();
            return;
          }
          if (p.action === 'ask' && p.text) {
            const input = document.querySelector('.composer__input');
            if (input) {
              const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
              if (setter) setter.call(input, p.text);
              else input.value = p.text;
              input.dispatchEvent(new Event('input', { bubbles: true }));
              input.focus();
            }
          }
        })(\(json));
        """
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    override var preferredStatusBarStyle: UIStatusBarStyle { .darkContent }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        if let scheme = url.scheme?.lowercased(), !["http", "https", "about", "blob", "data", "javascript"].contains(scheme) {
            UIApplication.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        if navigationAction.navigationType == .linkActivated && !isAppHost(url) && (url.scheme == "http" || url.scheme == "https") {
            UIApplication.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        configuration.websiteDataStore = .default()
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        let popup = WKWebView(frame: view.bounds, configuration: configuration)
        popup.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        popup.navigationDelegate = self
        popup.uiDelegate = self
        popup.allowsBackForwardNavigationGestures = true
        view.addSubview(popup)
        self.popup = popup
        clearInputAssistant(on: popup)
        if let url = navigationAction.request.url, url.scheme != "about" {
            popup.load(URLRequest(url: url))
        }
        return popup
    }

    func webViewDidClose(_ webView: WKWebView) {
        if webView === popup {
            webView.removeFromSuperview()
            popup = nil
        }
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        if origin.host == appHost || origin.host.hasSuffix("." + appHost) {
            decisionHandler(.grant)
        } else {
            decisionHandler(.deny)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = UIAlertController(title: "My Assistants", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        present(alert, animated: true)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = UIAlertController(title: "My Assistants", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
        present(alert, animated: true)
    }
}

extension AssistantViewController: WCSessionDelegate {
    func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?) {}
    func sessionDidBecomeInactive(_ session: WCSession) {}
    func sessionDidDeactivate(_ session: WCSession) { session.activate() }

    func session(_ session: WCSession, didReceiveMessage message: [String: Any], replyHandler: @escaping ([String: Any]) -> Void) {
        guard let action = message["action"] as? String, ["pair", "unlink"].contains(action) else {
            replyHandler(["error": "Unknown Watch request."])
            return
        }
        DispatchQueue.main.async {
            guard self.view.window?.windowScene?.activationState == .foregroundActive,
                  self.presentedViewController == nil else {
                replyHandler(["error": "Open My Assistants on your iPhone and try again."])
                return
            }
            let pairing = action == "pair"
            let alert = UIAlertController(title: pairing ? "Connect Apple Watch?" : "Disconnect Apple Watch?",
                                          message: nil, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in replyHandler(["error": "Cancelled."]) })
            alert.addAction(UIAlertAction(title: pairing ? "Connect" : "Disconnect", style: .default) { _ in
                self.updateWatchConnection(pairing: pairing) { result in
                    replyHandler(result)
                    DispatchQueue.main.async {
                        let error = result["error"] as? String
                        let status = UIAlertController(
                            title: error == nil ? (pairing ? "Watch connected" : "Watch disconnected") : "Connection failed",
                            message: error ?? "Open My Assistants on your Watch.",
                            preferredStyle: .alert)
                        status.addAction(UIAlertAction(title: "OK", style: .default))
                        self.present(status, animated: true)
                    }
                }
            })
            self.present(alert, animated: true)
        }
    }

    private func updateWatchConnection(pairing: Bool, reply: @escaping ([String: Any]) -> Void) {
        webView.configuration.websiteDataStore.httpCookieStore.getAllCookies { cookies in
            guard let cookie = cookies.first(where: { $0.name == "grokbot_session" && $0.domain.trimmingCharacters(in: CharacterSet(charactersIn: ".")) == appHost }) else {
                reply(["error": "Sign in on your iPhone first."])
                return
            }
            var request = URLRequest(url: appURL.appendingPathComponent("api/watch/v1/pair"), timeoutInterval: 20)
            request.httpMethod = pairing ? "POST" : "DELETE"
            request.setValue("\(cookie.name)=\(cookie.value)", forHTTPHeaderField: "Cookie")
            let client = URLSession(configuration: .ephemeral)
            client.dataTask(with: request) { data, response, _ in
                defer { client.finishTasksAndInvalidate() }
                guard (response as? HTTPURLResponse)?.statusCode == 200, let data,
                      let result = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                    reply(["error": "Couldn’t connect. Check your iPhone sign-in and try again."])
                    return
                }
                var context = result
                context["linked"] = pairing
                do {
                    try WCSession.default.updateApplicationContext(context)
                    reply(result)
                } catch {
                    reply(["error": "Couldn’t deliver the connection to your Watch. Keep both apps open and try again."])
                }
            }.resume()
        }
    }
}
