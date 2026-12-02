import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import Foundation
import Network
import Vision
import WebKit

/// Native macOS Companion Service providing permissioned, default-off access
/// to approved folders, bounded shell commands, app/browser launch, and
/// TCC-checked screen capture / input over an outbound WebSocket relay.
final class CompanionService: NSObject, WKScriptMessageHandler {
    static let scriptHandlerName = "assistantMacCompanion"
    static let stateChangedNotification = Notification.Name("AssistantCompanionStateChanged")
    static let activityNotification = Notification.Name("AssistantCompanionActivity")

    private let stateLock = NSLock()
    private let listenerQueue = DispatchQueue(label: "assistant.companion.listener")
    private let workerQueue = DispatchQueue(label: "assistant.companion.worker", attributes: .concurrent)
    private let relayQueue = DispatchQueue(label: "assistant.companion.relay")
    private let cuaDriver = CuaDriver()

    private var listener: NWListener?
    private let supportDir: URL
    private let localTokenURL: URL
    private let stateFileURL: URL
    private let localPort: UInt16

    private var enabled: Bool = false
    private var permissions: [String: Bool] = CompanionService.defaultPermissions()
    private var approvedRoots: [URL] = []

    /// Map of server origin -> stored pairing credential
    private var pairedCredentials: [String: PairedDeviceRecord] = [:]
    private var activeServerURL: URL

    private var relaySession: URLSession?
    private var relayTask: URLSessionWebSocketTask?
    private var relayConnected: Bool = false
    private var reconnectAttempt: Int = 0
    private var reconnectWorkItem: DispatchWorkItem?
    private var heartbeatTimer: DispatchSourceTimer?

    private final class ActiveShellTask {
        let id: String
        let process: Process
        let pid: pid_t
        let semaphore = DispatchSemaphore(value: 0)
        let lock = NSLock()
        var cancelledReason: String?
        var timedOut: Bool = false

        init(id: String, process: Process, pid: pid_t) {
            self.id = id
            self.process = process
            self.pid = pid
        }
    }

    private var activeShellTasks: [String: ActiveShellTask] = [:]

    struct PairedDeviceRecord: Codable {
        let deviceId: String
        let credential: String
        let serverOrigin: String
        let pairedAt: Double
    }

    private struct PersistedState: Codable {
        var approvedRoots: [String]
        var pairedCredentials: [String: PairedDeviceRecord]
    }

    static func defaultPermissions() -> [String: Bool] {
        return [
            "fileRead": false,
            "fileWrite": false,
            "shell": false,
            "apps": false,
            "browser": false,
            "screenshot": false,
            "input": false,
            "mouse": false,
            "keyboard": false,
            "files.read": false,
            "files.write": false,
            "computer": false,
            "computer.input": false,
        ]
    }

    static func normalizePermissions(_ input: [String: Any], base: [String: Bool]) -> [String: Bool] {
        var next = base
        if let v = input["fileRead"] as? Bool {
            next["fileRead"] = v
            next["files.read"] = v
        } else if let v = input["files.read"] as? Bool {
            next["fileRead"] = v
            next["files.read"] = v
        }

        if let v = input["fileWrite"] as? Bool {
            next["fileWrite"] = v
            next["files.write"] = v
        } else if let v = input["files.write"] as? Bool {
            next["fileWrite"] = v
            next["files.write"] = v
        }

        if let v = input["shell"] as? Bool { next["shell"] = v }
        if let v = input["apps"] as? Bool { next["apps"] = v }
        if let v = input["browser"] as? Bool { next["browser"] = v }

        if let v = input["screenshot"] as? Bool {
            next["screenshot"] = v
            next["computer"] = v
        } else if let v = input["computer"] as? Bool {
            next["screenshot"] = v
            next["computer"] = v
        }

        if let v = input["input"] as? Bool {
            next["input"] = v
            next["computer.input"] = v
            if input["mouse"] == nil { next["mouse"] = v }
            if input["keyboard"] == nil { next["keyboard"] = v }
        } else if let v = input["computer.input"] as? Bool {
            next["input"] = v
            next["computer.input"] = v
            if input["mouse"] == nil { next["mouse"] = v }
            if input["keyboard"] == nil { next["keyboard"] = v }
        }

        if let v = input["mouse"] as? Bool { next["mouse"] = v }
        if let v = input["keyboard"] as? Bool { next["keyboard"] = v }

        let mouseOn = next["mouse"] ?? false
        let kbOn = next["keyboard"] ?? false
        if (mouseOn || kbOn) && input["input"] == nil && input["computer.input"] == nil {
            next["input"] = true
            next["computer.input"] = true
        }
        if !mouseOn && !kbOn && (input["mouse"] != nil || input["keyboard"] != nil) {
            next["input"] = false
            next["computer.input"] = false
        }
        return next
    }

    init(initialServerURL: URL? = nil) {
        let env = ProcessInfo.processInfo.environment
        if let customSupport = env["MAC_COMPANION_SUPPORT_DIR"], !customSupport.isEmpty {
            supportDir = URL(fileURLWithPath: customSupport, isDirectory: true)
        } else {
            supportDir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
                .appendingPathComponent("MyAssistant", isDirectory: true)
        }
        try? FileManager.default.createDirectory(at: supportDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: supportDir.path)

        localTokenURL = supportDir.appendingPathComponent("companion-token")
        stateFileURL = supportDir.appendingPathComponent("companion-state.json")

        if let portStr = env["MAC_COMPANION_PORT"], let parsedPort = UInt16(portStr), parsedPort > 0 {
            localPort = parsedPort
        } else {
            localPort = 8790
        }

        if let envServer = env["MAC_SERVER_URL"], let url = URL(string: envServer) {
            activeServerURL = url
        } else if let initialServerURL {
            activeServerURL = initialServerURL
        } else {
            activeServerURL = URL(string: "http://127.0.0.1:8787")!
        }

        super.init()

        let token = ((try? String(contentsOf: localTokenURL, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 }
            ?? (UUID().uuidString.replacingOccurrences(of: "-", with: "") + UUID().uuidString.replacingOccurrences(of: "-", with: ""))
        try? token.write(to: localTokenURL, atomically: true, encoding: .utf8)
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: localTokenURL.path)

        loadPersistedState()
        if !CommandLine.arguments.contains("--stdio-rpc") {
            startLocalListener()
            scheduleRelayConnect(delay: 0.1)
        }
    }

    func runStdioRpcLoop() {
        let outLock = NSLock()
        let writeOut: ([String: Any]) -> Void = { obj in
            guard let data = try? JSONSerialization.data(withJSONObject: obj),
                  let line = String(data: data, encoding: .utf8) else { return }
            outLock.lock()
            FileHandle.standardOutput.write(Data((line + "\n").utf8))
            outLock.unlock()
        }
        writeOut(["type": "ready", "roots": stateLock.withLock { approvedRoots.map(\.path) }])
        while let line = Swift.readLine(strippingNewline: true) {
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { continue }
            guard let data = trimmed.data(using: .utf8),
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let type = json["type"] as? String else {
                continue
            }
            if type == "emergency_stop" {
                let reason = (json["reason"] as? String) ?? "Emergency stop"
                emergencyStop(reason: reason)
                continue
            }
            if type == "cancel", let id = json["id"] as? String {
                cancelShellTask(id: id, reason: (json["reason"] as? String) ?? "Cancelled")
                continue
            }
            if type == "sync" || type == "registered" {
                stateLock.lock()
                if let en = json["enabled"] as? Bool {
                    if !en { cuaDriver.stop() }
                    enabled = en
                }
                if let perms = json["permissions"] as? [String: Any] {
                    updatePermissionsLocked(perms)
                }
                if let rootsRaw = json["roots"] as? [String] {
                    approvedRoots = rootsRaw.compactMap { CompanionService.canonicalizeDirectory($0) }
                }
                stateLock.unlock()
                continue
            }
            if type == "request",
               let id = json["id"] as? String,
               let action = json["action"] as? String {
                let bodyObj = (json["body"] as? [String: Any]) ?? [:]
                workerQueue.async { [weak self] in
                    guard let self else { return }
                    let (status, resultBody) = self.handleAction(path: "/" + action, input: bodyObj, requestId: id)
                    writeOut([
                        "type": "result",
                        "id": id,
                        "status": status,
                        "body": resultBody,
                    ])
                }
            }
        }
        terminateAllActiveTasks(reason: "stdin closed")
    }

    var localAuthToken: String {
        ((try? String(contentsOf: localTokenURL, encoding: .utf8)) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func statusSummary() -> (connected: Bool, paired: Bool, enabled: Bool, activeCount: Int) {
        stateLock.withLock {
            let origin = serverOrigin(for: activeServerURL)
            return (relayConnected, pairedCredentials[origin] != nil, enabled, activeShellTasks.count)
        }
    }

    private func notifyStateChanged() {
        DispatchQueue.main.async {
            NotificationCenter.default.post(name: CompanionService.stateChangedNotification, object: self)
        }
    }

    private func notifyActivity(_ label: String) {
        DispatchQueue.main.async {
            NotificationCenter.default.post(
                name: CompanionService.activityNotification,
                object: self,
                userInfo: ["label": label]
            )
        }
    }

    private func serverOrigin(for url: URL) -> String {
        let scheme = (url.scheme ?? "http").lowercased()
        let host = (url.host ?? "127.0.0.1").lowercased()
        if let port = url.port {
            return "\(scheme)://\(host):\(port)"
        }
        return "\(scheme)://\(host)"
    }

    private func loadPersistedState() {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard let data = try? Data(contentsOf: stateFileURL),
              let decoded = try? JSONDecoder().decode(PersistedState.self, from: data) else {
            return
        }
        pairedCredentials = decoded.pairedCredentials
        approvedRoots = decoded.approvedRoots.compactMap { CompanionService.canonicalizeDirectory($0) }
    }

    private func savePersistedStateLocked() {
        let state = PersistedState(
            approvedRoots: approvedRoots.map(\.path),
            pairedCredentials: pairedCredentials
        )
        guard let data = try? JSONEncoder().encode(state) else { return }
        let tempURL = supportDir.appendingPathComponent(".companion-state-\(UUID().uuidString).tmp")
        do {
            try data.write(to: tempURL, options: .atomic)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: tempURL.path)
            if FileManager.default.fileExists(atPath: stateFileURL.path) {
                _ = try FileManager.default.replaceItemAt(stateFileURL, withItemAt: tempURL)
            } else {
                try FileManager.default.moveItem(at: tempURL, to: stateFileURL)
            }
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: stateFileURL.path)
        } catch {
            try? FileManager.default.removeItem(at: tempURL)
        }
    }

    private static func canonicalizeDirectory(_ rawPath: String) -> URL? {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains("\0"), trimmed.hasPrefix("/") else { return nil }
        let components = trimmed.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        if components.contains("..") { return nil }
        var resolved = [CChar](repeating: 0, count: Int(PATH_MAX))
        guard realpath(trimmed, &resolved) != nil else { return nil }
        let canonical = String(cString: resolved)
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: canonical, isDirectory: &isDir), isDir.boolValue else { return nil }
        return URL(fileURLWithPath: canonical, isDirectory: true)
    }

