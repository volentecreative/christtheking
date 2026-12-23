import Foundation

// Runs sermon/run.py. Every change to a job goes through here; the app never writes job.json.
//
// Locations (UserDefaults, domain com.volente.sermondrop):
//   repoPath   default ~/ctk-sermon-pipeline
//   python     default <repo>/.venv/bin/python
//   cliScript  default <repo>/sermon/run.py

struct CLIResult {
    var status: Int32
    var stdout: String
    var stderr: String
    var ok: Bool { status == 0 }
    var lastLine: String {
        stdout.split(whereSeparator: \.isNewline).last.map(String.init)?
            .trimmingCharacters(in: .whitespaces) ?? ""
    }
    var errorLine: String {
        let lines = (stderr + "\n" + stdout).split(whereSeparator: \.isNewline)
        return lines.last.map(String.init) ?? "exit \(status)"
    }
}

enum CLI {
    static var repo: URL {
        let path = UserDefaults.standard.string(forKey: "repoPath")
            ?? (NSHomeDirectory() as NSString).appendingPathComponent("ctk-sermon-pipeline")
        return URL(fileURLWithPath: (path as NSString).expandingTildeInPath)
    }

    static var python: String {
        UserDefaults.standard.string(forKey: "python").map { ($0 as NSString).expandingTildeInPath }
            ?? repo.appendingPathComponent(".venv/bin/python").path
    }

    static var script: String {
        UserDefaults.standard.string(forKey: "cliScript").map { ($0 as NSString).expandingTildeInPath }
            ?? repo.appendingPathComponent("sermon/run.py").path
    }

    /// Runs `python run.py args…` off the main thread and returns when it exits.
    /// Output is appended to `log` (usually <job dir>/app.log) as it arrives.
    static func run(_ args: [String], log: URL?) async -> CLIResult {
        await withCheckedContinuation { cont in
            DispatchQueue.global(qos: .userInitiated).async {
                cont.resume(returning: runBlocking(args, log: log))
            }
        }
    }

    private static func runBlocking(_ args: [String], log: URL?) -> CLIResult {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: python)
        p.arguments = [script] + args
        p.currentDirectoryURL = repo
        var env = ProcessInfo.processInfo.environment
        env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:" + (env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin")
        env["PYTHONUNBUFFERED"] = "1"
        p.environment = env

        let out = Pipe(), err = Pipe()
        p.standardOutput = out
        p.standardError = err
        let logger = log.flatMap(LogFile.init)
        logger?.write("$ run.py \(args.joined(separator: " "))\n")

        let lock = NSLock()
        var outData = Data(), errData = Data()
        out.fileHandleForReading.readabilityHandler = { h in
            let d = h.availableData
            lock.lock(); outData.append(d); lock.unlock()
            logger?.write(d)
        }
        err.fileHandleForReading.readabilityHandler = { h in
            let d = h.availableData
            lock.lock(); errData.append(d); lock.unlock()
            logger?.write(d)
        }

        do {
            try p.run()
        } catch {
            out.fileHandleForReading.readabilityHandler = nil
            err.fileHandleForReading.readabilityHandler = nil
            let msg = "Couldn't start \(python): \(error.localizedDescription)"
            logger?.write(msg + "\n")
            return CLIResult(status: -1, stdout: "", stderr: msg)
        }
        p.waitUntilExit()
        out.fileHandleForReading.readabilityHandler = nil
        err.fileHandleForReading.readabilityHandler = nil
        // Drain anything left after the handlers were removed.
        let restOut = out.fileHandleForReading.readDataToEndOfFile()
        let restErr = err.fileHandleForReading.readDataToEndOfFile()
        logger?.write(restOut); logger?.write(restErr)
        lock.lock()
        outData.append(restOut); errData.append(restErr)
        let result = CLIResult(status: p.terminationStatus,
                               stdout: String(decoding: outData, as: UTF8.self),
                               stderr: String(decoding: errData, as: UTF8.self))
        lock.unlock()
        logger?.write("exit \(p.terminationStatus)\n")
        return result
    }

    /// `talks.0.title=Some Title`; numbers and null are JSON, everything else plain text.
    static func assignment(_ path: String, _ value: SetValue) -> String {
        switch value {
        case .text(let s): return "\(path)=\(s)"
        case .number(let d):
            let rounded = (d * 10).rounded() / 10
            return "\(path)=\(rounded == rounded.rounded() ? String(Int(rounded)) : String(rounded))"
        case .int(let i): return "\(path)=\(i)"
        case .null: return "\(path)=null"
        case .json(let j): return "\(path)=\(j)"
        }
    }
}

enum SetValue: Equatable {
    case text(String)
    case number(Double)
    case int(Int)
    case null
    /// Raw JSON, e.g. an array.
    case json(String)
}

/// Appends to a log file from any thread.
final class LogFile: @unchecked Sendable {
    private let handle: FileHandle
    private let lock = NSLock()

    init?(_ url: URL) {
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        if !FileManager.default.fileExists(atPath: url.path) {
            FileManager.default.createFile(atPath: url.path, contents: nil)
        }
        guard let h = try? FileHandle(forWritingTo: url) else { return nil }
        h.seekToEndOfFile()
        handle = h
    }

    deinit { try? handle.close() }

    func write(_ s: String) { write(Data(s.utf8)) }

    func write(_ d: Data) {
        guard !d.isEmpty else { return }
        lock.lock(); handle.write(d); lock.unlock()
    }
}
