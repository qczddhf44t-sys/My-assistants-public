import AVFoundation
import Foundation
import Speech
import WebKit

/// JS ↔ native voice bridge for the WKWebView wrappers.
/// The page talks to `window.webkit.messageHandlers.assistantVoice` and receives
/// events through `window.__assistantVoiceFromNative`.
final class AssistantVoiceBridge: NSObject, WKScriptMessageHandler, AVSpeechSynthesizerDelegate {
    static let handlerName = "assistantVoice"
    static let userScript = WKUserScript(
        source: "window.__ASSISTANT_NATIVE_VOICE__=true;",
        injectionTime: .atDocumentStart,
        forMainFrameOnly: true
    )

    private weak var webView: WKWebView?
    private let synthesizer = AVSpeechSynthesizer()
    private var audioEngine: AVAudioEngine?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var silenceTimer: DispatchSourceTimer?
    private var lastTranscript = ""
    private var lastPartialAt = Date.distantPast
    private var isListening = false
    private var isSpeaking = false
    private var currentSpeakId: Any = 0
    private var tapInstalled = false
    #if os(iOS)
    private var interruptionObserver: NSObjectProtocol?
    #endif

    private let silenceInterval: TimeInterval = 1.35

    func attach(to webView: WKWebView) {
        self.webView = webView
        synthesizer.delegate = self
        #if os(iOS)
        if interruptionObserver == nil {
            interruptionObserver = NotificationCenter.default.addObserver(
                forName: AVAudioSession.interruptionNotification,
                object: AVAudioSession.sharedInstance(),
                queue: .main
            ) { [weak self] notification in
                self?.handleAudioInterruption(notification)
            }
        }
        #endif
        NSLog("My Assistants: native voice bridge registered")
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == Self.handlerName else { return }
        let dict = Self.dictionary(from: message.body)
        let type = (dict["type"] as? String) ?? ""
        let lang = (dict["lang"] as? String) ?? "en-US"
        let text = (dict["text"] as? String) ?? ""
        switch type {
        case "warmup":
            requestPermissions { [weak self] error in
                if let error { self?.send(["type": "error", "error": error]) }
                else { self?.send(["type": "ready"]) }
            }
        case "listen":
            startListening(lang: lang)
        case "stopListen":
            stopListening(notify: false)
        case "speak":
            stopListening(notify: false)
            speak(text: text, lang: lang, id: dict["id"] ?? 0)
        case "stopSpeak", "stop":
            stopSpeaking()
            if type == "stop" { stopListening(notify: false) }
        default:
            NSLog("My Assistants: unknown voice message %@", type)
        }
    }

    // MARK: - Permissions

    private func requestPermissions(completion: @escaping (String?) -> Void) {
        let finish: (String?) -> Void = { error in
            DispatchQueue.main.async { completion(error) }
        }
        let requestMic: () -> Void = {
            Self.requestMicrophone { granted in
                finish(granted ? nil : "not-allowed")
            }
        }
        let speechStatus = SFSpeechRecognizer.authorizationStatus()
        switch speechStatus {
        case .authorized:
            requestMic()
        case .denied, .restricted:
            finish("not-allowed")
        case .notDetermined:
            SFSpeechRecognizer.requestAuthorization { status in
                if status == .authorized { requestMic() }
                else { finish("not-allowed") }
            }
        @unknown default:
            finish("not-available")
        }
    }

