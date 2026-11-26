import AVFoundation
import SwiftUI
import WatchConnectivity
import Security

private struct Bot: Codable, Identifiable { let id: String; let name: String; var avatarShape: String?; var avatarColor: String? }
private struct Message: Codable, Identifiable {
    let seq: Int
    let role: String
    let text: String
    var cardType: String?
    var approvalId: String?
    var title: String?
    var detail: String?
    var question: String?
    var options: [String]?
    var id: Int { seq }
}
private struct Job: Codable, Identifiable { let id: String; let botId: String; let state: String }
private struct Roster: Codable { let bots: [Bot]; let release: String }
private struct Transcript: Codable { let rows: [Message] }
private struct Tasks: Codable { let jobs: [Job] }
private struct Accepted: Decodable {}
private struct MacStatus: Codable { let connected: Bool; let paired: Bool; let enabled: Bool; var deviceName: String? }
private struct Draft: Codable { var text = ""; var requestId: UUID? }

@MainActor
private final class WatchSpeaker: NSObject, ObservableObject, AVSpeechSynthesizerDelegate {
    private let synth = AVSpeechSynthesizer()
    @Published var speakingSeq: Int?

    override init() {
        super.init()
        synth.delegate = self
    }

    func toggle(seq: Int, text: String) {
        if speakingSeq == seq && synth.isSpeaking {
            stop()
            return
        }
        stop()
        let cleaned = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return }
        let utterance = AVSpeechUtterance(string: cleaned)
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate * 0.98
        speakingSeq = seq
        synth.speak(utterance)
    }

    func stop() {
        if synth.isSpeaking { synth.stopSpeaking(at: .immediate) }
        speakingSeq = nil
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor in self.speakingSeq = nil }
    }
    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        Task { @MainActor in self.speakingSeq = nil }
    }
}

private enum Credential {
    static let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "MyAssistants", kSecAttrAccount as String: "Watch"]
    static func read() -> String? {
        var item: CFTypeRef?
        var request = query
        request[kSecReturnData as String] = true
        guard SecItemCopyMatching(request as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }
    static func clear() { SecItemDelete(query as CFDictionary) }
    static func save(_ value: String) -> Bool {
        clear()
        var request = query
        request[kSecValueData as String] = Data(value.utf8)
        request[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        return SecItemAdd(request as CFDictionary, nil) == errSecSuccess
    }
}

private final class Pairing: NSObject, WCSessionDelegate {
    override init() {
        super.init()
        if WCSession.isSupported() {
            WCSession.default.delegate = self
            WCSession.default.activate()
        }
    }
    func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?) {
        receive(session.receivedApplicationContext)
    }
    func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
        receive(applicationContext)
    }
    private func receive(_ context: [String: Any]) {
        guard context["linked"] != nil else { return }
        DispatchQueue.main.async {
            NotificationCenter.default.post(name: Notification.Name("watchPairingUpdated"), object: nil, userInfo: context)
        }
    }
    func send(_ action: String) async throws -> [String: Any] {
        guard WCSession.isSupported(), WCSession.default.isReachable else {
            throw WatchError("Open My Assistants on your paired iPhone.")
        }
        return try await withCheckedThrowingContinuation { continuation in
            WCSession.default.sendMessage(["action": action], replyHandler: { result in
                if let error = result["error"] as? String { continuation.resume(throwing: WatchError(error)) }
                else { continuation.resume(returning: result) }
            }, errorHandler: { continuation.resume(throwing: $0) })
        }
    }
}

private struct WatchError: LocalizedError {
    let errorDescription: String?
    init(_ text: String) { errorDescription = text }
}

@MainActor
private final class WatchModel: ObservableObject {
    @Published var connected = Credential.read() != nil
    @Published var bots: [Bot] = []
    @Published var transcripts: [String: [Message]] = [:]
    @Published var jobs: [Job] = []
    @Published var macStatus: MacStatus?
    @Published var error: String?
    @Published var busy = false
    @Published var sending = false
    @Published var drafts: [String: Draft] = [:]
    private let pairing = Pairing()
    private let api = URL(string: "https://203-0-113-10.sslip.io/api/watch/v1/")!
    private let client = URLSession(configuration: .ephemeral)

