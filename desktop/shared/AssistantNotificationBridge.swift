import AVFoundation
import Foundation
import UserNotifications
import WebKit
#if os(iOS)
import BackgroundTasks
import UIKit
#elseif os(macOS)
import AppKit
#endif

/// Shared native notification & inline-reply bridge for the iOS and macOS My Assistants apps.
/// Supports:
/// - Native `UNUserNotificationCenter` banners & sounds on iPhone and Mac
/// - Inline reply in the notification bar (`UNTextInputNotificationAction`)
/// - Inline Approve / Always Allow / Deny buttons for tool & action-gate approvals
/// - Background reply submission + waiting for the assistant's response so multi-turn
///   conversations can happen directly inside the iPhone Lock Screen / notification bar
/// - On-device local notification scheduling for synced Reminders & Proactive Check-ins
/// - iOS background task keep-alive while an assistant turn is actively running + `BGAppRefreshTask`
final class AssistantNotificationBridge: NSObject, WKScriptMessageHandler, UNUserNotificationCenterDelegate {
    static let shared = AssistantNotificationBridge()

    static let handlerName = "assistantNotifications"
    static let refreshTaskIdentifier = "com.example.myassistant.refresh"

    static let categoryMessage = "ASSISTANT_MESSAGE"
    static let categoryApproval = "ASSISTANT_APPROVAL"
    static let categoryQuestion = "ASSISTANT_QUESTION"

    static let actionReply = "REPLY_ACTION"
    static let actionAnswerQuestion = "ANSWER_QUESTION_ACTION"
    static let actionApprove = "APPROVE_ACTION"
    static let actionAlwaysAllow = "ALWAYS_ALLOW_ACTION"
    static let actionDeny = "DENY_ACTION"

    private static let enabledDefaultsKey = "AssistantNativeNotificationsEnabled"
    private static let promptedDefaultsKey = "AssistantNativeNotificationsPrompted"
    private static let sessionCookieDefaultsKey = "AssistantSavedSessionCookie"
    private static let serverOriginDefaultsKey = "AssistantSavedServerOrigin"
    private static let primaryBotIdDefaultsKey = "AssistantSavedPrimaryBotId"
    private static let primaryBotNameDefaultsKey = "AssistantSavedPrimaryBotName"
    private static let seenRowSeqDefaultsKey = "AssistantNotifSeenRowSeqByBot"
    private static let deliveredKeysDefaultsKey = "AssistantNotifDeliveredKeys"
    private static let lastNotifAtDefaultsKey = "AssistantNotifLastServerNotifAt"

    private weak var webView: WKWebView?
    private var serverURL: URL = URL(string: "https://YOUR_SERVER_HOST")!
    private var selectedBotId: String?
    private var isPageVisible: Bool = true
    private var isPageFocused: Bool = true
    private var botNames: [String: String] = [:]
    private var activeRunningBots: Set<String> = []
    private var awaitingReplyUntil: [String: Date] = [:]
    private var pollTimer: Timer?
    private var reminderSyncTimer: Timer?
    private var isPolling = false
    private let stateLock = NSLock()

    private var seenRowSeqByBot: [String: Int] = [:]
    private var deliveredKeys: [String] = []
    private var lastServerNotifAt: Int64 = 0

    #if os(iOS)
    private var bgTaskId: UIBackgroundTaskIdentifier = .invalid
    private var silentAudioPlayer: AVAudioPlayer?
    private var keepAliveTimeoutWork: DispatchWorkItem?
    private var didRegisterBGTask = false
    #endif

    var onSelectBotInApp: ((String) -> Void)?

    private override init() {
        super.init()
        if let savedOrigin = UserDefaults.standard.string(forKey: Self.serverOriginDefaultsKey),
           let url = URL(string: savedOrigin) {
            self.serverURL = url
        }
        if let savedSeq = UserDefaults.standard.dictionary(forKey: Self.seenRowSeqDefaultsKey) as? [String: Int] {
            self.seenRowSeqByBot = savedSeq
        }
        if let savedKeys = UserDefaults.standard.stringArray(forKey: Self.deliveredKeysDefaultsKey) {
            self.deliveredKeys = savedKeys
        }
        let savedNotifAt = UserDefaults.standard.object(forKey: Self.lastNotifAtDefaultsKey) as? NSNumber
        self.lastServerNotifAt = savedNotifAt?.int64Value ?? Int64(Date().timeIntervalSince1970 * 1000)
        if savedNotifAt == nil {
            UserDefaults.standard.set(NSNumber(value: self.lastServerNotifAt), forKey: Self.lastNotifAtDefaultsKey)
        }
    }

    var isEnabledByUser: Bool {
        get {
            if UserDefaults.standard.object(forKey: Self.enabledDefaultsKey) == nil {
                return true
            }
            return UserDefaults.standard.bool(forKey: Self.enabledDefaultsKey)
        }
        set {
            UserDefaults.standard.set(newValue, forKey: Self.enabledDefaultsKey)
            notifyWebStateChanged()
        }
    }

    // MARK: - Setup & Lifecycle

    func configure(serverURL: URL) {
        stateLock.lock()
        self.serverURL = serverURL
        stateLock.unlock()
        UserDefaults.standard.set(serverURL.AbsoluteOrigin, forKey: Self.serverOriginDefaultsKey)
        registerNotificationCategories()
    }

    func registerNotificationCategories() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self

        let replyAction = UNTextInputNotificationAction(
            identifier: Self.actionReply,
            title: "Reply",
            options: [],
            textInputButtonTitle: "Send",
            textInputPlaceholder: "Reply to assistant…"
        )

        let answerQuestionAction = UNTextInputNotificationAction(
            identifier: Self.actionAnswerQuestion,
            title: "Answer",
            options: [],
            textInputButtonTitle: "Send",
            textInputPlaceholder: "Type your answer…"
        )

        let approveAction = UNNotificationAction(
            identifier: Self.actionApprove,
            title: "Approve",
            options: []
        )

        let alwaysAllowAction = UNNotificationAction(
            identifier: Self.actionAlwaysAllow,
            title: "Always Allow",
            options: []
        )

        let denyAction = UNNotificationAction(
            identifier: Self.actionDeny,
            title: "Deny",
            options: [.destructive]
        )

        let messageCategory = UNNotificationCategory(
            identifier: Self.categoryMessage,
            actions: [replyAction],
            intentIdentifiers: [],
            options: [.customDismissAction]
        )

        let approvalCategory = UNNotificationCategory(
            identifier: Self.categoryApproval,
            actions: [approveAction, alwaysAllowAction, denyAction, replyAction],
            intentIdentifiers: [],
            options: [.customDismissAction]
        )

        let questionCategory = UNNotificationCategory(
            identifier: Self.categoryQuestion,
            actions: [answerQuestionAction, replyAction],
            intentIdentifiers: [],
            options: [.customDismissAction]
        )