    private static func requestMicrophone(completion: @escaping (Bool) -> Void) {
        #if os(iOS)
        if #available(iOS 17.0, *) {
            AVAudioApplication.requestRecordPermission { granted in
                completion(granted)
            }
        } else {
            AVAudioSession.sharedInstance().requestRecordPermission { granted in
                completion(granted)
            }
        }
        #else
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized:
            completion(true)
        case .denied, .restricted:
            completion(false)
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .audio, completionHandler: completion)
        @unknown default:
            completion(false)
        }
        #endif
    }

    #if os(iOS)
    private func configureAudioSession() throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP, .mixWithOthers])
        try session.setActive(true, options: [])
    }

    private func handleAudioInterruption(_ notification: Notification) {
        guard let info = notification.userInfo,
              let rawType = info[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: rawType) else { return }
        switch type {
        case .began:
            if isListening { stopListening(notify: true) }
        case .ended:
            try? configureAudioSession()
            let rawOpts = (info[AVAudioSessionInterruptionOptionKey] as? UInt) ?? 0
            let opts = AVAudioSession.InterruptionOptions(rawValue: rawOpts)
            if opts.contains(.shouldResume) {
                send(["type": "ready"])
            }
        @unknown default:
            break
        }
    }
    #endif

    // MARK: - Speech-to-text

    private func startListening(lang: String) {
        requestPermissions { [weak self] error in
            guard let self else { return }
            if let error {
                self.send(["type": "error", "error": error])
                return
            }
            self.beginRecognition(lang: lang)
        }
    }

    private func beginRecognition(lang: String) {
        stopListening(notify: false)
        #if os(iOS)
        do { try configureAudioSession() }
        catch {
            send(["type": "error", "error": "audio-capture"])
            return
        }
        #endif

        let recognizer = makeRecognizer(lang: lang)
        guard let recognizer, recognizer.isAvailable else {
            send(["type": "error", "error": "not-available"])
            return
        }

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.taskHint = .dictation
        if recognizer.supportsOnDeviceRecognition == false {
            request.requiresOnDeviceRecognition = false
        }

        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            send(["type": "error", "error": "audio-capture"])
            return
        }
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
            self?.recognitionRequest?.append(buffer)
        }
        tapInstalled = true

        engine.prepare()
        do { try engine.start() }
        catch {
            input.removeTap(onBus: 0)
            send(["type": "error", "error": "audio-capture"])
            return
        }

        audioEngine = engine
        recognitionRequest = request
        lastTranscript = ""
        lastPartialAt = Date()
        isListening = true

        recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
            guard let self, self.isListening else { return }
            if let result {
                let text = result.bestTranscription.formattedString
                DispatchQueue.main.async {
                    guard self.isListening else { return }
                    self.lastTranscript = text
                    self.lastPartialAt = Date()
                    if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        self.send(["type": result.isFinal ? "final" : "partial", "text": text])
                    }
                    if result.isFinal {
                        self.finishListening(sendFinal: false)
                    } else {
                        self.armSilenceTimer()
                    }
                }
            } else if let error {
                let ns = error as NSError
                DispatchQueue.main.async {
                    guard self.isListening else { return }
                    // Cancellation after a deliberate stop is not an error.
                    if ns.domain == "kAFAssistantErrorDomain" && (ns.code == 216 || ns.code == 301) {
                        self.finishListening(sendFinal: true)
                        return
                    }
                    if !self.lastTranscript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        self.finishListening(sendFinal: true)
                        return
                    }
                    self.stopListening(notify: false)
                    self.send(["type": "error", "error": "no-speech"])
                    self.send(["type": "listenEnded"])
                }
            }
        }
        armSilenceTimer()
        NSLog("My Assistants: native voice listening started")
    }

    private func makeRecognizer(lang: String) -> SFSpeechRecognizer? {
        let normalized = lang.replacingOccurrences(of: "_", with: "-")
        if let recognizer = SFSpeechRecognizer(locale: Locale(identifier: normalized)) { return recognizer }
        let base = normalized.split(separator: "-").first.map(String.init) ?? "en"
        if let recognizer = SFSpeechRecognizer(locale: Locale(identifier: base)) { return recognizer }
        return SFSpeechRecognizer()
    }

    private func armSilenceTimer() {
        silenceTimer?.cancel()
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.main)
        timer.schedule(deadline: .now() + silenceInterval, repeating: .never)
        timer.setEventHandler { [weak self] in
            guard let self, self.isListening else { return }
            let text = self.lastTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty, Date().timeIntervalSince(self.lastPartialAt) >= self.silenceInterval {
                self.finishListening(sendFinal: true)
            } else if text.isEmpty {
                self.armSilenceTimer()
            }
        }
        timer.resume()
        silenceTimer = timer
    }

    private func finishListening(sendFinal: Bool) {
        let text = lastTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
        if sendFinal, !text.isEmpty {
            send(["type": "final", "text": text])
        }
        stopListening(notify: true)
    }

    private func stopListening(notify: Bool) {
        silenceTimer?.cancel()
        silenceTimer = nil
        let wasListening = isListening
        isListening = false
        recognitionRequest?.endAudio()
        recognitionTask?.cancel()
        recognitionTask = nil
        recognitionRequest = nil
        if let engine = audioEngine {
            if tapInstalled {
                engine.inputNode.removeTap(onBus: 0)
                tapInstalled = false
            }
            if engine.isRunning { engine.stop() }
        }
        audioEngine = nil
        tapInstalled = false
        if notify, wasListening {
            send(["type": "listenEnded"])
        }
    }

    // MARK: - Text-to-speech

    private func speak(text: String, lang: String, id: Any) {
        let spoken = text.trimmingCharacters(in: .whitespacesAndNewlines)
        currentSpeakId = id
        guard !spoken.isEmpty else {
            send(["type": "speakEnd", "id": id])
            return
        }
        #if os(iOS)
        do { try configureAudioSession() }
        catch { NSLog("My Assistants: audio session for speak failed: %@", error.localizedDescription) }
        #endif
        if synthesizer.isSpeaking { synthesizer.stopSpeaking(at: .immediate) }
        let utterance = AVSpeechUtterance(string: spoken)
        utterance.voice = Self.bestVoice(for: lang)
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate * 0.96
        utterance.pitchMultiplier = 1.0
        utterance.preUtteranceDelay = 0.05
        utterance.postUtteranceDelay = 0.05
        isSpeaking = true
        send(["type": "speakStart"])
        synthesizer.speak(utterance)
        let voiceName = utterance.voice?.name ?? "default"
        NSLog("My Assistants: speaking with voice %@", voiceName)
    }

    private func stopSpeaking() {
        if synthesizer.isSpeaking || synthesizer.isPaused {
            synthesizer.stopSpeaking(at: .immediate)
        }
        if isSpeaking {
            isSpeaking = false
            send(["type": "speakEnd", "id": currentSpeakId])
        }
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.isSpeaking else { return }
            self.isSpeaking = false
            self.send(["type": "speakEnd", "id": self.currentSpeakId])
        }
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.isSpeaking else { return }
            self.isSpeaking = false
            self.send(["type": "speakEnd", "id": self.currentSpeakId])
        }
    }

    static func bestVoice(for language: String) -> AVSpeechSynthesisVoice? {
        let target = language.replacingOccurrences(of: "_", with: "-")
        let targetBase = target.split(separator: "-").first.map { String($0).lowercased() } ?? "en"
        let voices = AVSpeechSynthesisVoice.speechVoices()

        func languageScore(_ voice: AVSpeechSynthesisVoice) -> Int {
            let id = voice.language.replacingOccurrences(of: "_", with: "-").lowercased()
            if id.caseInsensitiveCompare(target) == .orderedSame { return 3 }
            if id == targetBase || id.hasPrefix(targetBase + "-") { return 2 }
            return 0
        }

        func qualityScore(_ voice: AVSpeechSynthesisVoice) -> Int {
            var score = 0
            switch voice.quality {
            case .premium: score += 300
            case .enhanced: score += 200
            default: break
            }
            let blob = (voice.name + " " + voice.identifier).lowercased()
            if blob.contains("premium") { score += 80 }
            if blob.contains("siri") || blob.contains("personal") { score += 70 }
            if blob.contains("enhanced") { score += 60 }
            if blob.contains("neural") || blob.contains("natural") { score += 50 }
            if blob.contains("super") || blob.contains("eloquent") { score += 40 }
            if blob.contains("compact") { score -= 40 }
            return score
        }

        let ranked = voices.compactMap { voice -> (AVSpeechSynthesisVoice, Int, Int)? in
            let lang = languageScore(voice)
            guard lang > 0 else { return nil }
            return (voice, lang, qualityScore(voice))
        }
        return ranked.max(by: { ($0.1, $0.2) < ($1.1, $1.2) })?.0
            ?? AVSpeechSynthesisVoice(language: language)
            ?? AVSpeechSynthesisVoice(language: targetBase)
    }

    // MARK: - JS

    private func send(_ event: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: event, options: []),
              let json = String(data: data, encoding: .utf8) else { return }
        let script = "window.__assistantVoiceFromNative&&window.__assistantVoiceFromNative(\(json));"
        if Thread.isMainThread {
            self.webView?.evaluateJavaScript(script, completionHandler: nil)
        } else {
            DispatchQueue.main.async { [weak self] in
                self?.webView?.evaluateJavaScript(script, completionHandler: nil)
            }
        }
    }

    private static func dictionary(from body: Any) -> [String: Any] {
        if let dict = body as? [String: Any] { return dict }
        if let text = body as? String, let data = text.data(using: .utf8),
           let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            return dict
        }
        return [:]
    }
}
