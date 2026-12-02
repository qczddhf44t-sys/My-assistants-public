import Carbon
import Cocoa
import WebKit

let cloudServerURL = URL(string: "https://YOUR_SERVER_HOST")!
let localServerURL = URL(string: "http://127.0.0.1:8787")!
private let serverURLDefaultsKey = "AssistantServerURL"

/// The wrapper used to load the Oracle Linux server only. Default is this Mac
/// so computer tools can use the local host-macos bridge.
func savedServerURL() -> URL {
    if let raw = UserDefaults.standard.string(forKey: serverURLDefaultsKey),
       let url = URL(string: raw),
       let scheme = url.scheme?.lowercased(),
       ["http", "https"].contains(scheme),
       url.host != nil {
        return url
    }
    return localServerURL
}

var appURL: URL { savedServerURL() }
var appHost: String { appURL.host ?? "127.0.0.1" }
var isUsingThisMac: Bool { appHost == "127.0.0.1" || appHost == "localhost" }
let micUsage = "My Assistants uses the microphone so you can talk to it in a live conversation."

func isAppHost(_ url: URL?) -> Bool {
    guard let host = url?.host else { return false }
    return host == appHost || host.hasSuffix("." + appHost)
}


private let webCacheVersion = "ui-repairs-17"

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