    // MARK: - Server switching & Pairing

    func setServerURL(_ url: URL) {
        stateLock.lock()
        let changed = serverOrigin(for: activeServerURL) != serverOrigin(for: url)
        activeServerURL = url
        stateLock.unlock()
        if changed {
            emergencyStop(reason: "Server switched")
            disconnectRelay()
            scheduleRelayConnect(delay: 0.1)
        }
    }

    func addApprovedFolder(_ url: URL) {
        guard let canonical = CompanionService.canonicalizeDirectory(url.path) else { return }
        stateLock.lock()
        if !approvedRoots.contains(where: { $0.path == canonical.path }) {
            approvedRoots.append(canonical)
            savePersistedStateLocked()
        }
        stateLock.unlock()
        sendRelayStatusUpdate()
    }

    func pairWithServer(code: String, serverURL: URL? = nil, deviceName: String? = nil, completion: @escaping (Result<[String: Any], Error>) -> Void) {
        let targetServer: URL = stateLock.withLock {
            if let serverURL { activeServerURL = serverURL }
            return activeServerURL
        }
        let origin = serverOrigin(for: targetServer)
        guard let exchangeURL = URL(string: origin + "/api/mac-relay/pair/exchange") else {
            completion(.failure(NSError(domain: "CompanionService", code: 400, userInfo: [NSLocalizedDescriptionKey: "Invalid server URL"])))
            return
        }

        let rootsSnapshot: [String] = stateLock.withLock { approvedRoots.map(\.path) }
        let hostName = deviceName ?? (Host.current().localizedName ?? "My Mac")
        let payload: [String: Any] = [
            "code": code.trimmingCharacters(in: .whitespacesAndNewlines),
            "deviceName": hostName,
            "roots": rootsSnapshot,
        ]
        var req = URLRequest(url: exchangeURL)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: payload)
        req.timeoutInterval = 15

        URLSession.shared.dataTask(with: req) { [weak self] data, response, error in
            guard let self else { return }
            if let error {
                completion(.failure(error))
                return
            }
            let status = (response as? HTTPURLResponse)?.statusCode ?? 500
            let json = (data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }) ?? [:]
            guard status == 200,
                  let credential = json["credential"] as? String,
                  let deviceId = json["deviceId"] as? String,
                  !credential.isEmpty else {
                let msg = (json["error"] as? String) ?? "Pairing failed (\(status))"
                completion(.failure(NSError(domain: "CompanionService", code: status, userInfo: [NSLocalizedDescriptionKey: msg])))
                return
            }

            self.stateLock.lock()
            self.pairedCredentials[origin] = PairedDeviceRecord(
                deviceId: deviceId,
                credential: credential,
                serverOrigin: origin,
                pairedAt: Date().timeIntervalSince1970
            )
            self.enabled = false
            self.permissions = CompanionService.defaultPermissions()
            self.savePersistedStateLocked()
            self.reconnectAttempt = 0
            self.stateLock.unlock()