    func connect(_ linking: Bool) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let result = try await pairing.send(linking ? "pair" : "unlink")
            if linking {
                guard let token = result["token"] as? String, Credential.save(token) else {
                    throw WatchError("Couldn’t save the connection.")
                }
                connected = true
                await refresh()
            } else {
                reset()
            }
        } catch { self.error = error.localizedDescription }
    }

    func receivePairing(_ context: [AnyHashable: Any]) async {
        if context["linked"] as? Bool == false {
            reset()
            return
        }
        guard let token = context["token"] as? String, Credential.save(token) else { return }
        connected = true
        error = nil
        await refresh()
    }

    private func reset() {
        Credential.clear()
        connected = false
        bots = []
        transcripts = [:]
        jobs = []
        drafts = [:]
        error = nil
    }

    private func request<T: Decodable>(_ path: String, body: Data? = nil, requestId: UUID? = nil) async throws -> T {
        guard let token = Credential.read(), let url = URL(string: path, relativeTo: api) else {
            throw WatchError("Connect your Apple Watch first.")
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        if let body, let requestId {
            request.httpMethod = "POST"
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.setValue(requestId.uuidString, forHTTPHeaderField: "Idempotency-Key")
        }
        let (data, response) = try await client.data(for: request)
        guard Credential.read() == token else { throw CancellationError() }
        switch (response as? HTTPURLResponse)?.statusCode {
        case 200: return try JSONDecoder().decode(T.self, from: data)
        case 401:
            reset()
            throw WatchError("Connect your Watch again on iPhone.")
        case 404 where path == "bots":
            throw WatchError("Update My Assistants from your Mac.")
        default:
            let details = (try? JSONSerialization.jsonObject(with: data)) as? [String: String]
            throw WatchError(details?["error"] ?? "The assistant server is unavailable.")
        }
    }

    func refresh(bot: String? = nil) async {
        do {
            if let bot {
                let result: Transcript = try await request("bots/\(bot)/rows")
                transcripts[bot] = result.rows
            } else {
                let roster: Roster = try await request("bots")
                bots = roster.bots
            }
            let result: Tasks = try await request("jobs")
            jobs = result.jobs
            if let mac: MacStatus = try? await request("mac/status") {
                macStatus = mac
            }
            error = nil
        } catch {
            if !Task.isCancelled { self.error = error.localizedDescription }
        }
    }

    func send(bot: String) async {
        guard !sending, var draft = drafts[bot], !draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        sending = true
        defer { sending = false }
        let id = draft.requestId ?? UUID()
        draft.requestId = id
        drafts[bot] = draft
        do {
            let data = try JSONEncoder().encode(["text": draft.text])
            let _: Accepted = try await request("bots/\(bot)/messages", body: data, requestId: id)
            drafts[bot] = nil
            await refresh(bot: bot)
        } catch { self.error = error.localizedDescription }
    }

    func decideApproval(bot: String, approvalId: String, decision: String) async {
        guard !sending else { return }
        sending = true
        defer { sending = false }
        do {
            let data = try JSONEncoder().encode(["decision": decision])
            let _: Accepted = try await request("bots/\(bot)/approvals/\(approvalId)", body: data, requestId: UUID())
            await refresh(bot: bot)
        } catch { self.error = error.localizedDescription }
    }

    func answerQuestion(bot: String, option: String) async {
        guard !sending else { return }
        sending = true
        defer { sending = false }
        do {
            let data = try JSONEncoder().encode(["text": option])
            let _: Accepted = try await request("bots/\(bot)/messages", body: data, requestId: UUID())
            await refresh(bot: bot)
        } catch { self.error = error.localizedDescription }
    }

    func emergencyStopMac() async {
        guard !sending else { return }
        sending = true
        defer { sending = false }
        do {
            let data = Data("{}".utf8)
            let _: Accepted = try await request("mac/emergency-stop", body: data, requestId: UUID())
            await refresh()
        } catch { self.error = error.localizedDescription }
    }
}

