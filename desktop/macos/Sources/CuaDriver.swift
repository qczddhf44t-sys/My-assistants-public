import Darwin
import Foundation

/// Keeps Cua's window snapshots and cursor on a single local MCP connection.
final class CuaDriver {
    private let lock = NSLock()
    private var connection: Connection?
    private var activeRequest: String?
    private var lastFinish = DispatchTime.now()

    static let executable = URL(fileURLWithPath: "/Applications/CuaDriver.app/Contents/MacOS/cua-driver")

    var installed: Bool { FileManager.default.isExecutableFile(atPath: Self.executable.path) }

    struct Failure: LocalizedError {
        var status: Int
        var message: String
        var errorDescription: String? { message }
    }

    func begin(_ requestId: String) throws -> Connection {
        try lock.withLock {
            guard activeRequest == nil else {
                throw Failure(status: 409, message: "A background Mac action is already running.")
            }
            guard installed else {
                throw Failure(status: 503, message: "CuaDriver.app is required in /Applications for background Mac control.")
            }
            // The daemon releases idle MCP sessions after five minutes.
            if DispatchTime.now() >= lastFinish + .seconds(240),
               let connection, connection.process.isRunning {
                connection.process.terminate()
                self.connection = nil
            }
            let running = connection.flatMap { $0.process.isRunning ? $0 : nil }
            let next = try running ?? Connection(executable: Self.executable)
            connection = next
            activeRequest = requestId
            return next
        }
    }

    func finish(_ requestId: String) {
        lock.withLock {
            if activeRequest == requestId {
                activeRequest = nil
                lastFinish = .now()
            }
        }
    }

    func stop(requestId: String? = nil) {
        lock.withLock {
            if let requestId, activeRequest != requestId { return }
            if let connection, connection.process.isRunning { connection.process.terminate() }
            connection = nil
            activeRequest = nil
        }
    }

    final class Connection {
        let process = Process()
        private let input = Pipe()
        private let output = Pipe()
        private var buffer = Data()
        private var nextID = 0
        private var initialized = false
        private var sessionStarted = false
        private var cursorEnabled = false
        private let session = "My Assistants " + String(UUID().uuidString.prefix(8))

        init(executable: URL) throws {
            process.executableURL = executable
            process.arguments = ["mcp"]
            process.standardInput = input
            process.standardOutput = output
            process.standardError = FileHandle.nullDevice
            try process.run()
            // A cancelled child can close its pipe between a check and a write.
            _ = fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
        }

        func call(_ name: String, arguments: [String: Any], showCursor: Bool) throws -> [String: Any] {
            let deadline = DispatchTime.now() + .seconds(22)
            if !initialized {
                _ = try rpc("initialize", [
                    "protocolVersion": "2025-06-18",
                    "capabilities": [:],
                    "clientInfo": ["name": "My Assistants", "version": "1.0"],
                ], deadline: deadline)
                try send(["jsonrpc": "2.0", "method": "notifications/initialized"])
                initialized = true
            }
            if !sessionStarted {
                _ = try invoke("start_session", ["session": session], deadline: deadline)
                sessionStarted = true
            }
            if showCursor && !cursorEnabled {
                _ = try invoke("set_agent_cursor_enabled", ["session": session, "enabled": true], deadline: deadline)
                cursorEnabled = true
            }
            var args = arguments
            args["session"] = session
            return try invoke(name, args, deadline: deadline)
        }

        private func invoke(_ name: String, _ args: [String: Any], deadline: DispatchTime) throws -> [String: Any] {
            let result = try rpc("tools/call", ["name": name, "arguments": args], deadline: deadline)
            let content = result["content"] as? [[String: Any]] ?? []
            let text = content.compactMap { $0["text"] as? String }.joined(separator: "\n")
            if result["isError"] as? Bool == true {
                throw Failure(status: 422, message: String((text.isEmpty ? "Cua Driver refused the action." : text).prefix(2000)))
            }
            let detail = (result["structuredContent"] as? [String: Any]).flatMap {
                try? JSONSerialization.data(withJSONObject: $0)
            }.flatMap { String(data: $0, encoding: .utf8) }
            var reply: [String: Any] = ["text": String((detail ?? text).prefix(40_000))]
            if let image = content.first(where: { $0["type"] as? String == "image" }),
               let mime = image["mimeType"] as? String, ["image/png", "image/jpeg"].contains(mime),
               let data = image["data"] as? String, data.utf8.count < 1_500_000 {
                reply["image"] = "data:\(mime);base64,\(data)"
            }
            return reply
        }

        private func send(_ message: [String: Any]) throws {
            var data = try JSONSerialization.data(withJSONObject: message)
            data.append(0x0a)
            try input.fileHandleForWriting.write(contentsOf: data)
        }

        private func rpc(_ method: String, _ params: [String: Any], deadline: DispatchTime) throws -> [String: Any] {
            nextID += 1
            let id = nextID
            try send(["jsonrpc": "2.0", "id": id, "method": method, "params": params])
            let descriptor = output.fileHandleForReading.fileDescriptor
            while DispatchTime.now() < deadline {
                if let newline = buffer.firstIndex(of: 0x0a) {
                    let line = buffer.prefix(upTo: newline)
                    buffer.removeSubrange(...newline)
                    guard let message = try JSONSerialization.jsonObject(with: line) as? [String: Any],
                          message["id"] as? Int == id else { continue }
                    if let result = message["result"] as? [String: Any] { return result }
                    let error = message["error"] as? [String: Any]
                    throw Failure(status: 502, message: error?["message"] as? String ?? "Invalid Cua Driver response.")
                }
                let now = DispatchTime.now().uptimeNanoseconds
                guard now < deadline.uptimeNanoseconds else { break }
                let timeout = Int32((deadline.uptimeNanoseconds - now) / 1_000_000)
                var ready = pollfd(fd: descriptor, events: Int16(POLLIN), revents: 0)
                let polled = poll(&ready, 1, timeout)
                if polled == 0 { break }
                if polled < 0 && errno == EINTR { continue }
                guard polled > 0 else {
                    throw Failure(status: 502, message: "Could not read the Cua Driver connection.")
                }
                var chunk = [UInt8](repeating: 0, count: 65_536)
                let count = chunk.withUnsafeMutableBytes { Darwin.read(descriptor, $0.baseAddress, $0.count) }
                if count < 0 && errno == EINTR { continue }
                guard count > 0 else {
                    throw Failure(status: 503, message: "Cua Driver disconnected. Check its Accessibility and Screen Recording permissions.")
                }
                buffer.append(contentsOf: chunk.prefix(count))
                guard buffer.count < 4_000_000 else {
                    throw Failure(status: 502, message: "Cua Driver returned an oversized response.")
                }
            }
            throw Failure(status: 504, message: "Cua Driver timed out. Check the window before retrying an input action.")
        }
    }
}