            self.disconnectRelay()
            self.scheduleRelayConnect(delay: 0.05)
            completion(.success(["ok": true, "deviceId": deviceId, "serverOrigin": origin]))
        }.resume()
    }

    // MARK: - Outbound TLS WebSocket Relay

    private func relayWebSocketURL(for serverURL: URL) -> URL? {
        guard let scheme = serverURL.scheme?.lowercased(),
              let host = serverURL.host?.lowercased() else { return nil }
        let isLoopback = (host == "127.0.0.1" || host == "localhost" || host == "::1")
        let wsScheme: String
        if scheme == "https" {
            wsScheme = "wss"
        } else if scheme == "http" && isLoopback {
            wsScheme = "ws"
        } else {
            // Never allow unencrypted ws:// to a remote host
            return nil
        }
        var comps = URLComponents()
        comps.scheme = wsScheme
        comps.host = host
        comps.port = serverURL.port
        comps.path = "/api/mac-relay"
        return comps.url
    }

    private func scheduleRelayConnect(delay: TimeInterval) {
        relayQueue.async { [weak self] in
            guard let self else { return }
            self.reconnectWorkItem?.cancel()
            let item = DispatchWorkItem { [weak self] in
                self?.connectRelayNow()
            }
            self.reconnectWorkItem = item
            self.relayQueue.asyncAfter(deadline: .now() + delay, execute: item)
        }
    }

    private func disconnectRelay() {
        relayQueue.async { [weak self] in
            guard let self else { return }
            self.reconnectWorkItem?.cancel()
            self.heartbeatTimer?.cancel()
            self.heartbeatTimer = nil
            let task = self.relayTask
            self.relayTask = nil
            self.stateLock.lock()
            self.relayConnected = false
            self.stateLock.unlock()
            task?.cancel(with: .goingAway, reason: nil)
        }
    }

    private func connectRelayNow() {
        let (serverURL, record): (URL, PairedDeviceRecord?) = stateLock.withLock {
            let origin = serverOrigin(for: activeServerURL)
            return (activeServerURL, pairedCredentials[origin])
        }

        // Only connect when paired with a valid device credential
        guard let record, !record.credential.isEmpty else {
            stateLock.withLock { relayConnected = false }
            return
        }
        guard let wsURL = relayWebSocketURL(for: serverURL) else {
            return
        }

        var request = URLRequest(url: wsURL)
        request.timeoutInterval = 20
        request.setValue("Bearer \(record.credential)", forHTTPHeaderField: "Authorization")
        request.setValue("mac-relay.v1", forHTTPHeaderField: "Sec-WebSocket-Protocol")

        let session = relaySession ?? URLSession(configuration: .ephemeral)
        relaySession = session
        let task = session.webSocketTask(with: request)
        relayTask = task
        task.resume()

        sendRegisterMessage(on: task)
        startHeartbeat(for: task)
        receiveRelayLoop(task)
    }

    private func sendRegisterMessage(on task: URLSessionWebSocketTask) {
        let payload: [String: Any] = stateLock.withLock {
            [
                "type": "register",
                "roots": approvedRoots.map(\.path),
                "tcc": currentTccStatus(),
            ]
        }
        sendJSON(payload, on: task)
    }

    private func sendRelayStatusUpdate() {
        relayQueue.async { [weak self] in
            guard let self, let task = self.relayTask else { return }
            let payload: [String: Any] = self.stateLock.withLock {
                [
                    "type": "status",
                    "enabled": self.enabled,
                    "permissions": self.permissions,
                    "roots": self.approvedRoots.map(\.path),
                    "tcc": self.currentTccStatus(),
                ]
            }
            self.sendJSON(payload, on: task)
        }
    }

    private func sendJSON(_ object: [String: Any], on task: URLSessionWebSocketTask) {
        guard let data = try? JSONSerialization.data(withJSONObject: object),
              let text = String(data: data, encoding: .utf8) else { return }
        task.send(.string(text)) { _ in }
    }

    private func startHeartbeat(for task: URLSessionWebSocketTask) {
        heartbeatTimer?.cancel()
        let timer = DispatchSource.makeTimerSource(queue: relayQueue)
        timer.schedule(deadline: .now() + 15, repeating: 15)
        timer.setEventHandler { [weak self] in
            guard let self, self.relayTask === task else { return }
            task.sendPing { [weak self] error in
                guard let self, self.relayTask === task else { return }
                if error != nil {
                    self.handleRelayDisconnect(task: task, closeCode: task.closeCode)
                }
            }
        }
        heartbeatTimer = timer
        timer.resume()
    }

    private func receiveRelayLoop(_ task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            guard let self else { return }
            self.relayQueue.async {
                guard self.relayTask === task else { return }
                switch result {
                case .failure:
                    self.handleRelayDisconnect(task: task, closeCode: task.closeCode)
                case .success(let msg):
                    self.stateLock.withLock {
                        self.relayConnected = true
                        self.reconnectAttempt = 0
                    }
                    if case .string(let text) = msg,
                       let data = text.data(using: .utf8),
                       let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                       let type = json["type"] as? String {
                        self.handleRelayFrame(json, type: type, task: task)
                    }
                    self.receiveRelayLoop(task)
                }
            }
        }
    }

    private func handleRelayFrame(_ message: [String: Any], type: String, task: URLSessionWebSocketTask) {
        switch type {
        case "registered", "sync":
            stateLock.lock()
            if let en = message["enabled"] as? Bool {
                let wasEnabled = enabled
                enabled = en
                if wasEnabled && !en {
                    stateLock.unlock()
                    emergencyStop(reason: "Disabled by server sync")
                    stateLock.lock()
                }
            }
            if let perms = message["permissions"] as? [String: Any] {
                updatePermissionsLocked(perms)
            }
            if let rootsRaw = message["roots"] as? [String] {
                approvedRoots = rootsRaw.compactMap { CompanionService.canonicalizeDirectory($0) }
                savePersistedStateLocked()
            }
            stateLock.unlock()

        case "emergency_stop":
            let reason = (message["reason"] as? String) ?? "Emergency stop from server"
            emergencyStop(reason: reason)

        case "cancel":
            if let id = message["id"] as? String {
                cancelShellTask(id: id, reason: (message["reason"] as? String) ?? "Action cancelled")
            }

        case "request":
            guard let id = message["id"] as? String,
                  let action = message["action"] as? String else { return }
            let bodyObj = (message["body"] as? [String: Any]) ?? [:]
            workerQueue.async { [weak self] in
                guard let self else { return }
                let (status, resultBody) = self.handleAction(path: "/" + action, input: bodyObj, requestId: id)
                self.relayQueue.async {
                    guard self.relayTask === task else { return }
                    let response: [String: Any] = [
                        "type": "result",
                        "id": id,
                        "status": status,
                        "body": resultBody,
                    ]
                    self.sendJSON(response, on: task)
                }
            }

        default:
            break
        }
    }

    private func handleRelayDisconnect(task: URLSessionWebSocketTask, closeCode: URLSessionWebSocketTask.CloseCode) {
        guard relayTask === task else { return }
        relayTask = nil
        heartbeatTimer?.cancel()
        heartbeatTimer = nil

        // Immediately terminate any in-flight shell processes when relay disconnects
        terminateAllActiveTasks(reason: "Relay disconnected")

        stateLock.lock()
        relayConnected = false
        let origin = serverOrigin(for: activeServerURL)
        // If server closed with 4003 (revoked), remove the stored credential so we don't reconnect in a loop
        if closeCode.rawValue == 4003 {
            pairedCredentials.removeValue(forKey: origin)
            enabled = false
            savePersistedStateLocked()
            stateLock.unlock()
            return
        }
        let hasCredential = pairedCredentials[origin] != nil
        let attempt = reconnectAttempt
        reconnectAttempt = min(reconnectAttempt + 1, 6)
        stateLock.unlock()

        task.cancel()
        guard hasCredential else { return }
        let baseDelay = min(pow(2.0, Double(attempt)), 30.0)
        let jitter = Double.random(in: 0.0...0.4)
        scheduleRelayConnect(delay: baseDelay + jitter)
    }

    // MARK: - Emergency Stop & Active Process Cancellation

    @discardableResult
    func emergencyStop(reason: String = "Emergency stop") -> Int {
        stateLock.lock()
        enabled = false
        stateLock.unlock()
        let stopped = terminateAllActiveTasks(reason: reason)
        sendRelayStatusUpdate()
        notifyStateChanged()
        return stopped
    }

    @discardableResult
    private func terminateAllActiveTasks(reason: String) -> Int {
        cuaDriver.stop()
        stateLock.lock()
        let tasks = Array(activeShellTasks.values)
        activeShellTasks.removeAll()
        stateLock.unlock()

        for task in tasks {
            task.lock.lock()
            task.cancelledReason = reason
            task.lock.unlock()
            CompanionService.killProcessGroupAndChildren(process: task.process, rootPid: task.pid)
            task.semaphore.signal()
        }
        return tasks.count
    }

    private func cancelShellTask(id: String, reason: String) {
        cuaDriver.stop(requestId: id)
        stateLock.lock()
        let task = activeShellTasks.removeValue(forKey: id)
        stateLock.unlock()
        guard let task else { return }
        task.lock.lock()
        task.cancelledReason = reason
        task.lock.unlock()
        CompanionService.killProcessGroupAndChildren(process: task.process, rootPid: task.pid)
        task.semaphore.signal()
    }

    private static func killProcessGroupAndChildren(process: Process, rootPid: pid_t) {
        guard rootPid > 1 else { return }
        // Collect all descendant PIDs before killing parents
        let descendants = collectDescendantPids(of: rootPid)
        // Also signal process group if rootPid is a process group leader
        let pgid = getpgid(rootPid)
        if pgid == rootPid {
            _ = kill(-rootPid, SIGTERM)
        }
        for pid in descendants.reversed() {
            _ = kill(pid, SIGTERM)
        }
        if process.isRunning {
            process.terminate()
        }
        _ = kill(rootPid, SIGTERM)

        usleep(60_000) // 60ms grace period before SIGKILL

        if pgid == rootPid {
            _ = kill(-rootPid, SIGKILL)
        }
        for pid in descendants.reversed() {
            _ = kill(pid, SIGKILL)
        }
        _ = kill(rootPid, SIGKILL)
    }

    private static func collectDescendantPids(of parentPid: pid_t) -> [pid_t] {
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_ALL, 0]
        var size: Int = 0
        guard sysctl(&mib, UInt32(mib.count), nil, &size, nil, 0) == 0, size > 0 else { return [] }
        let count = size / MemoryLayout<kinfo_proc>.stride
        var procs = [kinfo_proc](repeating: kinfo_proc(), count: count)
        guard sysctl(&mib, UInt32(mib.count), &procs, &size, nil, 0) == 0 else { return [] }
        let actualCount = size / MemoryLayout<kinfo_proc>.stride

        var childrenByParent: [pid_t: [pid_t]] = [:]
        for i in 0..<actualCount {
            let pid = procs[i].kp_proc.p_pid
            let ppid = procs[i].kp_eproc.e_ppid
            if pid > 1 && ppid > 0 {
                childrenByParent[ppid, default: []].append(pid)
            }
        }

        var result: [pid_t] = []
        var queue: [pid_t] = [parentPid]
        var visited: Set<pid_t> = [parentPid]
        while !queue.isEmpty {
            let cur = queue.removeFirst()
            for child in childrenByParent[cur] ?? [] where !visited.contains(child) {
                visited.insert(child)
                result.append(child)
                queue.append(child)
            }
        }
        return result
    }

    // MARK: - Loopback HTTP Listener (127.0.0.1 only)

    private func startLocalListener() {
        do {
            let params = NWParameters.tcp
            params.requiredLocalEndpoint = .hostPort(host: .ipv4(IPv4Address("127.0.0.1")!), port: NWEndpoint.Port(rawValue: localPort)!)
            let listener = try NWListener(using: params)
            self.listener = listener
            listener.newConnectionHandler = { [weak self] connection in
                self?.handleLocalConnection(connection)
            }
            listener.start(queue: listenerQueue)
        } catch {
            NSLog("Companion loopback listener could not start on port %d: %@", localPort, String(describing: error))
        }
    }

    private func handleLocalConnection(_ connection: NWConnection) {
        connection.start(queue: listenerQueue)
        connection.receive(minimumIncompleteLength: 1, maximumLength: 262_144) { [weak self] data, _, _, _ in
            guard let self, let data, let requestText = String(data: data, encoding: .utf8) else {
                connection.cancel()
                return
            }
            let parts = requestText.components(separatedBy: "\r\n\r\n")
            let header = parts.first ?? ""
            let bodyText = parts.dropFirst().joined(separator: "\r\n\r\n")
            let requestLine = header.components(separatedBy: "\r\n").first ?? ""
            let path = requestLine.components(separatedBy: " ").dropFirst().first ?? "/"

            let suppliedToken = header
                .components(separatedBy: "\r\n")
                .first { $0.lowercased().hasPrefix("authorization: bearer ") }?
                .dropFirst("authorization: bearer ".count)
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

            let expectedLocal = self.localAuthToken
            guard !expectedLocal.isEmpty, CompanionService.constantTimeEquals(suppliedToken, expectedLocal) else {
                self.sendHTTPResponse(connection: connection, status: 401, body: ["error": "unauthorized"])
                return
            }

            let input = (try? JSONSerialization.jsonObject(with: Data(bodyText.utf8)) as? [String: Any]) ?? [:]
            if path == "/pair" {
                let code = (input["code"] as? String) ?? ""
                let serverStr = input["serverUrl"] as? String
                let srvURL = serverStr.flatMap(URL.init(string:))
                if let roots = input["roots"] as? [String] {
                    self.stateLock.withLock {
                        self.approvedRoots = roots.compactMap { CompanionService.canonicalizeDirectory($0) }
                        self.savePersistedStateLocked()
                    }
                }
                self.pairWithServer(code: code, serverURL: srvURL) { result in
                    switch result {
                    case .success(let payload):
                        self.sendHTTPResponse(connection: connection, status: 200, body: payload)
                    case .failure(let err as NSError):
                        let code = (400...599).contains(err.code) ? err.code : 400
                        self.sendHTTPResponse(connection: connection, status: code, body: ["error": err.localizedDescription])
                    }
                }
                return
            }

            self.workerQueue.async {
                let (status, responseObj) = self.handleAction(path: path, input: input, requestId: "local-\(UUID().uuidString)")
                self.sendHTTPResponse(connection: connection, status: status, body: responseObj)
            }
        }
    }

    private func sendHTTPResponse(connection: NWConnection, status: Int, body: [String: Any]) {
        let payload = (try? JSONSerialization.data(withJSONObject: body)) ?? Data("{}".utf8)
        let header = "HTTP/1.1 \(status) OK\r\nContent-Type: application/json\r\nContent-Length: \(payload.count)\r\nConnection: close\r\n\r\n"
        connection.send(content: Data(header.utf8) + payload, completion: .contentProcessed { _ in
            connection.cancel()
        })
    }

    private static func constantTimeEquals(_ a: String, _ b: String) -> Bool {
        let aBytes = Array(a.utf8)
        let bBytes = Array(b.utf8)
        guard aBytes.count == bBytes.count else { return false }
        var diff: UInt8 = 0
        for i in 0..<aBytes.count {
            diff |= aBytes[i] ^ bBytes[i]
        }
        return diff == 0
    }

    // MARK: - TCC Permissions

    private func checkAccessibilityPermission(prompt: Bool = false) -> Bool {
        let env = ProcessInfo.processInfo.environment
        if env["MAC_COMPANION_SUPPORT_DIR"] != nil, let override = env["MAC_COMPANION_TEST_TCC"] {
            return override == "grant"
        }
        if prompt {
            let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
            return AXIsProcessTrustedWithOptions(options)
        }
        return AXIsProcessTrusted()
    }

    private func checkScreenRecordingPermission(prompt: Bool = false) -> Bool {
        let env = ProcessInfo.processInfo.environment
        if env["MAC_COMPANION_SUPPORT_DIR"] != nil, let override = env["MAC_COMPANION_TEST_TCC"] {
            return override == "grant"
        }
        if CGPreflightScreenCaptureAccess() {
            return true
        }
        if prompt {
            return CGRequestScreenCaptureAccess()
        }
        return false
    }

    private func currentTccStatus() -> [String: Any] {
        return [
            "accessibility": checkAccessibilityPermission(prompt: false),
            "screenRecording": checkScreenRecordingPermission(prompt: false),
            "guidance": [
                "accessibility": "Open System Settings → Privacy & Security → Accessibility and enable My Assistants.",
                "screenRecording": "Open System Settings → Privacy & Security → Screen & System Audio Recording and enable My Assistants.",
            ],
        ]
    }

    // MARK: - Action Execution & Security Boundaries

    private func updatePermissionsLocked(_ input: [String: Any]) {
        let next = Self.normalizePermissions(input, base: permissions)
        if ["apps", "screenshot", "input", "mouse", "keyboard"].contains(where: { permissions[$0] == true && next[$0] != true }) {
            cuaDriver.stop()
        }
        permissions = next
    }

    private func resolveApprovedAppBundle(_ input: [String: Any]) -> (app: String, bundleId: String, error: (Int, [String: Any])?) {
        guard let raw = input["app"] as? String else {
            return ("", "", (400, ["error": "A Mac app name or bundle ID is required."]))
        }
        let app = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !app.isEmpty, app.utf8.count <= 240, !app.hasPrefix("-"),
              app.rangeOfCharacter(from: .controlCharacters) == nil, !app.contains("/"), !app.contains("\\") else {
            return (app, "", (400, ["error": "Provide an installed Mac app name or bundle ID."]))
        }
        let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: app) ??
            NSWorkspace.shared.fullPath(forApplication: app).map { URL(fileURLWithPath: $0) }
        guard let bundleURL = url?.resolvingSymlinksInPath().standardizedFileURL,
              bundleURL.pathExtension.lowercased() == "app",
              bundleURL.path.hasPrefix("/Applications/") || bundleURL.path.hasPrefix("/System/Applications/"),
              let bundleId = Bundle(url: bundleURL)?.bundleIdentifier else {
            return (app, "", (404, ["error": "No matching installed app in Applications or System Applications."]))
        }
        return (app, bundleId, nil)
    }

    private func runningApplications(matching app: String, bundleId: String? = nil) -> [NSRunningApplication] {
        let target = app.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedBundleId = bundleId ?? (
            NSWorkspace.shared.urlForApplication(withBundleIdentifier: target) ??
            NSWorkspace.shared.fullPath(forApplication: target).map { URL(fileURLWithPath: $0) }
        ).flatMap { Bundle(url: $0)?.bundleIdentifier }
        return NSWorkspace.shared.runningApplications.filter { proc in
            guard !proc.isTerminated else { return false }
            if let resolvedBundleId, proc.bundleIdentifier == resolvedBundleId { return true }
            if let id = proc.bundleIdentifier, id.caseInsensitiveCompare(target) == .orderedSame { return true }
            if let name = proc.localizedName, name.caseInsensitiveCompare(target) == .orderedSame { return true }
            if let exe = proc.executableURL?.lastPathComponent, exe.caseInsensitiveCompare(target) == .orderedSame { return true }
            return false
        }
    }

    private func handleCuaAction(_ action: String, _ input: [String: Any], requestId: String) -> (Int, [String: Any]) {
        var arguments: [String: Any]
        let tool: String
        var required = ["screenshot"]
        if action == "/computer/background/quit" {
            let resolved = resolveApprovedAppBundle(input)
            if let error = resolved.error { return error }
            let protected: Set<String> = [
                Bundle.main.bundleIdentifier ?? "com.example.myassistant.macos",
                "com.example.myassistant.macos",
                "com.trycua.CuaDriver",
                "com.apple.finder",
                "com.apple.dock",
                "com.apple.WindowServer",
                "com.apple.loginwindow",
                "com.apple.systemuiserver",
            ]
            if protected.contains(resolved.bundleId) {
                return (403, ["error": "This Mac app cannot be quit from background control."])
            }
            let denied: (Int, [String: Any])? = stateLock.withLock {
                guard enabled else { return (423, ["error": "Mac companion is disabled."]) }
                if let missing = ["screenshot", "apps"].first(where: { permissions[$0] != true }) {
                    return (403, ["error": "Mac access permission is disabled: \(missing)."])
                }
                return nil
            }
            if let denied { return denied }
            notifyActivity("Closing a background Mac app")
            let running = runningApplications(matching: resolved.app, bundleId: resolved.bundleId)
            for proc in running {
                _ = proc.terminate()
            }
            for _ in 0..<25 {
                if runningApplications(matching: resolved.app, bundleId: resolved.bundleId).isEmpty { break }
                Thread.sleep(forTimeInterval: 0.1)
            }
            let remaining = runningApplications(matching: resolved.app, bundleId: resolved.bundleId)
                .map { Int($0.processIdentifier) }
                .filter { $0 > 0 }
            let payload: [String: Any] = [
                "app": resolved.app,
                "bundle_id": resolved.bundleId,
                "app_running": !remaining.isEmpty,
                "terminated": remaining.isEmpty,
                "pids": remaining,
            ]
            let data = (try? JSONSerialization.data(withJSONObject: payload)) ?? Data("{}".utf8)
            return (200, ["text": String(decoding: data, as: UTF8.self)])
        } else if action == "/computer/background/launch" {
            let resolved = resolveApprovedAppBundle(input)
            if let error = resolved.error { return error }
            arguments = ["bundle_id": resolved.bundleId]
            required.append("apps")
            tool = "launch_app"
        } else if action == "/computer/background/windows" {
            guard let app = input["app"] as? String, !app.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  app.utf8.count <= 240 else { return (400, ["error": "A Mac app name or bundle ID is required."]) }
            arguments = ["app": app]
            tool = "list_windows"
        } else {
            guard let pid = input["pid"] as? Int, (1...Int(Int32.max)).contains(pid),
                  let windowId = input["window_id"] as? Int, (1...Int(UInt32.max)).contains(windowId) else {
                return (400, ["error": "An exact Mac process and window ID are required."])
            }
            if action == "/computer/background/state" {
                arguments = ["pid": pid, "window_id": windowId, "max_elements": 180, "max_dimension": 1400]
                tool = "get_window_state"
            } else {
                arguments = ["target": ["kind": "window", "pid": pid, "window_id": windowId], "delivery_mode": "background"]
                if let element = input["element_token"] as? String,
                   element.range(of: #"^s[0-9a-f]{8}:[0-9]{1,8}$"#, options: .regularExpression) != nil {
                    arguments["element_token"] = element
                } else if let x = input["x"] as? Int, let y = input["y"] as? Int,
                          (0...20_000).contains(x), (0...20_000).contains(y) {
                    arguments["x"] = x
                    arguments["y"] = y
                    required.append("mouse")
                } else {
                    return (400, ["error": "Use an element token or screenshot coordinates from a fresh window snapshot."])
                }
                required.append("input")
                if action == "/computer/background/click" {
                    required.append("mouse")
                    tool = "click"
                } else {
                    guard let value = input["text"] as? String, !value.isEmpty, value.utf8.count <= 4000 else {
                        return (400, ["error": "Text is missing or exceeds 4000 bytes."])
                    }
                    arguments["text"] = value
                    required.append("keyboard")
                    tool = "type_text"
                }
            }
        }

        do {
            let connection = try stateLock.withLock {
                guard enabled else { throw CuaDriver.Failure(status: 423, message: "Mac companion is disabled.") }
                if let denied = required.first(where: { permissions[$0] != true }) {
                    throw CuaDriver.Failure(status: 403, message: "Mac access permission is disabled: \(denied).")
                }
                return try cuaDriver.begin(requestId)
            }
            defer { cuaDriver.finish(requestId) }
            do {
                notifyActivity("Using a background Mac window")
                var reply = try connection.call(tool, arguments: arguments, showCursor: required.contains("input"))
                if action == "/computer/background/windows",
                   let app = input["app"] as? String,
                   let text = reply["text"] as? String,
                   var obj = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] {
                    let windowPids = (obj["windows"] as? [[String: Any]] ?? []).compactMap { $0["pid"] as? Int }
                    let procPids = runningApplications(matching: app).map { Int($0.processIdentifier) }
                    let pids = Array(Set(windowPids + procPids)).filter { $0 > 0 }.sorted()
                    obj["app_running"] = !pids.isEmpty
                    obj["running_pids"] = pids
                    if let data = try? JSONSerialization.data(withJSONObject: obj) {
                        reply["text"] = String(decoding: data, as: UTF8.self)
                    }
                }
                return (200, reply)
            } catch {
                if (error as? CuaDriver.Failure)?.status != 422 { cuaDriver.stop(requestId: requestId) }
                throw error
            }
        } catch let error as CuaDriver.Failure {
            return (error.status, ["error": error.message])
        } catch {
            return (502, ["error": "Cua Driver connection failed. Check the window and driver permissions before retrying."])
        }
    }

    private func handleAction(path: String, input: [String: Any], requestId: String) -> (Int, [String: Any]) {
        if path == "/status" {
            return stateLock.withLock {
                let origin = serverOrigin(for: activeServerURL)
                return (200, [
                    "connected": relayConnected,
                    "paired": pairedCredentials[origin] != nil,
                    "enabled": enabled,
                    "permissions": permissions,
                    "roots": approvedRoots.map(\.path),
                    "tcc": currentTccStatus(),
                    "cuaDriverInstalled": cuaDriver.installed,
                ])
            }
        }

        if path == "/emergency-stop" {
            let stopped = emergencyStop(reason: (input["reason"] as? String) ?? "Emergency stop")
            return stateLock.withLock {
                (200, [
                    "ok": true,
                    "enabled": enabled,
                    "permissions": permissions,
                    "roots": approvedRoots.map(\.path),
                    "stoppedActions": stopped,
                ])
            }
        }

        if path == "/control" || path == "/permissions" {
            var shouldStop = false
            stateLock.lock()
            if let value = input["enabled"] as? Bool {
                if enabled && !value { shouldStop = true }
                enabled = value
            }
            if let values = input["permissions"] as? [String: Any] {
                updatePermissionsLocked(values)
            }
            if let rootsRaw = input["roots"] as? [String] {
                approvedRoots = rootsRaw.compactMap { CompanionService.canonicalizeDirectory($0) }
                savePersistedStateLocked()
            }
            let snapshot: [String: Any] = [
                "enabled": enabled,
                "permissions": permissions,
                "roots": approvedRoots.map(\.path),
                "tcc": currentTccStatus(),
            ]
            stateLock.unlock()
            if shouldStop {
                terminateAllActiveTasks(reason: "Mac companion disabled")
            }
            notifyStateChanged()
            return (200, snapshot)
        }

        // Enforce companion default-off master toggle
        let (isEnabled, currentPerms, currentRoots): (Bool, [String: Bool], [URL]) = stateLock.withLock {
            (enabled, permissions, approvedRoots)
        }
        guard isEnabled else {
            return (423, ["error": "Mac companion is disabled"])
        }

        // Enforce per-capability gates
        switch path {
        case "/computer/background/launch", "/computer/background/quit", "/computer/background/windows", "/computer/background/state", "/computer/background/click", "/computer/background/type":
            return handleCuaAction(path, input, requestId: requestId)

        case "/files.read/list":
            guard currentPerms["fileRead"] == true else { return (403, ["error": "Permission is disabled: fileRead"]) }
            notifyActivity("Listing approved folder")
            guard let rawPath = input["path"] as? String else { return (400, ["error": "Path is required"]) }
            switch resolveReadPath(rawPath, roots: currentRoots) {
            case .failure(let err):
                return (err.code, ["error": err.localizedDescription])
            case .success(let resolvedURL):
                do {
                    let items = try FileManager.default.contentsOfDirectory(atPath: resolvedURL.path).sorted()
                    return (200, ["path": resolvedURL.path, "items": items])
                } catch {
                    return (400, ["error": "Could not list directory"])
                }
            }

        case "/files.read/read":
            guard currentPerms["fileRead"] == true else { return (403, ["error": "Permission is disabled: fileRead"]) }
            notifyActivity("Reading approved file")
            guard let rawPath = input["path"] as? String else { return (400, ["error": "Path is required"]) }
            switch resolveReadPath(rawPath, roots: currentRoots) {
            case .failure(let err):
                return (err.code, ["error": err.localizedDescription])
            case .success(let resolvedURL):
                guard let data = try? Data(contentsOf: resolvedURL),
                      data.count <= 1_000_000,
                      let text = String(data: data, encoding: .utf8) else {
                    return (400, ["error": "File unavailable, not UTF-8, or exceeds 1 MB"])
                }
                return (200, ["path": resolvedURL.path, "content": text])
            }

        case "/files.write/write":
            guard currentPerms["fileWrite"] == true else { return (403, ["error": "Permission is disabled: fileWrite"]) }
            notifyActivity("Saving approved file")
            guard let rawPath = input["path"] as? String,
                  let content = input["content"] as? String,
                  content.utf8.count <= 1_000_000 else {
                return (400, ["error": "Invalid path or content exceeds 1 MB"])
            }
            switch resolveWritePath(rawPath, roots: currentRoots) {
            case .failure(let err):
                return (err.code, ["error": err.localizedDescription])
            case .success(let targetURL):
                return atomicWriteFile(content: content, to: targetURL)
            }

        case "/shell/run":
            guard currentPerms["shell"] == true else { return (403, ["error": "Permission is disabled: shell"]) }
            notifyActivity("Running terminal command")
            return executeBoundedShell(input: input, requestId: requestId)

        case "/apps/open":
            guard currentPerms["apps"] == true else { return (403, ["error": "Permission is disabled: apps"]) }
            notifyActivity("Opening Mac application")
            return openApprovedApplication(input: input)

        case "/browser/open":
            guard currentPerms["browser"] == true else { return (403, ["error": "Permission is disabled: browser"]) }
            notifyActivity("Opening browser URL")
            return openSafeBrowserURL(input: input)

        case "/computer/screenshot":
            guard currentPerms["screenshot"] == true else { return (403, ["error": "Permission is disabled: screenshot"]) }
            notifyActivity("Capturing Mac screen")
            guard checkScreenRecordingPermission(prompt: (input["promptPermission"] as? Bool) == true) else {
                return (403, [
                    "error": "macOS Screen Recording permission is required. Open System Settings → Privacy & Security → Screen & System Audio Recording and enable My Assistants.",
                    "tcc": "screenRecording",
                ])
            }
            guard let image = CGWindowListCreateImage(.infinite, .optionOnScreenOnly, kCGNullWindowID, [.bestResolution]),
                  let data = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else {
                return (500, ["error": "Screenshot unavailable"])
            }
            return (200, ["image": "data:image/png;base64," + data.base64EncodedString()])

        case "/computer/context":
            guard currentPerms["screenshot"] == true else { return (403, ["error": "Permission is disabled: screenshot"]) }
            notifyActivity("Reading active window & clipboard")
            return readActiveContext(includeClipboard: (input["includeClipboard"] as? Bool) ?? true)

        case "/computer/ocr":
            guard currentPerms["screenshot"] == true else { return (403, ["error": "Permission is disabled: screenshot"]) }
            notifyActivity("Scanning Mac screen text (OCR)")
            guard checkScreenRecordingPermission(prompt: (input["promptPermission"] as? Bool) == true) else {
                return (403, [
                    "error": "macOS Screen Recording permission is required for screen OCR. Open System Settings → Privacy & Security → Screen & System Audio Recording and enable My Assistants.",
                    "tcc": "screenRecording",
                ])
            }
            return performScreenOCR(query: input["query"] as? String)

        case "/computer/click":
            guard currentPerms["input"] == true && currentPerms["mouse"] == true else {
                return (403, ["error": "Mouse input permission is disabled"])
            }
            notifyActivity("Clicking on Mac screen")
            guard checkAccessibilityPermission(prompt: (input["promptPermission"] as? Bool) == true) else {
                return (403, [
                    "error": "macOS Accessibility permission is required for mouse control. Open System Settings → Privacy & Security → Accessibility and enable My Assistants.",
                    "tcc": "accessibility",
                ])
            }
            guard let x = input["x"] as? Int, let y = input["y"] as? Int else {
                return (400, ["error": "Coordinates (x, y) required"])
            }
            let point = CGPoint(x: x, y: y)
            CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
            CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
            return (200, ["clicked": true, "x": x, "y": y])

        case "/computer/type":
            guard currentPerms["input"] == true && currentPerms["keyboard"] == true else {
                return (403, ["error": "Keyboard input permission is disabled"])
            }
            notifyActivity("Typing on Mac")
            guard checkAccessibilityPermission(prompt: (input["promptPermission"] as? Bool) == true) else {
                return (403, [
                    "error": "macOS Accessibility permission is required for keyboard control. Open System Settings → Privacy & Security → Accessibility and enable My Assistants.",
                    "tcc": "accessibility",
                ])
            }
            guard let text = input["text"] as? String, !text.isEmpty, text.utf8.count <= 4000 else {
                return (400, ["error": "Text is missing or exceeds 4000 bytes"])
            }
            for scalar in text.unicodeScalars {
                var value = UniChar(scalar.value)
                let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true)
                down?.keyboardSetUnicodeString(stringLength: 1, unicodeString: &value)
                down?.post(tap: .cghidEventTap)
                let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
                up?.keyboardSetUnicodeString(stringLength: 1, unicodeString: &value)
                up?.post(tap: .cghidEventTap)
            }
            return (200, ["typed": text.utf16.count])

        case "/computer/key":
            guard currentPerms["input"] == true && currentPerms["keyboard"] == true else {
                return (403, ["error": "Keyboard input permission is disabled"])
            }
            notifyActivity("Pressing key on Mac")
            guard checkAccessibilityPermission(prompt: (input["promptPermission"] as? Bool) == true) else {
                return (403, [
                    "error": "macOS Accessibility permission is required for keyboard control. Open System Settings → Privacy & Security → Accessibility and enable My Assistants.",
                    "tcc": "accessibility",
                ])
            }
            guard let key = input["key"] as? Int, key >= 0, key < 128 else {
                return (400, ["error": "Virtual key code (0..127) required"])
            }
            CGEvent(keyboardEventSource: nil, virtualKey: CGKeyCode(key), keyDown: true)?.post(tap: .cghidEventTap)
            CGEvent(keyboardEventSource: nil, virtualKey: CGKeyCode(key), keyDown: false)?.post(tap: .cghidEventTap)
            return (200, ["pressed": key])

        default:
            return (404, ["error": "Unknown action"])
        }
    }

    // MARK: - Canonical Path & Symlink Containment

    private func isContained(_ canonicalPath: String, inside roots: [URL]) -> Bool {
        for root in roots {
            let rootPath = root.path
            if canonicalPath == rootPath || canonicalPath.hasPrefix(rootPath + "/") {
                return true
            }
        }
        return false
    }

    private func resolveReadPath(_ rawPath: String, roots: [URL]) -> Result<URL, NSError> {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains("\0"), trimmed.count <= 4096 else {
            return .failure(NSError(domain: "Companion", code: 400, userInfo: [NSLocalizedDescriptionKey: "Invalid file path"]))
        }
        guard !roots.isEmpty else {
            return .failure(NSError(domain: "Companion", code: 403, userInfo: [NSLocalizedDescriptionKey: "Path is outside approved folders (no folders approved)"]))
        }
        let segments = trimmed.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        if segments.contains("..") {
            return .failure(NSError(domain: "Companion", code: 403, userInfo: [NSLocalizedDescriptionKey: "Path traversal (..) is not allowed"]))
        }
        guard trimmed.hasPrefix("/") else {
            return .failure(NSError(domain: "Companion", code: 403, userInfo: [NSLocalizedDescriptionKey: "Path must be absolute"]))
        }

        var resolvedBuf = [CChar](repeating: 0, count: Int(PATH_MAX))
        guard realpath(trimmed, &resolvedBuf) != nil else {
            // Check if parent is outside approved roots
            let parentPath = (trimmed as NSString).deletingLastPathComponent
            var parentBuf = [CChar](repeating: 0, count: Int(PATH_MAX))
            if realpath(parentPath, &parentBuf) != nil {
                let realParent = String(cString: parentBuf)
                if isContained(realParent, inside: roots) {
                    return .failure(NSError(domain: "Companion", code: 404, userInfo: [NSLocalizedDescriptionKey: "File or directory not found"]))
                }
            }
            return .failure(NSError(domain: "Companion", code: 403, userInfo: [NSLocalizedDescriptionKey: "Path is outside approved folders"]))
        }
        let canonical = String(cString: resolvedBuf)
        guard isContained(canonical, inside: roots) else {
            return .failure(NSError(domain: "Companion", code: 403, userInfo: [NSLocalizedDescriptionKey: "Path or symlink points outside approved folders"]))
        }
        return .success(URL(fileURLWithPath: canonical))
    }

    private func resolveWritePath(_ rawPath: String, roots: [URL]) -> Result<URL, NSError> {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains("\0"), trimmed.count <= 4096 else {
            return .failure(NSError(domain: "Companion", code: 400, userInfo: [NSLocalizedDescriptionKey: "Invalid file path"]))
        }
        guard !roots.isEmpty else {
            return .failure(NSError(domain: "Companion", code: 403, userInfo: [NSLocalizedDescriptionKey: "Path is outside approved folders (no folders approved)"]))
        }
        let segments = trimmed.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        if segments.contains("..") {
            return .failure(NSError(domain: "Companion", code: 403, userInfo: [NSLocalizedDescriptionKey: "Path traversal (..) is not allowed"]))
        }
        guard trimmed.hasPrefix("/") else {
            return .failure(NSError(domain: "Companion", code: 403, userInfo: [NSLocalizedDescriptionKey: "Path must be absolute"]))
        }

        let nsPath = trimmed as NSString
        let fileName = nsPath.lastPathComponent
        let parentPath = nsPath.deletingLastPathComponent
        guard !fileName.isEmpty, fileName != ".", fileName != ".." else {
            return .failure(NSError(domain: "Companion", code: 400, userInfo: [NSLocalizedDescriptionKey: "Invalid target filename"]))
        }

        var parentBuf = [CChar](repeating: 0, count: Int(PATH_MAX))
        guard realpath(parentPath, &parentBuf) != nil else {
            return .failure(NSError(domain: "Companion", code: 403, userInfo: [NSLocalizedDescriptionKey: "Parent directory is unavailable or outside approved folders"]))
        }
        let canonicalParent = String(cString: parentBuf)
        guard isContained(canonicalParent, inside: roots) else {
            return .failure(NSError(domain: "Companion", code: 403, userInfo: [NSLocalizedDescriptionKey: "Parent directory resolves outside approved folders"]))
        }

        let targetURL = URL(fileURLWithPath: canonicalParent, isDirectory: true).appendingPathComponent(fileName)
        var st = stat()
        if lstat(targetURL.path, &st) == 0 {
            if (st.st_mode & S_IFMT) == S_IFLNK {
                return .failure(NSError(domain: "Companion", code: 403, userInfo: [NSLocalizedDescriptionKey: "Refusing to write through a symbolic link"]))
            }
            var targetBuf = [CChar](repeating: 0, count: Int(PATH_MAX))
            if realpath(targetURL.path, &targetBuf) != nil {
                let canonicalTarget = String(cString: targetBuf)
                if !isContained(canonicalTarget, inside: roots) {
                    return .failure(NSError(domain: "Companion", code: 403, userInfo: [NSLocalizedDescriptionKey: "Target file resolves outside approved folders"]))
                }
            }
        }
        return .success(targetURL)
    }

    private func atomicWriteFile(content: String, to targetURL: URL) -> (Int, [String: Any]) {
        let parentDir = targetURL.deletingLastPathComponent()
        let tempName = ".assistant-tmp-\(targetURL.lastPathComponent)-\(UUID().uuidString)"
        let tempURL = parentDir.appendingPathComponent(tempName)
        do {
            guard let data = content.data(using: .utf8) else {
                return (400, ["error": "Content encoding error"])
            }
            try data.write(to: tempURL, options: .withoutOverwriting)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: tempURL.path)

            var st = stat()
            if lstat(targetURL.path, &st) == 0 && (st.st_mode & S_IFMT) == S_IFLNK {
                try? FileManager.default.removeItem(at: tempURL)
                return (403, ["error": "Refusing to overwrite symbolic link"])
            }

            if rename(tempURL.path, targetURL.path) != 0 {
                try? FileManager.default.removeItem(at: tempURL)
                return (400, ["error": "Could not atomically replace file"])
            }
            return (200, ["saved": targetURL.path])
        } catch {
            try? FileManager.default.removeItem(at: tempURL)
            return (400, ["error": "Could not save file"])
        }
    }

    // MARK: - Bounded Shell Execution

    private func executeBoundedShell(input: [String: Any], requestId: String) -> (Int, [String: Any]) {
        guard let command = input["command"] as? String,
              !command.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !command.contains("\0"),
              command.utf8.count <= 8000 else {
            return (400, ["error": "Invalid command"])
        }

        let rawTimeoutMs = (input["timeoutMs"] as? Int) ?? (((input["timeoutSeconds"] as? Int) ?? 15) * 1000)
        let timeoutMs = min(max(rawTimeoutMs, 50), 30_000)
        let rawMaxBytes = (input["maxOutputBytes"] as? Int) ?? 20_000
        let maxOutputBytes = min(max(rawMaxBytes, 128), 100_000)

        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/zsh")
        process.arguments = ["-lc", command]

        let outputPipe = Pipe()
        process.standardOutput = outputPipe
        process.standardError = outputPipe
        process.standardInput = FileHandle.nullDevice

        let bufferLock = NSLock()
        var collected = Data()
        var truncated = false

        let readHandle = outputPipe.fileHandleForReading
        readHandle.readabilityHandler = { handle in
            let chunk = handle.availableData
            if chunk.isEmpty {
                handle.readabilityHandler = nil
                return
            }
            bufferLock.lock()
            if collected.count < maxOutputBytes {
                let remaining = maxOutputBytes - collected.count
                if chunk.count <= remaining {
                    collected.append(chunk)
                } else {
                    collected.append(chunk.prefix(remaining))
                    truncated = true
                }
            } else {
                truncated = true
            }
            bufferLock.unlock()
        }

        do {
            try process.run()
        } catch {
            readHandle.readabilityHandler = nil
            return (500, ["error": "Command failed to launch"])
        }

        let pid = process.processIdentifier
        let taskRecord = ActiveShellTask(id: requestId, process: process, pid: pid)

        stateLock.lock()
        // Re-check enabled under lock in case emergency stop raced with launch
        if !enabled {
            stateLock.unlock()
            readHandle.readabilityHandler = nil
            CompanionService.killProcessGroupAndChildren(process: process, rootPid: pid)
            return (499, ["error": "Emergency stop: command terminated", "cancelled": true])
        }
        activeShellTasks[requestId] = taskRecord
        stateLock.unlock()

        process.terminationHandler = { _ in
            taskRecord.semaphore.signal()
        }

        let waitResult = taskRecord.semaphore.wait(timeout: .now() + .milliseconds(timeoutMs))
        readHandle.readabilityHandler = nil

        stateLock.lock()
        activeShellTasks.removeValue(forKey: requestId)
        stateLock.unlock()

        taskRecord.lock.lock()
        let cancelledReason = taskRecord.cancelledReason
        taskRecord.lock.unlock()

        if let cancelledReason {
            CompanionService.killProcessGroupAndChildren(process: process, rootPid: pid)
            bufferLock.lock()
            let partial = String(decoding: collected, as: UTF8.self)
            bufferLock.unlock()
            return (499, [
                "error": cancelledReason,
                "cancelled": true,
                "output": partial,
            ])
        }

        if waitResult == .timedOut || process.isRunning {
            CompanionService.killProcessGroupAndChildren(process: process, rootPid: pid)
            bufferLock.lock()
            let partial = String(decoding: collected, as: UTF8.self)
            let wasTruncated = truncated
            bufferLock.unlock()
            return (408, [
                "error": "Command timed out after \(timeoutMs) ms",
                "timedOut": true,
                "truncated": wasTruncated,
                "output": partial,
            ])
        }

        // Drain any remaining bytes up to cap if process exited cleanly
        let finalChunk = (try? readHandle.readToEnd()) ?? Data()
        bufferLock.lock()
        if !finalChunk.isEmpty {
            if collected.count < maxOutputBytes {
                let remaining = maxOutputBytes - collected.count
                if finalChunk.count <= remaining {
                    collected.append(finalChunk)
                } else {
                    collected.append(finalChunk.prefix(remaining))
                    truncated = true
                }
            } else {
                truncated = true
            }
        }
        let outputText = String(decoding: collected, as: UTF8.self)
        let wasTruncated = truncated
        bufferLock.unlock()

        return (200, [
            "exitCode": Int(process.terminationStatus),
            "output": outputText,
            "truncated": wasTruncated,
        ])
    }

    // MARK: - App & Browser Validation

    private func openApprovedApplication(input: [String: Any]) -> (Int, [String: Any]) {
        guard let rawPath = (input["path"] as? String) ?? (input["app"] as? String) else {
            return (400, ["error": "Application path required"])
        }
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains("\0") else {
            return (400, ["error": "Invalid application path"])
        }
        let segments = trimmed.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        if segments.contains("..") {
            return (403, ["error": "Path traversal (..) is not allowed in application paths"])
        }

        var resolvedBuf = [CChar](repeating: 0, count: Int(PATH_MAX))
        guard realpath(trimmed, &resolvedBuf) != nil else {
            return (403, ["error": "Application bundle does not exist or is not accessible"])
        }
        let canonical = String(cString: resolvedBuf)
        let url = URL(fileURLWithPath: canonical).standardizedFileURL
        guard url.pathExtension.lowercased() == "app" else {
            return (403, ["error": "Only .app bundles can be opened"])
        }
        guard url.path.hasPrefix("/Applications/") || url.path.hasPrefix("/System/Applications/") else {
            return (403, ["error": "Only applications in /Applications or /System/Applications can be opened"])
        }
        var isDir: ObjCBool = false
        let plistPath = url.appendingPathComponent("Contents/Info.plist").path
        guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir),
              isDir.boolValue,
              FileManager.default.fileExists(atPath: plistPath) else {
            return (403, ["error": "Target is not a valid macOS .app bundle"])
        }

        if ProcessInfo.processInfo.environment["MAC_COMPANION_DRY_RUN_OPEN"] == "1" {
            return (200, ["opened": url.path, "dryRun": true])
        }
        NSWorkspace.shared.open(url)
        return (200, ["opened": url.path])
    }

    private func openSafeBrowserURL(input: [String: Any]) -> (Int, [String: Any]) {
        guard let rawURL = input["url"] as? String else {
            return (400, ["error": "HTTP(S) URL required"])
        }
        let trimmed = rawURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 2048,
              let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              ["http", "https"].contains(scheme),
              let host = components.host, !host.isEmpty,
              components.user == nil, components.password == nil,
              let url = components.url else {
            return (400, ["error": "Safe HTTP(S) URL without embedded credentials is required"])
        }

        if ProcessInfo.processInfo.environment["MAC_COMPANION_DRY_RUN_OPEN"] == "1" {
            return (200, ["opened": url.absoluteString, "dryRun": true])
        }
        NSWorkspace.shared.open(url)
        return (200, ["opened": url.absoluteString])
    }

    // MARK: - Active Context & Vision Screen OCR

    private func readActiveContext(includeClipboard: Bool) -> (Int, [String: Any]) {
        var frontmostApp = ""
        var bundleId = ""
        var windowTitle = ""
        var clipboardText = ""

        let gather = {
            if let app = NSWorkspace.shared.frontmostApplication {
                frontmostApp = app.localizedName ?? ""
                bundleId = app.bundleIdentifier ?? ""
                let pid = app.processIdentifier
                if let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
                    if let win = list.first(where: { ($0[kCGWindowOwnerPID as String] as? pid_t) == pid && (($0[kCGWindowLayer as String] as? Int) ?? 1) == 0 }) {
                        windowTitle = (win[kCGWindowName as String] as? String) ?? ""
                    }
                }
            }
            if includeClipboard, let raw = NSPasteboard.general.string(forType: .string) {
                clipboardText = String(raw.prefix(4000))
            }
        }
        if Thread.isMainThread { gather() } else { DispatchQueue.main.sync(execute: gather) }

        return (200, [
            "frontmostApp": frontmostApp,
            "bundleId": bundleId,
            "windowTitle": windowTitle,
            "clipboard": clipboardText,
        ])
    }

    private func performScreenOCR(query: String?) -> (Int, [String: Any]) {
        guard let image = CGWindowListCreateImage(.infinite, .optionOnScreenOnly, kCGNullWindowID, [.bestResolution]) else {
            return (500, ["error": "Screenshot unavailable for OCR"])
        }
        let mainBounds = CGDisplayBounds(CGMainDisplayID())
        let screenW = mainBounds.width > 0 ? mainBounds.width : CGFloat(image.width)
        let screenH = mainBounds.height > 0 ? mainBounds.height : CGFloat(image.height)

        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = true

        let handler = VNImageRequestHandler(cgImage: image, options: [:])
        do {
            try handler.perform([request])
        } catch {
            return (500, ["error": "Vision OCR failed: \(error.localizedDescription)"])
        }

        let needle = query?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        let observations = request.results ?? []
        var items: [[String: Any]] = []
        for obs in observations {
            guard let top = obs.topCandidates(1).first else { continue }
            let text = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
            if text.isEmpty { continue }
            if !needle.isEmpty && !text.lowercased().contains(needle) { continue }
            let box = obs.boundingBox
            let x = Int((box.origin.x + box.size.width / 2.0) * screenW)
            let y = Int((1.0 - (box.origin.y + box.size.height / 2.0)) * screenH)
            let w = Int(box.size.width * screenW)
            let h = Int(box.size.height * screenH)
            items.append([
                "text": text,
                "x": x,
                "y": y,
                "width": w,
                "height": h,
                "confidence": Double(top.confidence),
            ])
            if items.count >= 120 { break }
        }
        return (200, [
            "screenWidth": Int(screenW),
            "screenHeight": Int(screenH),
            "count": items.count,
            "items": items,
        ])
    }

    // MARK: - WKScriptMessageHandler (In-App Pairing & Folder Approval)

    static var userScript: WKUserScript {
        let source = """
        window.assistantMacCompanion = {
          pair(code, serverUrl) {
            window.webkit?.messageHandlers?.assistantMacCompanion?.postMessage({ action: 'pair', code: String(code || ''), serverUrl: String(serverUrl || '') });
          },
          chooseFolder() {
            window.webkit?.messageHandlers?.assistantMacCompanion?.postMessage({ action: 'chooseFolder' });
          },
          emergencyStop() {
            window.webkit?.messageHandlers?.assistantMacCompanion?.postMessage({ action: 'emergencyStop' });
          }
        };
        """
        return WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true)
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame,
              let body = message.body as? [String: Any],
              let action = body["action"] as? String else { return }

        // Verify frame origin matches active server host
        let activeHost = stateLock.withLock { activeServerURL.host?.lowercased() ?? "127.0.0.1" }
        let frameHost = message.frameInfo.securityOrigin.host.lowercased()
        guard frameHost == activeHost || (activeHost == "127.0.0.1" && frameHost == "localhost") else { return }

        switch action {
        case "pair":
            guard let code = body["code"] as? String, !code.isEmpty else { return }
            pairWithServer(code: code) { [weak webView = message.webView] _ in
                DispatchQueue.main.async {
                    webView?.evaluateJavaScript("window.dispatchEvent(new CustomEvent('assistant-mac-companion-updated'))", completionHandler: nil)
                }
            }
        case "chooseFolder":
            DispatchQueue.main.async { [weak self, weak webView = message.webView] in
                guard let self else { return }
                let panel = NSOpenPanel()
                panel.canChooseFiles = false
                panel.canChooseDirectories = true
                panel.allowsMultipleSelection = false
                panel.prompt = "Approve Folder"
                panel.message = "Choose a folder that My Assistants is allowed to access when Mac file permissions are enabled."
                if panel.runModal() == .OK, let url = panel.url {
                    self.addApprovedFolder(url)
                    webView?.evaluateJavaScript("window.dispatchEvent(new CustomEvent('assistant-mac-companion-updated'))", completionHandler: nil)
                }
            }
        case "emergencyStop":
            emergencyStop(reason: "Emergency stop from Mac app")
            DispatchQueue.main.async { [weak webView = message.webView] in
                webView?.evaluateJavaScript("window.dispatchEvent(new CustomEvent('assistant-mac-companion-updated'))", completionHandler: nil)
            }
        default:
            break
        }
    }
}