@main
struct WatchApp: App {
    @StateObject private var model = WatchModel()

    var body: some Scene {
        WindowGroup { HomeView(model: model) }
    }
}

private struct Figurine: View {
    let bot: Bot
    var size: CGFloat = 64
    var working = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var phase
    @Environment(\.isLuminanceReduced) private var dimmed
    private var shape: String {
        let value = bot.avatarShape ?? "blob"
        let fallback = ["bean":"teardrop", "squircle":"square", "capsule":"tablet", "cylinder":"tablet", "gem":"hex", "crystal":"hex", "shield":"house", "dome":"house", "arch":"house", "leaf":"teardrop"]
        return fallback[value] ?? value
    }
    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 15, paused: reduceMotion || phase != .active || dimmed)) { timeline in
            let animate = !reduceMotion && phase == .active && !dimmed
            let offset = Double(bot.id.utf8.reduce(0) { $0 + Int($1) } % 100) / 20
            let time = animate ? timeline.date.timeIntervalSinceReferenceDate + offset : 0
            let blink = animate && time.truncatingRemainder(dividingBy: 5) < 0.16
            ZStack {
                Image(shape + "-body").resizable().scaledToFit().foregroundStyle(bot.tint)
                Image(shape + "-eyes").resizable().scaledToFit()
                    .foregroundStyle(bot.avatarColor == "white" ? Color.black : Color.white)
                    .scaleEffect(x: 1, y: blink ? 0.12 : 1)
            }
            .scaleEffect(1 + (animate ? sin(time * 1.8) * 0.035 : 0))
            .rotationEffect(.degrees(animate && working ? sin(time * 3) * 5 : 0))
            .offset(y: animate ? sin(time * 1.8) * 2 : 0)
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

private extension Bot {
    var tint: Color {
        let colors: [String: UInt32] = ["black":0x596371, "brown":0xA06B39, "red":0xFB2B3E,
            "orange":0xFD690F, "yellow":0xF59312, "green":0x14C16F, "cyan":0x13B7A2,
            "blue":0x1E86FC, "violet":0x8F59F9, "magenta":0xF93498, "gray":0x959595, "white":0xF7F4EE]
        let hex = colors[avatarColor ?? "black"] ?? 0x596371
        return Color(red: Double(hex >> 16) / 255, green: Double((hex >> 8) & 255) / 255, blue: Double(hex & 255) / 255)
    }
}

private struct StatusBadge: View {
    let state: String
    private var active: Bool { ["running", "queued"].contains(state) }
    var body: some View {
        HStack(spacing: 5) {
            Circle().fill(active ? Color.mint : Color.secondary).frame(width: 5, height: 5)
            Text(state.replacingOccurrences(of: "_", with: " ").capitalized)
                .font(.system(.caption2, design: .rounded, weight: .medium))
        }
        .foregroundStyle(.secondary)
    }
}

private struct HomeView: View {
    @ObservedObject var model: WatchModel
    @Environment(\.scenePhase) private var phase
    var body: some View {
        NavigationStack {
            List {
                if let error = model.error { Label(error, systemImage: "wifi.exclamationmark").font(.footnote).foregroundStyle(.orange) }
                if model.connected {
                    if let mac = model.macStatus, mac.enabled {
                        Button(role: .destructive) {
                            Task { await model.emergencyStopMac() }
                        } label: {
                            Label("Emergency Stop Mac", systemImage: "stop.circle.fill")
                                .font(.system(.footnote, design: .rounded, weight: .semibold))
                        }
                        .listRowBackground(RoundedRectangle(cornerRadius: 18).fill(Color.red.opacity(0.22)))
                    }
                    ForEach(model.bots) { bot in
                        NavigationLink {
                            ConversationView(model: model, bot: bot)
                        } label: {
                            HStack(spacing: 4) {
                                Figurine(bot: bot, size: 60, working: model.jobs.first { $0.botId == bot.id }?.state == "running")
                                VStack(alignment: .leading, spacing: 5) {
                                    Text(bot.name).font(.system(.headline, design: .rounded)).lineLimit(2)
                                    StatusBadge(state: model.jobs.first { $0.botId == bot.id }?.state ?? "ready")
                                }
                            }.padding(.vertical, 7)
                        }
                        .listRowBackground(RoundedRectangle(cornerRadius: 23).fill(bot.tint.opacity(0.14)))
                    }
                    if model.bots.isEmpty { Text("Your assistants will appear here.").foregroundStyle(.secondary) }
                    NavigationLink {
                        List {
                            if model.jobs.isEmpty { Label("No tasks yet", systemImage: "checkmark.circle").foregroundStyle(.secondary) }
                            ForEach(model.jobs) { job in
                                VStack(alignment: .leading, spacing: 8) {
                                    Text(model.bots.first { $0.id == job.botId }?.name ?? "Assistant").font(.headline)
                                    StatusBadge(state: job.state)
                                }.padding(.vertical, 6)
                            }
                        }.navigationTitle("Activity").refreshable { await model.refresh() }
                    } label: { Label("Activity", systemImage: "waveform.path") }
                    NavigationLink {
                        List {
                            Label("Connected to iPhone", systemImage: "iphone.and.arrow.forward")
                            if let mac = model.macStatus, mac.paired {
                                Label(mac.enabled ? "Mac Access: Active" : (mac.connected ? "Mac Access: Standby" : "Mac Offline"), systemImage: "desktopcomputer")
                                Button("Emergency Stop Mac", role: .destructive) { Task { await model.emergencyStopMac() } }
                            }
                            Button("Disconnect Watch", role: .destructive) { Task { await model.connect(false) } }
                        }.navigationTitle("Connection")
                    } label: { Label("Connection", systemImage: "link") }
                } else {
                    VStack(spacing: 12) {
                        Image(systemName: "bubble.left.and.bubble.right.fill").font(.largeTitle).foregroundStyle(.mint)
                        Text("Your team.\nOn your wrist.").font(.system(.title3, design: .rounded, weight: .bold)).multilineTextAlignment(.center)
                        Text("Open My Assistants on your iPhone to connect.").font(.footnote).foregroundStyle(.secondary)
                        Button("Connect Watch") { Task { await model.connect(true) } }.tint(.mint)
                    }.padding(.vertical, 12)
                }
            }
            .navigationTitle("Assistants")
            .disabled(model.busy)
            .overlay { if model.busy { ProgressView().padding().background(.ultraThinMaterial, in: Capsule()) } }
            .refreshable { if model.connected { await model.refresh() } }
            .task(id: phase) {
                guard phase == .active else { return }
                while !Task.isCancelled && model.connected {
                    await model.refresh()
                    try? await Task.sleep(for: .seconds(15))
                }
            }
        }.tint(.mint)
        .onReceive(NotificationCenter.default.publisher(for: Notification.Name("watchPairingUpdated"))) { notification in
            Task { await model.receivePairing(notification.userInfo ?? [:]) }
        }
    }
}

private struct ConversationView: View {
    @ObservedObject var model: WatchModel
    @StateObject private var speaker = WatchSpeaker()
    @Environment(\.scenePhase) private var phase
    @State private var composing = false
    let bot: Bot
    var body: some View {
        ScrollView {
            LazyVStack(spacing: 12) {
                Figurine(bot: bot, size: 80, working: model.jobs.first { $0.botId == bot.id }?.state == "running")
                if let job = model.jobs.first(where: { $0.botId == bot.id }) { StatusBadge(state: job.state) }
                if let error = model.error { Text(error).font(.footnote).foregroundStyle(.orange) }
                if (model.transcripts[bot.id] ?? []).isEmpty {
                    Text("What’s on your mind?").font(.system(.headline, design: .rounded))
                    Text("Send a message to get started.").font(.footnote).foregroundStyle(.secondary)
                }
                ForEach(Array((model.transcripts[bot.id] ?? []).reversed())) { message in
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text(message.role == "user" ? "You" : (message.cardType != nil ? "Action Required" : bot.name))
                                .font(.system(.caption2, design: .rounded, weight: .semibold))
                                .foregroundStyle(message.role == "user" ? Color.mint : (message.cardType != nil ? Color.orange : bot.tint))
                            Spacer()
                            if message.role == "assistant" {
                                Button {
                                    speaker.toggle(seq: message.seq, text: message.text)
                                } label: {
                                    Image(systemName: speaker.speakingSeq == message.seq ? "stop.circle.fill" : "speaker.wave.2.fill")
                                        .font(.caption2)
                                        .foregroundStyle(speaker.speakingSeq == message.seq ? Color.orange : Color.secondary)
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel(speaker.speakingSeq == message.seq ? "Stop speaking" : "Speak reply")
                            }
                        }
                        Text(message.text).font(.system(.body, design: .rounded))
                        if let detail = message.detail, !detail.isEmpty {
                            Text(detail)
                                .font(.system(.caption2, design: .monospaced))
                                .foregroundStyle(.secondary)
                                .lineLimit(3)
                        }
                        if message.cardType == "approval", let approvalId = message.approvalId {
                            HStack(spacing: 6) {
                                Button("Approve") {
                                    Task { await model.decideApproval(bot: bot.id, approvalId: approvalId, decision: "allow") }
                                }
                                .tint(.mint)
                                .buttonStyle(.borderedProminent)
                                .disabled(model.sending)
                                Button("Deny", role: .destructive) {
                                    Task { await model.decideApproval(bot: bot.id, approvalId: approvalId, decision: "deny") }
                                }
                                .buttonStyle(.bordered)
                                .disabled(model.sending)
                            }
                            .padding(.top, 4)
                        } else if message.cardType == "question", let options = message.options, !options.isEmpty {
                            VStack(alignment: .leading, spacing: 4) {
                                ForEach(options, id: \.self) { opt in
                                    Button(opt) {
                                        Task { await model.answerQuestion(bot: bot.id, option: opt) }
                                    }
                                    .buttonStyle(.bordered)
                                    .disabled(model.sending)
                                }
                            }
                            .padding(.top, 4)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(12)
                    .background(message.role == "user" ? Color.mint.opacity(0.12) : (message.cardType != nil ? Color.orange.opacity(0.16) : Color.white.opacity(0.07)), in: RoundedRectangle(cornerRadius: 18))
                    .padding(message.role == "user" ? .leading : .trailing, 8)
                }
            }.padding(.horizontal, 8).padding(.bottom, 8)
        }
        .navigationTitle(bot.name)
        .safeAreaInset(edge: .bottom) {
            Button { composing = true } label: {
                Label(model.drafts[bot.id]?.text.isEmpty == false ? "Continue draft" : "Message", systemImage: "square.and.pencil")
                    .font(.system(.body, design: .rounded, weight: .semibold)).frame(maxWidth: .infinity)
            }
            .tint(.mint).buttonStyle(.borderedProminent).padding(.horizontal, 8).padding(.bottom, 4)
            .background(.ultraThinMaterial)
        }
        .sheet(isPresented: $composing) {
            List {
                TextField("Type or dictate", text: Binding(
                    get: { model.drafts[bot.id]?.text ?? "" },
                    set: { model.drafts[bot.id] = Draft(text: $0) }
                )).disabled(model.sending)
                if let error = model.error { Text(error).font(.footnote).foregroundStyle(.orange) }
                Button {
                    Task {
                        await model.send(bot: bot.id)
                        if model.drafts[bot.id] == nil { composing = false }
                    }
                } label: {
                    if model.sending { ProgressView() }
                    else { Label(model.drafts[bot.id]?.requestId == nil ? "Send" : "Retry", systemImage: "arrow.up") }
                }
                .tint(.mint)
                .disabled(model.sending || model.drafts[bot.id]?.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty != false)
            }.navigationTitle("Message")
        }
        .task(id: phase) {
            guard phase == .active else { return }
            while !Task.isCancelled && model.connected {
                await model.refresh(bot: bot.id)
                try? await Task.sleep(for: .seconds(5))
            }
        }
    }
}