final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, NSWindowDelegate, WKDownloadDelegate {
    var window: NSWindow!
    var webView: WKWebView!
    private var popupWindows: [NSWindow] = []
    private var downloadTargets: [ObjectIdentifier: (temporary: URL, destination: URL)] = [:]
    private let voiceBridge = AssistantVoiceBridge()
    private let companion = CompanionService(initialServerURL: savedServerURL())
    private var statusItem: NSStatusItem?
    private var statusSummaryMenuItem: NSMenuItem?
    private var hotKeyRef: EventHotKeyRef?
    private var hudPanel: NSPanel?
    private var hudLabel: NSTextField?
    private var hudHideWorkItem: DispatchWorkItem?
    private var watchRenewTimer: Timer?
    private var localServerCheck: Task<Void, Never>?

    func applicationDidFinishLaunching(_ notification: Notification) {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        if #available(macOS 11.3, *) {
            config.mediaTypesRequiringUserActionForPlayback = []
        }
        config.suppressesIncrementalRendering = false
        config.userContentController.add(voiceBridge, name: AssistantVoiceBridge.handlerName)
        config.userContentController.addUserScript(AssistantVoiceBridge.userScript)
        config.userContentController.add(companion, name: CompanionService.scriptHandlerName)
        config.userContentController.addUserScript(CompanionService.userScript)
        config.userContentController.add(AssistantNotificationBridge.shared, name: AssistantNotificationBridge.handlerName)
        config.userContentController.addUserScript(AssistantNotificationBridge.userScript)

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.allowsMagnification = true
        if #available(macOS 13.3, *) {
            webView.isInspectable = true
        }
        self.webView = webView
        voiceBridge.attach(to: webView)
        AssistantNotificationBridge.shared.attach(to: webView, serverURL: appURL)

        let contentRect = NSRect(x: 0, y: 0, width: 1180, height: 800)
        let style: NSWindow.StyleMask = [.titled, .closable, .miniaturizable, .resizable]
        let window = NSWindow(contentRect: contentRect, styleMask: style, backing: .buffered, defer: false)
        window.title = "My Assistants"
        window.minSize = NSSize(width: 720, height: 520)
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.toolbarStyle = .unified
        window.contentView = webView
        window.center()
        window.setFrameAutosaveName("AssistantMainWindow")
        window.makeKeyAndOrderFront(nil)
        self.window = window

        loadAssistantSite(in: webView)
        setupMenuBarStatusItem()
        registerGlobalHotKey()
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleCompanionStateChanged(_:)),
            name: CompanionService.stateChangedNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleCompanionActivity(_:)),
            name: CompanionService.activityNotification,
            object: nil
        )
        scheduleWatchAutoRenewCheck()
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag { window.makeKeyAndOrderFront(nil) }
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func windowWillClose(_ notification: Notification) {
        guard let window = notification.object as? NSWindow else { return }
        if window !== self.window {
            popupWindows.removeAll { $0 === window }
        }
    }

    @objc func reloadPage(_ sender: Any?) {
        if webView.url == nil {
            loadAssistantSite(in: webView)
        } else {
            webView.reload()
        }
    }
    @objc func goBack(_ sender: Any?) { if webView.canGoBack { webView.goBack() } }
    @objc func goForward(_ sender: Any?) { if webView.canGoForward { webView.goForward() } }
    @objc func openInSafari(_ sender: Any?) {
        let url = webView.url ?? appURL
        NSWorkspace.shared.open(url)
    }

    @objc func useThisMac(_ sender: Any?) {
        localServerCheck?.cancel()
        localServerCheck = Task { @MainActor [weak self] in
            let url = localServerURL.appendingPathComponent("api/health")
            let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 3)
            var available = false
            do {
                let (data, response) = try await URLSession.shared.data(for: request)
                let payload = try JSONSerialization.jsonObject(with: data) as? [String: Any]
                available = response.url == url && (response as? HTTPURLResponse)?.statusCode == 200 && payload?["ok"] as? Bool == true
            } catch { /* A stopped or unreachable local server is handled below. */ }

            guard !Task.isCancelled, let self else { return }
            if available {
                self.switchServer(to: localServerURL)
            } else {
                self.showServerError(local: true)
            }
        }
    }

    @objc func useCloudServer(_ sender: Any?) {
        localServerCheck?.cancel()
        switchServer(to: cloudServerURL)
    }

    private func switchServer(to url: URL) {
        UserDefaults.standard.set(url.absoluteString, forKey: serverURLDefaultsKey)
        companion.setServerURL(url)
        AssistantNotificationBridge.shared.configure(serverURL: url)
        loadAssistantSite(in: webView)
    }

    private func showServerError(local: Bool) {
        guard window.attachedSheet == nil else { return }
        let alert = NSAlert()
        alert.messageText = local ? "Couldn’t reach the server on this Mac" : "Couldn’t reach the cloud server"
        alert.informativeText = local
            ? "Start the local assistant server with npm run local in the project folder, then retry. To use this Mac’s screen and files with the cloud assistant, choose Pair This Mac in the Server menu."
            : "Check your internet connection, then try again."
        alert.addButton(withTitle: "Retry")
        alert.addButton(withTitle: local ? "Use Cloud Server" : "Close")
        alert.beginSheetModal(for: window) { [weak self] response in
            if response == .alertFirstButtonReturn {
                if local { self?.useThisMac(nil) }
                else { self?.reloadPage(nil) }
            } else if local {
                self?.useCloudServer(nil)
            }
        }
    }

    @objc func pairThisMac(_ sender: Any?) {
        let alert = NSAlert()
        alert.messageText = "Pair This Mac with My Assistants"
        alert.informativeText = "Generate a single-use pairing code in the web app (Mac access → Pair this Mac) and enter it below:"
        alert.addButton(withTitle: "Pair")
        alert.addButton(withTitle: "Cancel")
        let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 260, height: 24))
        input.placeholderString = "XXXX-XXXX-XXXX"
        alert.accessoryView = input
        alert.beginSheetModal(for: window) { [weak self] response in
            guard let self, response == .alertFirstButtonReturn else { return }
            let code = input.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !code.isEmpty else { return }
            self.companion.pairWithServer(code: code, serverURL: appURL) { result in
                DispatchQueue.main.async {
                    switch result {
                    case .success:
                        self.webView?.evaluateJavaScript("window.dispatchEvent(new CustomEvent('assistant-mac-companion-updated'))", completionHandler: nil)
                    case .failure(let err):
                        let errAlert = NSAlert()
                        errAlert.messageText = "Pairing failed"
                        errAlert.informativeText = err.localizedDescription
                        errAlert.runModal()
                    }
                }
            }
        }
    }

    @objc func approveFolderForMacAccess(_ sender: Any?) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.prompt = "Approve Folder"
        panel.message = "Choose a folder that My Assistants is allowed to access when Mac file permissions are enabled."
        panel.beginSheetModal(for: window) { [weak self] result in
            guard let self, result == .OK, let url = panel.url else { return }
            self.companion.addApprovedFolder(url)
            self.webView?.evaluateJavaScript("window.dispatchEvent(new CustomEvent('assistant-mac-companion-updated'))", completionHandler: nil)
        }
    }

    @objc func emergencyStopMacAccess(_ sender: Any?) {
        companion.emergencyStop(reason: "Emergency stop triggered from menu")
        hideActivityHUD()
        updateStatusItemAppearance()
        webView?.evaluateJavaScript("window.dispatchEvent(new CustomEvent('assistant-mac-companion-updated'))", completionHandler: nil)
    }

    @objc func toggleAssistantWindow(_ sender: Any?) {
        if window.isVisible && window.isKeyWindow && NSApp.isActive {
            window.orderOut(nil)
        } else {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            webView?.evaluateJavaScript("document.querySelector('.composer__input')?.focus()", completionHandler: nil)
        }
    }

    @objc func refreshWatchAndPhoneAppsNow(_ sender: Any?) {
        runWatchAutoReinstall(force: true)
    }

    @objc func sendTestNotificationNow(_ sender: Any?) {
        AssistantNotificationBridge.shared.requestPermission { granted in
            guard granted else { return }
            AssistantNotificationBridge.shared.scheduleBanner(
                identifier: "mac-test-\(UUID().uuidString)",
                title: "My Assistants",
                subtitle: "Inline Reply Ready",
                body: "Mac notifications are working! Click Reply on this banner to message your assistant.",
                category: AssistantNotificationBridge.categoryMessage,
                userInfo: ["kind": "test", "forcePresent": true],
                delaySeconds: 0.2
            )
        }
    }

    private func scheduleWatchAutoRenewCheck() {
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 10) { [weak self] in
            self?.runWatchAutoReinstall(force: false)
        }
        watchRenewTimer = Timer.scheduledTimer(withTimeInterval: 6 * 3600, repeats: true) { [weak self] _ in
            self?.runWatchAutoReinstall(force: false)
        }
    }

    private func runWatchAutoReinstall(force: Bool) {
        let scriptPath = "/path/to/clone-app/scripts/auto-reinstall-watch.sh"
        guard FileManager.default.isExecutableFile(atPath: scriptPath) else { return }
        DispatchQueue.global(qos: .utility).async {
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/bin/bash")
            proc.arguments = force ? [scriptPath, "--force"] : [scriptPath]
            proc.standardInput = FileHandle.nullDevice
            try? proc.run()
        }
    }

    // MARK: - Menu Bar Status Item, Global Hotkey & Activity HUD

    private func setupMenuBarStatusItem() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        self.statusItem = item
        let menu = NSMenu(title: "My Assistants")

        let summaryItem = NSMenuItem(title: "Mac Access: Disabled", action: nil, keyEquivalent: "")
        summaryItem.isEnabled = false
        self.statusSummaryMenuItem = summaryItem
        menu.addItem(summaryItem)
        menu.addItem(.separator())

        let toggleItem = NSMenuItem(title: "Show / Hide My Assistants", action: #selector(toggleAssistantWindow(_:)), keyEquivalent: " ")
        toggleItem.keyEquivalentModifierMask = [.option]
        toggleItem.target = self
        menu.addItem(toggleItem)

        let stopItem = NSMenuItem(title: "Emergency Stop Mac Access", action: #selector(emergencyStopMacAccess(_:)), keyEquivalent: ".")
        stopItem.keyEquivalentModifierMask = [.command]
        stopItem.target = self
        menu.addItem(stopItem)

        menu.addItem(.separator())

        let pairItem = NSMenuItem(title: "Pair This Mac…", action: #selector(pairThisMac(_:)), keyEquivalent: "")
        pairItem.target = self
        menu.addItem(pairItem)

        let folderItem = NSMenuItem(title: "Approve Folder for Mac Access…", action: #selector(approveFolderForMacAccess(_:)), keyEquivalent: "")
        folderItem.target = self
        menu.addItem(folderItem)

        let watchItem = NSMenuItem(title: "Reinstall iPhone & Apple Watch Apps", action: #selector(refreshWatchAndPhoneAppsNow(_:)), keyEquivalent: "")
        watchItem.target = self
        menu.addItem(watchItem)

        let notifItem = NSMenuItem(title: "Send Test Notification", action: #selector(sendTestNotificationNow(_:)), keyEquivalent: "")
        notifItem.target = self
        menu.addItem(notifItem)

        menu.addItem(.separator())

        let quitItem = NSMenuItem(title: "Quit My Assistants", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        menu.addItem(quitItem)

        item.menu = menu
        updateStatusItemAppearance()
    }

    @objc private func handleCompanionStateChanged(_ notification: Notification) {
        updateStatusItemAppearance()
    }

    @objc private func handleCompanionActivity(_ notification: Notification) {
        updateStatusItemAppearance()
        guard let label = notification.userInfo?["label"] as? String, !label.isEmpty else { return }
        showActivityHUD(text: label)
    }

    private func updateStatusItemAppearance() {
        let s = companion.statusSummary()
        if let button = statusItem?.button {
            let symbolName = s.enabled ? "bolt.shield.fill" : "sparkles"
            if let img = NSImage(systemSymbolName: symbolName, accessibilityDescription: "My Assistants") {
                img.isTemplate = !s.enabled
                button.image = img
            } else {
                button.title = s.enabled ? "● AI" : "AI"
            }
            button.toolTip = s.enabled ? "My Assistants · Mac Access Active" : "My Assistants · Mac Access Standby"
        }
        if s.enabled && s.connected {
            statusSummaryMenuItem?.title = "Mac Access: Active (Online)"
        } else if s.connected {
            statusSummaryMenuItem?.title = "Mac Access: Standby (Disabled)"
        } else if s.paired {
            statusSummaryMenuItem?.title = "Mac Access: Paired (Relay Offline)"
        } else {
            statusSummaryMenuItem?.title = "Mac Access: Not Paired"
        }
    }

    private func registerGlobalHotKey() {
        // Global shortcut: Option + Space (avoids Siri/Spotlight Cmd+Space & Cmd+Shift+Space conflicts)
        var eventType = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        InstallEventHandler(
            GetApplicationEventTarget(),
            { _, _, userData -> OSStatus in
                guard let userData else { return noErr }
                let delegate = Unmanaged<AppDelegate>.fromOpaque(userData).takeUnretainedValue()
                DispatchQueue.main.async {
                    delegate.toggleAssistantWindow(nil)
                }
                return noErr
            },
            1,
            &eventType,
            selfPtr,
            nil
        )
        let hotKeyID = EventHotKeyID(signature: OSType(0x4D415354), id: 1) // 'MAST'
        RegisterEventHotKey(
            UInt32(kVK_Space),
            UInt32(optionKey),
            hotKeyID,
            GetApplicationEventTarget(),
            0,
            &hotKeyRef
        )
    }

    private func showActivityHUD(text: String) {
        if hudPanel == nil {
            let panel = NSPanel(
                contentRect: NSRect(x: 0, y: 0, width: 320, height: 42),
                styleMask: [.borderless, .nonactivatingPanel],
                backing: .buffered,
                defer: false
            )
            panel.isFloatingPanel = true
            panel.level = .statusBar
            panel.backgroundColor = .clear
            panel.isOpaque = false
            panel.hasShadow = true
            panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]

            let effect = NSVisualEffectView(frame: NSRect(x: 0, y: 0, width: 320, height: 42))
            effect.material = .hudWindow
            effect.state = .active
            effect.wantsLayer = true
            effect.layer?.cornerRadius = 21
            effect.layer?.masksToBounds = true

            let label = NSTextField(labelWithString: "")
            label.font = NSFont.systemFont(ofSize: 12.5, weight: .medium)
            label.textColor = .labelColor
            label.lineBreakMode = .byTruncatingTail
            label.frame = NSRect(x: 16, y: 11, width: 224, height: 20)
            effect.addSubview(label)

            let stopBtn = NSButton(title: "Stop", target: self, action: #selector(emergencyStopMacAccess(_:)))
            stopBtn.bezelStyle = .rounded
            stopBtn.font = NSFont.systemFont(ofSize: 11.5, weight: .semibold)
            stopBtn.contentTintColor = .systemRed
            stopBtn.frame = NSRect(x: 246, y: 7, width: 62, height: 28)
            effect.addSubview(stopBtn)

            panel.contentView = effect
            self.hudPanel = panel
            self.hudLabel = label
        }

        hudLabel?.stringValue = "⚡ \(text)"
        if let screen = NSScreen.main ?? NSScreen.screens.first, let panel = hudPanel {
            let visible = screen.visibleFrame
            let origin = NSPoint(x: visible.maxX - panel.frame.width - 16, y: visible.maxY - panel.frame.height - 12)
            panel.setFrameOrigin(origin)
            panel.orderFrontRegardless()
        }

        hudHideWorkItem?.cancel()
        let work = DispatchWorkItem { [weak self] in
            self?.hideActivityHUD()
        }
        hudHideWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.8, execute: work)
    }

    private func hideActivityHUD() {
        hudHideWorkItem?.cancel()
        hudHideWorkItem = nil
        hudPanel?.orderOut(nil)
    }

    func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        if menuItem.action == #selector(useThisMac(_:)) {
            menuItem.state = isUsingThisMac ? .on : .off
            return true
        }
        if menuItem.action == #selector(useCloudServer(_:)) {
            menuItem.state = isUsingThisMac ? .off : .on
            return true
        }
        return true
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        if let scheme = url.scheme?.lowercased(), !["http", "https", "about", "blob", "data", "javascript"].contains(scheme) {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        if navigationAction.shouldPerformDownload {
            decisionHandler(.download)
            return
        }
        // Keep in-app navigations (including sign-in redirects). Only user-clicked
        // links to a different site leave the app and open in Safari.
        if navigationAction.navigationType == .linkActivated && !isAppHost(url) && (url.scheme == "http" || url.scheme == "https") {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        let disposition = (navigationResponse.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition") ?? ""
        decisionHandler(disposition.lowercased().hasPrefix("attachment") || !navigationResponse.canShowMIMEType ? .download : .allow)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = URL(fileURLWithPath: suggestedFilename).lastPathComponent
        panel.canCreateDirectories = true
        panel.beginSheetModal(for: window) { result in
            guard result == .OK, let destination = panel.url else { completionHandler(nil); return }
            let temporary = destination.deletingLastPathComponent().appendingPathComponent(".assistant-download-" + UUID().uuidString + ".part")
            self.downloadTargets[ObjectIdentifier(download)] = (temporary, destination)
            completionHandler(temporary)
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let target = downloadTargets.removeValue(forKey: ObjectIdentifier(download)) else { return }
        do {
            if FileManager.default.fileExists(atPath: target.destination.path) {
                _ = try FileManager.default.replaceItemAt(target.destination, withItemAt: target.temporary)
            } else {
                try FileManager.default.moveItem(at: target.temporary, to: target.destination)
            }
        } catch {
            try? FileManager.default.removeItem(at: target.temporary)
            let alert = NSAlert()
            alert.messageText = "Could not save download"
            alert.informativeText = "The destination could not be written. Try downloading again to a different folder."
            alert.addButton(withTitle: "OK")
            alert.beginSheetModal(for: window)
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        if let target = downloadTargets.removeValue(forKey: ObjectIdentifier(download)) { try? FileManager.default.removeItem(at: target.temporary) }
        if (error as NSError).code == NSURLErrorCancelled { return }
        let alert = NSAlert()
        alert.messageText = "Download failed"
        alert.informativeText = "The file could not be saved. Please try the download again."
        alert.addButton(withTitle: "OK")
        alert.beginSheetModal(for: window)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url, (url.scheme == "http" || url.scheme == "https"), !isAppHost(url), navigationAction.targetFrame == nil, url.host != nil {
            // A direct popup to a foreign URL with a known target can still be
            // part of a sign-in flow; keep those in an in-app window.
        }
        configuration.websiteDataStore = .default()
        if #available(macOS 11.3, *) {
            configuration.mediaTypesRequiringUserActionForPlayback = []
        }
        let popup = WKWebView(frame: .zero, configuration: configuration)
        popup.navigationDelegate = self
        popup.uiDelegate = self
        popup.allowsBackForwardNavigationGestures = true
        let child = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 720, height: 640),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        child.title = "My Assistants"
        child.isReleasedWhenClosed = false
        child.delegate = self
        child.contentView = popup
        if let parent = window {
            let origin = NSPoint(x: parent.frame.midX - 360, y: parent.frame.midY - 320)
            child.setFrameOrigin(origin)
        } else {
            child.center()
        }
        child.makeKeyAndOrderFront(nil)
        popupWindows.append(child)
        if let url = navigationAction.request.url, url.scheme != "about" {
            popup.load(URLRequest(url: url))
        }
        return popup
    }

    func webViewDidClose(_ webView: WKWebView) {
        if let window = popupWindows.first(where: { $0.contentView === webView }) {
            window.close()
        }
    }

    @available(macOS 12.0, *)
    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        if origin.host == appHost || origin.host.hasSuffix("." + appHost) {
            decisionHandler(.grant)
        } else {
            decisionHandler(.deny)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = "My Assistants"
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        alert.beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = "My Assistants"
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        alert.beginSheetModal(for: window) { response in completionHandler(response == .alertFirstButtonReturn) }
    }

    func webView(_ webView: WKWebView, didReceiveServerRedirectForProvisionalNavigation navigation: WKNavigation!) {}

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let failure = error as NSError
        guard webView === self.webView, failure.domain == NSURLErrorDomain,
              failure.code != NSURLErrorCancelled else { return }
        showServerError(local: isUsingThisMac)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if webView === self.webView {
            AssistantNotificationBridge.shared.syncCookiesFromWebView()
            if let title = webView.title, !title.isEmpty {
                window.title = title
            }
        }
    }
}

func buildMenu() {
    let mainMenu = NSMenu()

    let appMenuItem = NSMenuItem()
    let appMenu = NSMenu()
    appMenu.addItem(withTitle: "About My Assistants", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
    appMenu.addItem(.separator())
    appMenu.addItem(withTitle: "Hide My Assistants", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
    let hideOthers = appMenu.addItem(withTitle: "Hide Others", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
    hideOthers.keyEquivalentModifierMask = [.command, .option]
    appMenu.addItem(withTitle: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
    appMenu.addItem(.separator())
    appMenu.addItem(withTitle: "Quit My Assistants", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    appMenuItem.submenu = appMenu
    mainMenu.addItem(appMenuItem)

    let fileMenuItem = NSMenuItem()
    let fileMenu = NSMenu(title: "File")
    fileMenu.addItem(withTitle: "Open in Safari", action: #selector(AppDelegate.openInSafari(_:)), keyEquivalent: "O")
    fileMenu.addItem(.separator())
    fileMenu.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
    fileMenuItem.submenu = fileMenu
    mainMenu.addItem(fileMenuItem)

    let editMenuItem = NSMenuItem()
    let editMenu = NSMenu(title: "Edit")
    editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
    editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
    editMenu.addItem(.separator())
    editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
    editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
    editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    editMenuItem.submenu = editMenu
    mainMenu.addItem(editMenuItem)

    let viewMenuItem = NSMenuItem()
    let viewMenu = NSMenu(title: "View")
    viewMenu.addItem(withTitle: "Reload", action: #selector(AppDelegate.reloadPage(_:)), keyEquivalent: "r")
    viewMenu.addItem(withTitle: "Back", action: #selector(AppDelegate.goBack(_:)), keyEquivalent: "[")
    viewMenu.addItem(withTitle: "Forward", action: #selector(AppDelegate.goForward(_:)), keyEquivalent: "]")
    viewMenuItem.submenu = viewMenu
    mainMenu.addItem(viewMenuItem)

    let serverMenuItem = NSMenuItem()
    let serverMenu = NSMenu(title: "Server")
    serverMenu.addItem(withTitle: "This Mac", action: #selector(AppDelegate.useThisMac(_:)), keyEquivalent: "")
    serverMenu.addItem(withTitle: "Cloud server", action: #selector(AppDelegate.useCloudServer(_:)), keyEquivalent: "")
    serverMenu.addItem(.separator())
    serverMenu.addItem(withTitle: "Pair This Mac…", action: #selector(AppDelegate.pairThisMac(_:)), keyEquivalent: "")
    serverMenu.addItem(withTitle: "Approve Folder for Mac Access…", action: #selector(AppDelegate.approveFolderForMacAccess(_:)), keyEquivalent: "")
    serverMenu.addItem(withTitle: "Reinstall iPhone & Apple Watch Apps", action: #selector(AppDelegate.refreshWatchAndPhoneAppsNow(_:)), keyEquivalent: "")
    serverMenu.addItem(withTitle: "Emergency Stop Mac Access", action: #selector(AppDelegate.emergencyStopMacAccess(_:)), keyEquivalent: ".")
    serverMenuItem.submenu = serverMenu
    mainMenu.addItem(serverMenuItem)

    let windowMenuItem = NSMenuItem()
    let windowMenu = NSMenu(title: "Window")
    windowMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
    windowMenu.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
    windowMenuItem.submenu = windowMenu
    mainMenu.addItem(windowMenuItem)

    NSApp.mainMenu = mainMenu
    NSApp.windowsMenu = windowMenu
}

if CommandLine.arguments.contains("--stdio-rpc") {
    let rpcCompanion = CompanionService(initialServerURL: savedServerURL())
    rpcCompanion.runStdioRpcLoop()
} else if CommandLine.arguments.contains("--companion-only") || ProcessInfo.processInfo.environment["MAC_COMPANION_HEADLESS"] == "1" {
    let headlessCompanion = CompanionService(initialServerURL: savedServerURL())
    withExtendedLifetime(headlessCompanion) {
        RunLoop.main.run()
    }
} else {
    let app = NSApplication.shared
    let delegate = AppDelegate()
    app.delegate = delegate
    app.setActivationPolicy(.regular)
    buildMenu()
    app.activate(ignoringOtherApps: true)
    app.run()
}