        center.setNotificationCategories([messageCategory, approvalCategory, questionCategory])
    }

    func attach(to webView: WKWebView, serverURL: URL) {
        self.webView = webView
        configure(serverURL: serverURL)
        syncCookiesFromWebView()

        if !UserDefaults.standard.bool(forKey: Self.promptedDefaultsKey) {
            UserDefaults.standard.set(true, forKey: Self.promptedDefaultsKey)
            requestPermission { _ in }
        }

        startTimers()
    }

    private func startTimers() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.pollTimer?.invalidate()
            self.pollTimer = Timer.scheduledTimer(withTimeInterval: 3.5, repeats: true) { [weak self] _ in
                self?.periodicTick()
            }
            self.reminderSyncTimer?.invalidate()
            self.reminderSyncTimer = Timer.scheduledTimer(withTimeInterval: 45.0, repeats: true) { [weak self] _ in
                self?.syncRemindersAndCheckins()
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) { [weak self] in
                self?.syncCookiesFromWebView {
                    self?.pollServerState(isInitialSeed: false)
                    self?.syncRemindersAndCheckins()
                }
            }
        }
    }

    func requestPermission(completion: @escaping (Bool) -> Void) {
        registerNotificationCategories()
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound]) { [weak self] granted, _ in
            if granted {
                self?.isEnabledByUser = true
            }
            DispatchQueue.main.async {
                self?.notifyWebStateChanged()
                completion(granted)
            }
        }
    }

    #if os(iOS)
    func registerBackgroundRefreshTask() {
        guard !didRegisterBGTask else { return }
        didRegisterBGTask = true
        BGTaskScheduler.shared.register(forTaskWithIdentifier: Self.refreshTaskIdentifier, using: nil) { [weak self] task in
            guard let refreshTask = task as? BGAppRefreshTask else {
                task.setTaskCompleted(success: false)
                return
            }
            self?.handleAppRefresh(task: refreshTask)
        }
    }

    func scheduleBackgroundRefreshTask() {
        let request = BGAppRefreshTaskRequest(identifier: Self.refreshTaskIdentifier)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        try? BGTaskScheduler.shared.submit(request)
    }

    private func handleAppRefresh(task: BGAppRefreshTask) {
        scheduleBackgroundRefreshTask()
        let group = DispatchGroup()
        group.enter()
        pollServerState(isInitialSeed: false) {
            group.leave()
        }
        group.enter()
        syncRemindersAndCheckins {
            group.leave()
        }
        task.expirationHandler = { [weak self] in
            self?.stopBackgroundKeepAlive()
        }
        group.notify(queue: .main) {
            task.setTaskCompleted(success: true)
        }
    }

    func applicationDidEnterBackground() {
        syncCookiesFromWebView()
        scheduleBackgroundRefreshTask()
        syncRemindersAndCheckins()
        beginBackgroundWatchIfNeeded(forceWindowSeconds: hasActiveOrAwaitingTurn() ? 180 : 28)
    }

    func applicationDidBecomeActive() {
        stopBackgroundKeepAlive()
        UNUserNotificationCenter.current().setBadgeCount(0) { _ in }
        syncCookiesFromWebView { [weak self] in
            self?.pollServerState(isInitialSeed: false)
            self?.syncRemindersAndCheckins()
        }
    }
    #endif

    // MARK: - Background Keep-Alive During Active Assistant Turns (iOS)

    private func hasActiveOrAwaitingTurn() -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        let now = Date()
        awaitingReplyUntil = awaitingReplyUntil.filter { $0.value > now }
        return !activeRunningBots.isEmpty || !awaitingReplyUntil.isEmpty
    }

    private func markAwaitingReply(botId: String, durationSeconds: TimeInterval = 120) {
        guard !botId.isEmpty else { return }
        stateLock.lock()
        awaitingReplyUntil[botId] = Date().addingTimeInterval(durationSeconds)
        stateLock.unlock()
        #if os(iOS)
        DispatchQueue.main.async {
            if UIApplication.shared.applicationState != .active {
                self.beginBackgroundWatchIfNeeded(forceWindowSeconds: durationSeconds)
            }
        }
        #endif
    }

    private func clearAwaitingReply(botId: String) {
        stateLock.lock()
        awaitingReplyUntil.removeValue(forKey: botId)
        activeRunningBots.remove(botId)
        let stillActive = !activeRunningBots.isEmpty || !awaitingReplyUntil.isEmpty
        stateLock.unlock()
        #if os(iOS)
        if !stillActive {
            DispatchQueue.main.async {
                if UIApplication.shared.applicationState != .active {
                    self.stopSilentAudioKeepAlive()
                }
            }
        }
        #endif
    }

    #if os(iOS)
    private func beginBackgroundWatchIfNeeded(forceWindowSeconds: TimeInterval = 90) {
        DispatchQueue.main.async {
            if self.bgTaskId == .invalid {
                self.bgTaskId = UIApplication.shared.beginBackgroundTask(withName: "AssistantTurnWatcher") { [weak self] in
                    self?.stopBackgroundKeepAlive()
                }
            }
            if self.hasActiveOrAwaitingTurn() {
                self.startSilentAudioKeepAlive(maxDuration: min(max(forceWindowSeconds, 45), 180))
            }
        }
    }

    private func startSilentAudioKeepAlive(maxDuration: TimeInterval) {
        guard silentAudioPlayer == nil else { return }
        let session = AVAudioSession.sharedInstance()
        // Never disturb an active voice call (.playAndRecord)
        if session.category == .playAndRecord { return }
        do {
            try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
            try session.setActive(true, options: [])
            let wavData = Self.makeSilentWavData()
            let player = try AVAudioPlayer(data: wavData)
            player.volume = 0.0
            player.numberOfLoops = -1
            player.prepareToPlay()
            player.play()
            self.silentAudioPlayer = player

            keepAliveTimeoutWork?.cancel()
            let work = DispatchWorkItem { [weak self] in
                self?.stopSilentAudioKeepAlive()
            }
            keepAliveTimeoutWork = work
            DispatchQueue.main.asyncAfter(deadline: .now() + maxDuration, execute: work)
        } catch {
            // Silent fallback: beginBackgroundTask still gives ~30s execution
        }
    }

    private func stopSilentAudioKeepAlive() {
        keepAliveTimeoutWork?.cancel()
        keepAliveTimeoutWork = nil
        if let player = silentAudioPlayer {
            player.stop()
            silentAudioPlayer = nil
        }
    }

    private func stopBackgroundKeepAlive() {
        stopSilentAudioKeepAlive()
        if bgTaskId != .invalid {
            UIApplication.shared.endBackgroundTask(bgTaskId)
            bgTaskId = .invalid
        }
    }

    private static func makeSilentWavData() -> Data {
        let sampleRate: UInt32 = 8000
        let numSamples: UInt32 = 8000 // 1 second of 16-bit mono silence
        let dataSize: UInt32 = numSamples * 2
        let chunkSize: UInt32 = 36 + dataSize
        var data = Data()
        data.append(contentsOf: "RIFF".utf8)
        withUnsafeBytes(of: chunkSize.littleEndian) { data.append(contentsOf: $0) }
        data.append(contentsOf: "WAVEfmt ".utf8)
        let subchunk1Size: UInt32 = 16
        let audioFormat: UInt16 = 1
        let numChannels: UInt16 = 1
        let byteRate: UInt32 = sampleRate * 2
        let blockAlign: UInt16 = 2
        let bitsPerSample: UInt16 = 16
        withUnsafeBytes(of: subchunk1Size.littleEndian) { data.append(contentsOf: $0) }
        withUnsafeBytes(of: audioFormat.littleEndian) { data.append(contentsOf: $0) }
        withUnsafeBytes(of: numChannels.littleEndian) { data.append(contentsOf: $0) }
        withUnsafeBytes(of: sampleRate.littleEndian) { data.append(contentsOf: $0) }
        withUnsafeBytes(of: byteRate.littleEndian) { data.append(contentsOf: $0) }
        withUnsafeBytes(of: blockAlign.littleEndian) { data.append(contentsOf: $0) }
        withUnsafeBytes(of: bitsPerSample.littleEndian) { data.append(contentsOf: $0) }
        data.append(contentsOf: "data".utf8)
        withUnsafeBytes(of: dataSize.littleEndian) { data.append(contentsOf: $0) }
        data.append(Data(count: Int(dataSize)))
        return data
    }
    #endif

    // MARK: - Cookie & API Client

    func syncCookiesFromWebView(completion: (() -> Void)? = nil) {
        guard let webView else {
            completion?()
            return
        }
        let targetHost = currentServerURL().host ?? ""
        webView.configuration.websiteDataStore.httpCookieStore.getAllCookies { cookies in
            if let match = cookies.first(where: {
                $0.name == "grokbot_session" &&
                ($0.domain.trimmingCharacters(in: CharacterSet(charactersIn: ".")) == targetHost || targetHost.isEmpty)
            }) ?? cookies.first(where: { $0.name == "grokbot_session" }) {
                UserDefaults.standard.set(match.value, forKey: Self.sessionCookieDefaultsKey)
            }
            completion?()
        }
    }

    private func currentServerURL() -> URL {
        stateLock.lock()
        defer { stateLock.unlock() }
        return serverURL
    }

    private func savedSessionCookie() -> String? {
        return UserDefaults.standard.string(forKey: Self.sessionCookieDefaultsKey)
    }

    private func apiRequest(
        path: String,
        method: String = "GET",
        body: [String: Any]? = nil,
        headers: [String: String] = [:],
        completion: @escaping (Int, Any?) -> Void
    ) {
        let base = currentServerURL()
        guard let url = URL(string: path, relativeTo: base) else {
            completion(0, nil)
            return
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        request.httpMethod = method
        if let cookie = savedSessionCookie(), !cookie.isEmpty {
            request.setValue("grokbot_session=\(cookie)", forHTTPHeaderField: "Cookie")
        }
        for (k, v) in headers {
            request.setValue(v, forHTTPHeaderField: k)
        }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try? JSONSerialization.data(withJSONObject: body, options: [])
        }
        URLSession.shared.dataTask(with: request) { data, response, _ in
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard let data, !data.isEmpty else {
                completion(status, nil)
                return
            }
            let parsed = try? JSONSerialization.jsonObject(with: data, options: [])
            completion(status, parsed)
        }.resume()
    }

    // MARK: - Periodic Polling & Row Inspection

    private func periodicTick() {
        guard isEnabledByUser else { return }
        #if os(iOS)
        let inBackground = UIApplication.shared.applicationState != .active
        if inBackground || hasActiveOrAwaitingTurn() {
            pollServerState(isInitialSeed: false)
        }
        #elseif os(macOS)
        let appUnfocused = !NSApp.isActive || !(NSApp.mainWindow?.isVisible ?? false)
        if appUnfocused || hasActiveOrAwaitingTurn() {
            pollServerState(isInitialSeed: false)
        }
        #endif
    }

    func pollServerState(isInitialSeed: Bool, completion: (() -> Void)? = nil) {
        stateLock.lock()
        if isPolling {
            stateLock.unlock()
            completion?()
            return
        }
        isPolling = true
        stateLock.unlock()

        apiRequest(path: "/api/bots") { [weak self] status, payload in
            guard let self else {
                completion?()
                return
            }
            defer {
                self.stateLock.lock()
                self.isPolling = false
                self.stateLock.unlock()
            }
            guard status == 200, let dict = payload as? [String: Any],
                  let bots = dict["bots"] as? [[String: Any]] else {
                completion?()
                return
            }

            if let liveList = dict["live"] as? [[String: Any]] {
                self.stateLock.lock()
                self.activeRunningBots.removeAll()
                for item in liveList {
                    if let bid = item["botId"] as? String, (item["isRunning"] as? Bool) == true {
                        self.activeRunningBots.insert(bid)
                    }
                }
                self.stateLock.unlock()
            }

            let group = DispatchGroup()
            for bot in bots {
                guard let botId = bot["id"] as? String,
                      let name = bot["name"] as? String else { continue }
                let generation = (bot["generation"] as? Int) ?? 1
                let isPrimary = (bot["isPrimary"] as? Bool) ?? false
                self.stateLock.lock()
                self.botNames[botId] = name
                self.stateLock.unlock()
                if isPrimary {
                    UserDefaults.standard.set(botId, forKey: Self.primaryBotIdDefaultsKey)
                    UserDefaults.standard.set(name, forKey: Self.primaryBotNameDefaultsKey)
                }

                let seqKey = "\(botId):\(generation)"
                let knownSeq = self.seenSpec(for: seqKey)
                let unread = (bot["unread"] as? Int) ?? 0
                let isAwaiting = self.isBotAwaitingOrRunning(botId)

                // Fetch rows if this bot hasn't been seeded yet, has unread items, is active/awaiting, or is selected
                if knownSeq == nil || unread > 0 || isAwaiting || botId == self.selectedBotId {
                    group.enter()
                    self.apiRequest(path: "/api/bots/\(botId)/rows?limit=25") { rowStatus, rowPayload in
                        defer { group.leave() }
                        guard rowStatus == 200,
                              let rowDict = rowPayload as? [String: Any],
                              let rows = rowDict["rows"] as? [[String: Any]] else { return }
                        let gen = (rowDict["generation"] as? Int) ?? generation
                        self.processRows(botId: botId, botName: name, generation: gen, rows: rows, allowSeedNotify: isAwaiting && !isInitialSeed)
                    }
                }
            }

            // Also check /api/assistant/notifications for background job completion / failure / input alerts
            group.enter()
            self.apiRequest(path: "/api/assistant/notifications") { notifStatus, notifPayload in
                defer { group.leave() }
                guard notifStatus == 200,
                      let notifDict = notifPayload as? [String: Any],
                      let list = notifDict["notifications"] as? [[String: Any]] else { return }
                self.processServerNotifications(list)
            }

            group.notify(queue: .main) {
                completion?()
            }
        }
    }

    private func isBotAwaitingOrRunning(_ botId: String) -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        if activeRunningBots.contains(botId) { return true }
        if let until = awaitingReplyUntil[botId], until > Date() { return true }
        return false
    }

    private func seenSpec(for key: String) -> Int? {
        stateLock.lock()
        defer { stateLock.unlock() }
        return seenRowSeqByBot[key]
    }

    private func updateSeenSeq(for key: String, seq: Int) {
        stateLock.lock()
        let prev = seenRowSeqByBot[key] ?? 0
        if seq > prev {
            seenRowSeqByBot[key] = seq
            UserDefaults.standard.set(seenRowSeqByBot, forKey: Self.seenRowSeqDefaultsKey)
        }
        stateLock.unlock()
    }

    private func hasDelivered(_ key: String) -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return deliveredKeys.contains(key)
    }

    private func markDelivered(_ key: String) {
        stateLock.lock()
        if !deliveredKeys.contains(key) {
            deliveredKeys.append(key)
            if deliveredKeys.count > 250 {
                deliveredKeys.removeFirst(deliveredKeys.count - 250)
            }
            UserDefaults.standard.set(deliveredKeys, forKey: Self.deliveredKeysDefaultsKey)
        }
        stateLock.unlock()
    }

    private func processRows(botId: String, botName: String, generation: Int, rows: [[String: Any]], allowSeedNotify: Bool) {
        let seqKey = "\(botId):\(generation)"
        let existingBaseline = seenSpec(for: seqKey)

        if existingBaseline == nil && !allowSeedNotify {
            var maxSeq = 0
            for r in rows {
                if let s = r["seq"] as? Int, s > maxSeq { maxSeq = s }
            }
            updateSeenSeq(for: seqKey, seq: maxSeq)
            return
        }

        let baseline = existingBaseline ?? 0
        for row in rows {
            guard let seq = row["seq"] as? Int,
                  let body = row["body"] as? [String: Any],
                  let type = body["type"] as? String else { continue }

            if type == "message" {
                let role = (body["role"] as? String) ?? ""
                let streaming = (body["streaming"] as? Bool) ?? false
                let text = ((body["text"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if role == "user" {
                    updateSeenSeq(for: seqKey, seq: seq)
                    continue
                }
                guard role == "assistant", !streaming, !text.isEmpty else {
                    // Do not advance seenSeq past an actively-streaming assistant message!
                    continue
                }
                let deliveryKey = "msg:\(botId):\(generation):\(seq)"
                if seq > baseline && !hasDelivered(deliveryKey) {
                    updateSeenSeq(for: seqKey, seq: seq)
                    markDelivered(deliveryKey)
                    clearAwaitingReply(botId: botId)
                    if shouldPresentBanner(forBotId: botId) {
                        scheduleBanner(
                            identifier: deliveryKey,
                            title: botName,
                            subtitle: nil,
                            body: Self.cleanPreview(text),
                            category: Self.categoryMessage,
                            userInfo: [
                                "botId": botId,
                                "botName": botName,
                                "seq": seq,
                                "kind": "message",
                            ]
                        )
                    }
                } else if seq > baseline {
                    updateSeenSeq(for: seqKey, seq: seq)
                }
            } else if type == "card" {
                let cardKind = (body["card"] as? String) ?? ""
                let status = (body["status"] as? String) ?? ""
                guard status == "pending" else {
                    if seq > baseline { updateSeenSeq(for: seqKey, seq: seq) }
                    continue
                }
                let deliveryKey = "card:\(botId):\(generation):\(seq)"
                guard seq > baseline || !hasDelivered(deliveryKey) else { continue }
                updateSeenSeq(for: seqKey, seq: seq)
                if hasDelivered(deliveryKey) { continue }
                markDelivered(deliveryKey)
                clearAwaitingReply(botId: botId)

                if cardKind == "approval" || cardKind == "draft" {
                    let approvalId = (body["approvalId"] as? String) ?? ""
                    let title = (body["title"] as? String) ?? (cardKind == "draft" ? "Approve draft?" : "Approval required")
                    let detail = (body["detail"] as? String) ?? (body["text"] as? String) ?? ""
                    let combined = detail.isEmpty ? title : "\(title)\n\(detail)"
                    if shouldPresentBanner(forBotId: botId, isUrgentCard: true) {
                        scheduleBanner(
                            identifier: deliveryKey,
                            title: botName,
                            subtitle: "Approval Needed",
                            body: Self.cleanPreview(combined),
                            category: Self.categoryApproval,
                            userInfo: [
                                "botId": botId,
                                "botName": botName,
                                "approvalId": approvalId,
                                "cardSeq": seq,
                                "kind": "approval",
                            ]
                        )
                    }
                } else if cardKind == "question" {
                    let question = (body["question"] as? String) ?? "Your assistant has a question."
                    let options = (body["options"] as? [String]) ?? []
                    let bodyText = options.isEmpty ? question : "\(question)\nOptions: \(options.joined(separator: " · "))"
                    if shouldPresentBanner(forBotId: botId, isUrgentCard: true) {
                        scheduleBanner(
                            identifier: deliveryKey,
                            title: botName,
                            subtitle: "Question",
                            body: Self.cleanPreview(bodyText),
                            category: Self.categoryQuestion,
                            userInfo: [
                                "botId": botId,
                                "botName": botName,
                                "cardSeq": seq,
                                "kind": "question",
                            ]
                        )
                    }
                }
            } else if type == "notice" {
                if seq > baseline {
                    updateSeenSeq(for: seqKey, seq: seq)
                    let text = ((body["text"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let tone = (body["tone"] as? String) ?? "info"
                    let deliveryKey = "notice:\(botId):\(generation):\(seq)"
                    if !text.isEmpty && (text.hasPrefix("Reminder:") || tone == "warn" || tone == "error") && !hasDelivered(deliveryKey) {
                        markDelivered(deliveryKey)
                        if shouldPresentBanner(forBotId: botId, isUrgentCard: text.hasPrefix("Reminder:")) {
                            scheduleBanner(
                                identifier: deliveryKey,
                                title: botName,
                                subtitle: text.hasPrefix("Reminder:") ? "Reminder" : nil,
                                body: Self.cleanPreview(text),
                                category: Self.categoryMessage,
                                userInfo: [
                                    "botId": botId,
                                    "botName": botName,
                                    "seq": seq,
                                    "kind": "notice",
                                ]
                            )
                        }
                    }
                }
            } else {
                if seq > baseline {
                    updateSeenSeq(for: seqKey, seq: seq)
                }
            }
        }
    }

    private func processServerNotifications(_ list: [[String: Any]]) {
        var maxCreatedAt = lastServerNotifAt
        let primaryBotId = UserDefaults.standard.string(forKey: Self.primaryBotIdDefaultsKey) ?? ""
        let primaryBotName = UserDefaults.standard.string(forKey: Self.primaryBotNameDefaultsKey) ?? "My Assistants"

        for item in list {
            guard let id = item["id"] as? String,
                  let text = item["text"] as? String,
                  let kind = item["kind"] as? String else { continue }
            let createdAt = (item["created_at"] as? NSNumber)?.int64Value ?? 0
            let read = ((item["read"] as? Int) ?? 0) != 0
            if createdAt > maxCreatedAt { maxCreatedAt = createdAt }
            guard createdAt > lastServerNotifAt, !read else { continue }
            let deliveryKey = "jobnotif:\(id)"
            guard !hasDelivered(deliveryKey) else { continue }
            markDelivered(deliveryKey)

            // Skip if we already just delivered a row notification for this bot while active
            if !shouldPresentBanner(forBotId: primaryBotId, isUrgentCard: kind == "waiting_approval" || kind == "waiting_input") {
                continue
            }
            let subtitle: String
            switch kind {
            case "completed": subtitle = "Task Completed"
            case "failed": subtitle = "Task Failed"
            case "waiting_approval": subtitle = "Approval Needed"
            default: subtitle = "Assistant Update"
            }
            scheduleBanner(
                identifier: deliveryKey,
                title: primaryBotName,
                subtitle: subtitle,
                body: Self.cleanPreview(text),
                category: Self.categoryMessage,
                userInfo: [
                    "botId": primaryBotId,
                    "botName": primaryBotName,
                    "kind": "job",
                ]
            )
        }

        if maxCreatedAt > lastServerNotifAt {
            lastServerNotifAt = maxCreatedAt
            UserDefaults.standard.set(NSNumber(value: maxCreatedAt), forKey: Self.lastNotifAtDefaultsKey)
        }
    }

    private func shouldPresentBanner(forBotId botId: String, isUrgentCard: Bool = false, force: Bool = false) -> Bool {
        if force { return true }
        guard isEnabledByUser else { return false }

        #if os(iOS)
        var appActive = false
        if Thread.isMainThread {
            appActive = UIApplication.shared.applicationState == .active
        } else {
            DispatchQueue.main.sync {
                appActive = UIApplication.shared.applicationState == .active
            }
        }
        if !appActive || !isPageVisible {
            return true
        }
        // When the iPhone app is open in front of the user, still show banners for other bots or urgent cards
        if !botId.isEmpty && botId != selectedBotId {
            return true
        }
        return isUrgentCard && !isPageFocused
        #elseif os(macOS)
        var macFocused = false
        if Thread.isMainThread {
            macFocused = NSApp.isActive && (NSApp.mainWindow?.isVisible ?? false) && (NSApp.mainWindow?.isKeyWindow ?? false)
        } else {
            DispatchQueue.main.sync {
                macFocused = NSApp.isActive && (NSApp.mainWindow?.isVisible ?? false) && (NSApp.mainWindow?.isKeyWindow ?? false)
            }
        }
        if !macFocused || !isPageVisible || !isPageFocused {
            return true
        }
        if !botId.isEmpty && botId != selectedBotId {
            return true
        }
        return false
        #endif
    }

    private static func cleanPreview(_ text: String) -> String {
        let stripped = text
            .replacingOccurrences(of: #"\*\*(.*?)\*\*"#, with: "$1", options: .regularExpression)
            .replacingOccurrences(of: #"`([^`]+)`"#, with: "$1", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if stripped.count <= 360 { return stripped }
        return String(stripped.prefix(357)) + "…"
    }

    // MARK: - Scheduling Banners & Syncing On-Device Reminders / Check-ins

    func scheduleBanner(
        identifier: String,
        title: String,
        subtitle: String?,
        body: String,
        category: String = AssistantNotificationBridge.categoryMessage,
        userInfo: [String: Any] = [:],
        delaySeconds: TimeInterval = 0
    ) {
        let content = UNMutableNotificationContent()
        content.title = title
        if let subtitle, !subtitle.isEmpty {
            content.subtitle = subtitle
        }
        content.body = body
        content.sound = .default
        content.categoryIdentifier = category
        if let botId = userInfo["botId"] as? String, !botId.isEmpty {
            content.threadIdentifier = botId
        }
        content.userInfo = userInfo

        let trigger: UNNotificationTrigger? = delaySeconds > 0
            ? UNTimeIntervalNotificationTrigger(timeInterval: max(delaySeconds, 1), repeats: false)
            : nil
        let request = UNNotificationRequest(identifier: identifier, content: content, trigger: trigger)
        UNUserNotificationCenter.current().add(request, withCompletionHandler: nil)
    }

    func syncRemindersAndCheckins(completion: (() -> Void)? = nil) {
        guard isEnabledByUser else {
            completion?()
            return
        }
        let group = DispatchGroup()

        // 1. Sync scheduled reminders to on-device UNUserNotificationCenter triggers
        group.enter()
        apiRequest(path: "/api/assistant/reminders") { [weak self] status, payload in
            defer { group.leave() }
            guard let self, status == 200,
                  let dict = payload as? [String: Any],
                  let reminders = dict["reminders"] as? [[String: Any]] else { return }

            let center = UNUserNotificationCenter.current()
            center.getPendingNotificationRequests { existing in
                let prefix = "assistant.local.reminder."
                var validIds = Set<String>()
                let nowMs = Int64(Date().timeIntervalSince1970 * 1000)

                for rem in reminders {
                    guard let id = rem["id"] as? String,
                          let botId = rem["bot_id"] as? String,
                          let message = rem["message"] as? String else { continue }
                    let runAtMs = (rem["run_at"] as? NSNumber)?.int64Value ?? 0
                    guard runAtMs > nowMs + 1500 else { continue }

                    let reqId = prefix + id
                    validIds.insert(reqId)

                    self.stateLock.lock()
                    let botName = self.botNames[botId] ?? UserDefaults.standard.string(forKey: Self.primaryBotNameDefaultsKey) ?? "My Assistants"
                    self.stateLock.unlock()

                    let content = UNMutableNotificationContent()
                    content.title = botName
                    content.subtitle = "Reminder"
                    content.body = message
                    content.sound = .default
                    content.categoryIdentifier = Self.categoryMessage
                    content.threadIdentifier = botId
                    content.userInfo = [
                        "botId": botId,
                        "botName": botName,
                        "reminderId": id,
                        "kind": "reminder",
                        "forcePresent": true,
                    ]

                    let fireDate = Date(timeIntervalSince1970: Double(runAtMs) / 1000.0)
                    let comps = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute, .second], from: fireDate)
                    let trigger = UNCalendarNotificationTrigger(dateMatching: comps, repeats: false)
                    let request = UNNotificationRequest(identifier: reqId, content: content, trigger: trigger)
                    center.add(request, withCompletionHandler: nil)
                }

                let stale = existing
                    .map(\.identifier)
                    .filter { $0.hasPrefix(prefix) && !validIds.contains($0) }
                if !stale.isEmpty {
                    center.removePendingNotificationRequests(withIdentifiers: stale)
                }
            }
        }

        // 2. Sync daily proactive check-in slots
        group.enter()
        apiRequest(path: "/api/assistant/daily-summary") { status, payload in
            defer { group.leave() }
            guard status == 200,
                  let dict = payload as? [String: Any],
                  let summary = dict["summary"] as? [String: Any] else { return }

            let enabled = (summary["enabled"] as? Bool) ?? false
            let times = (summary["times"] as? [String]) ?? []
            let primaryBotId = UserDefaults.standard.string(forKey: Self.primaryBotIdDefaultsKey) ?? ""
            let primaryBotName = UserDefaults.standard.string(forKey: Self.primaryBotNameDefaultsKey) ?? "My Assistants"

            let center = UNUserNotificationCenter.current()
            center.getPendingNotificationRequests { existing in
                let prefix = "assistant.local.checkin."
                let oldCheckins = existing.map(\.identifier).filter { $0.hasPrefix(prefix) }
                if !oldCheckins.isEmpty {
                    center.removePendingNotificationRequests(withIdentifiers: oldCheckins)
                }
                guard enabled, !primaryBotId.isEmpty else { return }

                for timeStr in times {
                    let parts = timeStr.split(separator: ":")
                    guard parts.count == 2,
                          let hour = Int(parts[0]),
                          let minute = Int(parts[1]) else { continue }
                    var comps = DateComponents()
                    comps.hour = hour
                    comps.minute = minute

                    let content = UNMutableNotificationContent()
                    content.title = primaryBotName
                    content.subtitle = "Daily Check-in"
                    content.body = "Ready for your check-in. Pull down to ask or reply directly."
                    content.sound = .default
                    content.categoryIdentifier = Self.categoryMessage
                    content.threadIdentifier = primaryBotId
                    content.userInfo = [
                        "botId": primaryBotId,
                        "botName": primaryBotName,
                        "kind": "checkin",
                        "forcePresent": true,
                    ]
                    let trigger = UNCalendarNotificationTrigger(dateMatching: comps, repeats: true)
                    let req = UNNotificationRequest(identifier: "\(prefix)\(timeStr)", content: content, trigger: trigger)
                    center.add(req, withCompletionHandler: nil)
                }
            }
        }

        group.notify(queue: .main) {
            completion?()
        }
    }

    // MARK: - UNUserNotificationCenterDelegate (Foreground Display & Inline Bar Replies)

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        let info = notification.request.content.userInfo
        let forcePresent = (info["forcePresent"] as? Bool) ?? false
        let botId = (info["botId"] as? String) ?? ""
        if forcePresent || shouldPresentBanner(forBotId: botId, isUrgentCard: true) {
            completionHandler([.banner, .list, .sound])
        } else {
            completionHandler([])
        }
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let info = response.notification.request.content.userInfo
        let botId = (info["botId"] as? String)
            ?? selectedBotId
            ?? UserDefaults.standard.string(forKey: Self.primaryBotIdDefaultsKey)
            ?? ""
        let botName = (info["botName"] as? String)
            ?? botNames[botId]
            ?? UserDefaults.standard.string(forKey: Self.primaryBotNameDefaultsKey)
            ?? "My Assistants"
        let approvalId = (info["approvalId"] as? String) ?? ""
        let cardSeq = (info["cardSeq"] as? Int) ?? 0
        let actionId = response.actionIdentifier

        // 1. Default tap on notification banner -> open app & focus that bot
        if actionId == UNNotificationDefaultActionIdentifier {
            DispatchQueue.main.async {
                if !botId.isEmpty {
                    self.selectBotInWebView(botId)
                    self.onSelectBotInApp?(botId)
                }
                #if os(macOS)
                NSApp.activate(ignoringOtherApps: true)
                NSApp.mainWindow?.makeKeyAndOrderFront(nil)
                #endif
            }
            completionHandler()
            return
        }

        if actionId == UNNotificationDismissActionIdentifier {
            completionHandler()
            return
        }

        #if os(iOS)
        beginBackgroundWatchIfNeeded(forceWindowSeconds: 120)
        #endif

        // 2. Inline Text Reply from iPhone / Mac Notification Bar
        if actionId == Self.actionReply || actionId == Self.actionAnswerQuestion {
            let textResponse = response as? UNTextInputNotificationResponse
            let replyText = (textResponse?.userText ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !replyText.isEmpty else {
                completionHandler()
                return
            }

            resolveTargetBotId(preferred: botId) { [weak self] targetBotId in
                guard let self, !targetBotId.isEmpty else {
                    completionHandler()
                    return
                }
                self.markAwaitingReply(botId: targetBotId, durationSeconds: 120)

                let endpoint: String
                let payload: [String: Any]
                if actionId == Self.actionAnswerQuestion && cardSeq > 0 {
                    endpoint = "/api/bots/\(targetBotId)/cards/\(cardSeq)/answer"
                    payload = ["answer": replyText]
                } else {
                    endpoint = "/api/bots/\(targetBotId)/messages"
                    payload = ["text": replyText]
                }

                self.apiRequest(path: endpoint, method: "POST", body: payload) { status, resp in
                    guard status >= 200 && status < 300 else {
                        self.scheduleBanner(
                            identifier: "reply-err-\(UUID().uuidString)",
                            title: botName,
                            subtitle: "Could not send reply",
                            body: "Open My Assistants to sign in and try again.",
                            category: Self.categoryMessage,
                            userInfo: ["botId": targetBotId, "botName": botName, "forcePresent": true]
                        )
                        completionHandler()
                        return
                    }

                    var sentSeq = 0
                    if let dict = resp as? [String: Any],
                       let row = dict["row"] as? [String: Any],
                       let s = row["seq"] as? Int {
                        sentSeq = s
                        let gen = (row["generation"] as? Int) ?? 1
                        self.updateSeenSeq(for: "\(targetBotId):\(gen)", seq: s)
                    }

                    DispatchQueue.main.async {
                        self.refreshBotInWebView(targetBotId)
                    }

                    self.awaitAssistantTurnAndNotify(
                        botId: targetBotId,
                        botName: botName,
                        minimumSeq: sentSeq,
                        maxWaitSeconds: 24.0
                    ) {
                        completionHandler()
                    }
                }
            }
            return
        }

        // 3. Approve / Always Allow / Deny buttons in Notification Banner
        if actionId == Self.actionApprove || actionId == Self.actionAlwaysAllow || actionId == Self.actionDeny {
            guard !approvalId.isEmpty else {
                completionHandler()
                return
            }
            let decision: String
            switch actionId {
            case Self.actionApprove: decision = "allow"
            case Self.actionAlwaysAllow: decision = "always"
            default: decision = "deny"
            }

            if !botId.isEmpty {
                markAwaitingReply(botId: botId, durationSeconds: 120)
            }

            apiRequest(path: "/api/approvals/\(approvalId)", method: "POST", body: ["decision": decision]) { [weak self] status, _ in
                guard let self else {
                    completionHandler()
                    return
                }
                DispatchQueue.main.async {
                    if !botId.isEmpty {
                        self.refreshBotInWebView(botId)
                    }
                }
                guard status >= 200 && status < 300, !botId.isEmpty else {
                    completionHandler()
                    return
                }
                self.awaitAssistantTurnAndNotify(
                    botId: botId,
                    botName: botName,
                    minimumSeq: cardSeq,
                    maxWaitSeconds: 24.0
                ) {
                    completionHandler()
                }
            }
            return
        }

        completionHandler()
    }

    private func resolveTargetBotId(preferred: String, completion: @escaping (String) -> Void) {
        if !preferred.isEmpty {
            completion(preferred)
            return
        }
        if let saved = UserDefaults.standard.string(forKey: Self.primaryBotIdDefaultsKey), !saved.isEmpty {
            completion(saved)
            return
        }
        apiRequest(path: "/api/bots") { status, payload in
            guard status == 200,
                  let dict = payload as? [String: Any],
                  let bots = dict["bots"] as? [[String: Any]],
                  let first = bots.first(where: { ($0["isPrimary"] as? Bool) == true }) ?? bots.first,
                  let id = first["id"] as? String else {
                completion("")
                return
            }
            UserDefaults.standard.set(id, forKey: Self.primaryBotIdDefaultsKey)
            if let name = first["name"] as? String {
                UserDefaults.standard.set(name, forKey: Self.primaryBotNameDefaultsKey)
            }
            completion(id)
        }
    }

    /// Polls the conversation after an inline notification reply or approval so the assistant's
    /// answer pops up as a new notification banner right away.
    private func awaitAssistantTurnAndNotify(
        botId: String,
        botName: String,
        minimumSeq: Int,
        maxWaitSeconds: TimeInterval,
        completion: @escaping () -> Void
    ) {
        let deadline = Date().addingTimeInterval(maxWaitSeconds)

        func step() {
            apiRequest(path: "/api/bots/\(botId)/rows?limit=15") { [weak self] status, payload in
                guard let self else {
                    completion()
                    return
                }
                var deliveredNewReply = false
                if status == 200,
                   let dict = payload as? [String: Any],
                   let rows = dict["rows"] as? [[String: Any]] {
                    let gen = (dict["generation"] as? Int) ?? 1
                    let seqKey = "\(botId):\(gen)"
                    let beforeSeq = max(self.seenSpec(for: seqKey) ?? 0, minimumSeq)

                    self.processRows(botId: botId, botName: botName, generation: gen, rows: rows, allowSeedNotify: true)

                    let afterSeq = self.seenSpec(for: seqKey) ?? 0
                    if afterSeq > beforeSeq {
                        // Check if any row > beforeSeq was a finished assistant message or pending card
                        for r in rows {
                            guard let s = r["seq"] as? Int, s > beforeSeq,
                                  let b = r["body"] as? [String: Any],
                                  let t = b["type"] as? String else { continue }
                            if t == "message",
                               (b["role"] as? String) == "assistant",
                               (b["streaming"] as? Bool) != true,
                               !((b["text"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                deliveredNewReply = true
                            } else if t == "card", (b["status"] as? String) == "pending" {
                                deliveredNewReply = true
                            }
                        }
                    }
                }

                if deliveredNewReply || Date() >= deadline {
                    completion()
                    return
                }
                DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 1.25) {
                    step()
                }
            }
        }

        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 1.0) {
            step()
        }
    }

    // MARK: - WebView JS Bridge

    private func selectBotInWebView(_ botId: String) {
        guard let webView, !botId.isEmpty else { return }
        let js = """
        (function(id) {
          try {
            localStorage.setItem('grokbot.selectedBot', id);
            if (window.__assistantSelectBot) { window.__assistantSelectBot(id); return; }
          } catch (e) {}
          window.location.href = '/?bot=' + encodeURIComponent(id);
        })(\(Self.jsString(botId)));
        """
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    private func refreshBotInWebView(_ botId: String) {
        guard let webView, !botId.isEmpty else { return }
        let js = "window.__assistantRefreshBotFromNative && window.__assistantRefreshBotFromNative(\(Self.jsString(botId)));"
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    func notifyWebStateChanged() {
        getStatusPayload { [weak self] payload in
            guard let self, let webView = self.webView,
                  let data = try? JSONSerialization.data(withJSONObject: payload),
                  let json = String(data: data, encoding: .utf8) else { return }
            let js = """
            window.__ASSISTANT_NATIVE_NOTIF_STATE__ = \(json);
            window.dispatchEvent(new CustomEvent('assistant-native-notifications-updated', { detail: \(json) }));
            """
            DispatchQueue.main.async {
                webView.evaluateJavaScript(js, completionHandler: nil)
            }
        }
    }

    private func getStatusPayload(completion: @escaping ([String: Any]) -> Void) {
        UNUserNotificationCenter.current().getNotificationSettings { [weak self] settings in
            guard let self else { return }
            let perm: String
            switch settings.authorizationStatus {
            case .authorized, .provisional, .ephemeral: perm = "granted"
            case .denied: perm = "denied"
            case .notDetermined: perm = "prompt"
            @unknown default: perm = "prompt"
            }
            let enabled = (perm == "granted") && self.isEnabledByUser
            #if os(iOS)
            let platform = "ios"
            #else
            let platform = "macos"
            #endif
            completion([
                "supported": true,
                "native": true,
                "platform": platform,
                "permission": perm,
                "enabled": enabled,
            ])
        }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == Self.handlerName else { return }
        guard let dict = message.body as? [String: Any],
              let type = dict["type"] as? String else { return }
        let reqId = dict["reqId"] as? String

        switch type {
        case "getStatus":
            syncCookiesFromWebView()
            getStatusPayload { [weak self] status in
                self?.replyToJS(reqId: reqId, result: status)
            }

        case "enable":
            syncCookiesFromWebView()
            UNUserNotificationCenter.current().getNotificationSettings { [weak self] settings in
                guard let self else { return }
                if settings.authorizationStatus == .notDetermined {
                    self.requestPermission { granted in
                        self.getStatusPayload { st in
                            if !granted {
                                var errSt = st
                                errSt["error"] = "Enable notifications for My Assistants in System Settings → Notifications."
                                self.replyToJS(reqId: reqId, result: errSt)
                            } else {
                                self.syncRemindersAndCheckins()
                                self.replyToJS(reqId: reqId, result: st)
                            }
                        }
                    }
                } else if settings.authorizationStatus == .denied {
                    self.getStatusPayload { st in
                        var errSt = st
                        errSt["error"] = "Notifications are turned off in your device’s Settings → Notifications → My Assistants."
                        self.replyToJS(reqId: reqId, result: errSt)
                    }
                } else {
                    self.isEnabledByUser = true
                    self.syncRemindersAndCheckins()
                    self.getStatusPayload { st in
                        self.replyToJS(reqId: reqId, result: st)
                    }
                }
            }

        case "disable":
            isEnabledByUser = false
            UNUserNotificationCenter.current().removeAllPendingNotificationRequests()
            getStatusPayload { [weak self] st in
                self?.replyToJS(reqId: reqId, result: st)
            }

        case "test":
            syncCookiesFromWebView()
            requestPermission { [weak self] granted in
                guard let self else { return }
                guard granted else {
                    self.replyToJS(reqId: reqId, result: ["ok": false, "error": "Allow notifications in Settings first."])
                    return
                }
                let botId = (dict["botId"] as? String)
                    ?? self.selectedBotId
                    ?? UserDefaults.standard.string(forKey: Self.primaryBotIdDefaultsKey)
                    ?? ""
                let botName = self.botNames[botId]
                    ?? UserDefaults.standard.string(forKey: Self.primaryBotNameDefaultsKey)
                    ?? "My Assistants"
                self.scheduleBanner(
                    identifier: "assistant-test-\(UUID().uuidString)",
                    title: botName,
                    subtitle: "Inline Reply Ready",
                    body: "Notifications are working! Pull down or long-press this banner to type a reply right from the notification bar.",
                    category: Self.categoryMessage,
                    userInfo: [
                        "botId": botId,
                        "botName": botName,
                        "kind": "test",
                        "forcePresent": true,
                    ],
                    delaySeconds: 0.5
                )
                self.replyToJS(reqId: reqId, result: ["ok": true])
            }

        case "pageState":
            if let sel = dict["selectedBotId"] as? String, !sel.isEmpty {
                selectedBotId = sel
            }
            if let vis = dict["visible"] as? Bool {
                isPageVisible = vis
            }
            if let foc = dict["focused"] as? Bool {
                isPageFocused = foc
            }

        case "userSentMessage":
            syncCookiesFromWebView()
            if let botId = dict["botId"] as? String, !botId.isEmpty {
                markAwaitingReply(botId: botId, durationSeconds: 150)
            }

        case "syncReminders":
            syncCookiesFromWebView { [weak self] in
                self?.syncRemindersAndCheckins()
            }

        case "sseEvent":
            guard let ev = dict["event"] as? [String: Any],
                  let evType = ev["type"] as? String else { return }
            if evType == "rows",
               let botId = ev["botId"] as? String,
               let rows = ev["rows"] as? [[String: Any]] {
                let gen = (ev["generation"] as? Int) ?? 1
                stateLock.lock()
                let name = botNames[botId] ?? UserDefaults.standard.string(forKey: Self.primaryBotNameDefaultsKey) ?? "My Assistants"
                stateLock.unlock()
                processRows(botId: botId, botName: name, generation: gen, rows: rows, allowSeedNotify: true)
            } else if evType == "live",
                      let state = ev["state"] as? [String: Any],
                      let botId = state["botId"] as? String {
                let running = (state["isRunning"] as? Bool) ?? false
                stateLock.lock()
                if running { activeRunningBots.insert(botId) }
                else { activeRunningBots.remove(botId) }
                stateLock.unlock()
            } else if evType == "bot",
                      let bot = ev["bot"] as? [String: Any],
                      let botId = bot["id"] as? String,
                      let name = bot["name"] as? String {
                stateLock.lock()
                botNames[botId] = name
                stateLock.unlock()
            } else if evType == "tasks" {
                pollServerState(isInitialSeed: false)
            }

        default:
            break
        }
    }

    private func replyToJS(reqId: String?, result: [String: Any]) {
        guard let reqId, let webView,
              let data = try? JSONSerialization.data(withJSONObject: result),
              let json = String(data: data, encoding: .utf8) else { return }
        let js = "window.__assistantNotifResolve && window.__assistantNotifResolve(\(Self.jsString(reqId)), \(json));"
        DispatchQueue.main.async {
            webView.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private static func jsString(_ value: String) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: [value]),
              let arr = String(data: data, encoding: .utf8),
              arr.count >= 2 else { return "\"\"" }
        return String(arr.dropFirst().dropLast())
    }

    // MARK: - Injected WKUserScript

    static var userScript: WKUserScript {
        let source = #"""
        (function() {
          if (window.__ASSISTANT_NATIVE_NOTIFICATIONS__) return;
          window.__ASSISTANT_NATIVE_NOTIFICATIONS__ = true;

          const pending = new Map();
          let seq = 0;

          function callNative(type, extra) {
            return new Promise((resolve) => {
              const reqId = 'notif_' + (++seq) + '_' + Date.now();
              pending.set(reqId, resolve);
              try {
                window.webkit.messageHandlers.assistantNotifications.postMessage(Object.assign({ type, reqId }, extra || {}));
              } catch (e) {
                pending.delete(reqId);
                resolve({ error: String(e) });
              }
              setTimeout(() => {
                if (pending.has(reqId)) {
                  pending.delete(reqId);
                  resolve({ error: 'Timed out' });
                }
              }, 10000);
            });
          }

          function postNative(type, extra) {
            try {
              window.webkit.messageHandlers.assistantNotifications.postMessage(Object.assign({ type }, extra || {}));
            } catch (e) {}
          }

          window.__assistantNotifResolve = function(reqId, payload) {
            const fn = pending.get(reqId);
            if (fn) {
              pending.delete(reqId);
              fn(payload);
            }
          };

          window.AssistantNativeNotifications = {
            getStatus: () => callNative('getStatus'),
            enable: () => callNative('enable'),
            disable: () => callNative('disable'),
            sendTest: () => callNative('test', { botId: localStorage.getItem('grokbot.selectedBot') || '' }),
            syncReminders: () => postNative('syncReminders'),
          };

          function reportPageState() {
            postNative('pageState', {
              selectedBotId: localStorage.getItem('grokbot.selectedBot') || '',
              visible: document.visibilityState === 'visible',
              focused: document.hasFocus(),
            });
          }

          window.addEventListener('focus', reportPageState);
          window.addEventListener('blur', reportPageState);
          document.addEventListener('visibilitychange', reportPageState);
          setInterval(reportPageState, 2500);
          setTimeout(reportPageState, 500);

          // Intercept EventSource so real-time SSE events are forwarded immediately to the native notification engine
          const OrigEventSource = window.EventSource;
          if (OrigEventSource) {
            window.EventSource = function(url, dict) {
              const es = new OrigEventSource(url, dict);
              if (String(url).includes('/api/events')) {
                es.addEventListener('message', function(ev) {
                  try {
                    const parsed = JSON.parse(ev.data);
                    if (parsed && parsed.type && parsed.type !== 'ping' && parsed.type !== 'hello') {
                      postNative('sseEvent', { event: parsed });
                    }
                  } catch (e) {}
                });
              }
              return es;
            };
            window.EventSource.prototype = OrigEventSource.prototype;
            window.EventSource.CONNECTING = OrigEventSource.CONNECTING;
            window.EventSource.OPEN = OrigEventSource.OPEN;
            window.EventSource.CLOSED = OrigEventSource.CLOSED;
          }

          // Intercept fetch to detect when user sends a message or updates reminders/check-ins
          const origFetch = window.fetch;
          if (origFetch) {
            window.fetch = function(input, init) {
              try {
                const url = typeof input === 'string' ? input : (input && input.url) || '';
                const method = ((init && init.method) || 'GET').toUpperCase();
                if (method === 'POST') {
                  const msgMatch = url.match(/\/api\/bots\/([^/]+)\/(messages|cards\/\d+\/answer)/);
                  if (msgMatch) {
                    postNative('userSentMessage', { botId: decodeURIComponent(msgMatch[1]) });
                  }
                }
                if (url.includes('/reminders') || url.includes('/daily-summary') || (method === 'POST' && url.includes('/messages'))) {
                  setTimeout(() => postNative('syncReminders'), 1500);
                }
              } catch (e) {}
              return origFetch.apply(this, arguments);
            };
          }

          // Helper for native inline-reply to refresh the active conversation in the web UI
          window.__assistantRefreshBotFromNative = function(botId) {
            try {
              window.dispatchEvent(new CustomEvent('assistant-native-reply-sent', { detail: { botId } }));
            } catch (e) {}
          };

          // Automatically upgrade the Settings -> Notifications card if the page's bundle is showing the Web Push fallback
          function upgradeLegacyPushSettingsCard() {
            const labels = document.querySelectorAll('.cfg-section__label');
            for (const label of labels) {
              if ((label.textContent || '').trim() !== 'Notifications') continue;
              const section = label.closest('.cfg-section');
              if (!section || section.dataset.nativeNotifUpgraded === '1') continue;
              const sub = section.querySelector('.cfg-row__sub');
              if (!sub) continue;
              const text = (sub.textContent || '').trim();
              if (!text.includes('doesn’t support Web Push') && !text.includes("doesn't support Web Push")) continue;

              section.dataset.nativeNotifUpgraded = '1';
              const row = section.querySelector('.cfg-row');
              const card = section.querySelector('.cfg-card');
              const hint = section.querySelector('.cfg-field__hint:not(.push-note)');
              if (hint) {
                hint.textContent = 'Native notifications support inline replies and Approve / Deny actions directly from the notification bar.';
              }

              const btnToggle = document.createElement('button');
              btnToggle.type = 'button';
              btnToggle.className = 'cfg-btn cfg-btn--primary';
              btnToggle.textContent = 'Checking…';

              const btnTest = document.createElement('button');
              btnTest.type = 'button';
              btnTest.className = 'cfg-btn cfg-btn--secondary';
              btnTest.textContent = 'Test';
              btnTest.style.display = 'none';

              let noteEl = card.querySelector('.push-note');
              if (!noteEl) {
                noteEl = document.createElement('div');
                noteEl.className = 'cfg-field__hint push-note';
                noteEl.setAttribute('role', 'status');
                noteEl.style.display = 'none';
                card.appendChild(noteEl);
              }

              function setNote(msg) {
                if (!noteEl) return;
                noteEl.textContent = msg || '';
                noteEl.style.display = msg ? '' : 'none';
              }

              let currentEnabled = false;
              async function syncUI() {
                const st = await window.AssistantNativeNotifications.getStatus();
                currentEnabled = Boolean(st && st.enabled);
                sub.textContent = currentEnabled
                  ? 'On. You’ll receive native banners with inline reply for messages, approvals, reminders and tasks.'
                  : 'Off on this device.';
                btnToggle.className = 'cfg-btn ' + (currentEnabled ? 'cfg-btn--secondary' : 'cfg-btn--primary');
                btnToggle.textContent = currentEnabled ? 'Turn off' : 'Turn on notifications';
                btnTest.style.display = currentEnabled ? '' : 'none';
              }

              btnToggle.addEventListener('click', async () => {
                btnToggle.disabled = true;
                setNote('');
                const res = currentEnabled
                  ? await window.AssistantNativeNotifications.disable()
                  : await window.AssistantNativeNotifications.enable();
                btnToggle.disabled = false;
                await syncUI();
                if (res && res.error) setNote(res.error);
                else setNote(currentEnabled ? 'Notifications turned on for this device.' : 'Notifications turned off for this device.');
              });

              btnTest.addEventListener('click', async () => {
                btnTest.disabled = true;
                setNote('');
                const res = await window.AssistantNativeNotifications.sendTest();
                btnTest.disabled = false;
                if (res && res.error) setNote(res.error);
                else setNote('Test notification sent — pull down or long-press the banner to test inline reply.');
              });

              if (row) {
                row.appendChild(btnToggle);
                row.appendChild(btnTest);
              }
              window.addEventListener('assistant-native-notifications-updated', syncUI);
              syncUI();
            }
          }

          const obs = new MutationObserver(() => upgradeLegacyPushSettingsCard());
          if (document.documentElement) {
            obs.observe(document.documentElement, { childList: true, subtree: true });
          }
          window.addEventListener('DOMContentLoaded', upgradeLegacyPushSettingsCard);
        })();
        """#
        return WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true)
    }
}

private extension URL {
    var AbsoluteOrigin: String {
        guard let scheme = self.scheme, let host = self.host else { return self.absoluteString }
        if let port = self.port {
            return "\(scheme)://\(host):\(port)"
        }
        return "\(scheme)://\(host)"
    }
}
