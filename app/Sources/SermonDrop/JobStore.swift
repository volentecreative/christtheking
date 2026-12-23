import AppKit
import Foundation

// Holds the open job, keeps it in step with job.json on disk, and sends commands to the CLI.
// Anything another process writes to job.json (a terminal, Claude) shows up within ~2 s.

@MainActor
final class JobStore: ObservableObject {
    static let shared = JobStore()

    @Published private(set) var job: Job?
    @Published private(set) var jobURL: URL?
    /// A failure the CLI couldn't record in job.json (e.g. `new` failed, or the CLI is missing).
    @Published var localError: String?
    @Published private(set) var recents: [URL] = []
    /// True between dropping files and the new job opening.
    @Published private(set) var creating = false
    /// Bumped when images on disk may have changed without job.json changing (card re-render).
    @Published private(set) var imageEpoch = 0

    private var watcher: DispatchSourceFileSystemObject?
    private var poll: Timer?
    private var lastStamp: Date?
    private var setChain: Task<Void, Never>?
    private var pendingNudge: [Int: [Double]] = [:]

    private init() {
        recents = (UserDefaults.standard.stringArray(forKey: "recentJobs") ?? [])
            .map { URL(fileURLWithPath: $0) }
            .filter { FileManager.default.fileExists(atPath: $0.path) }
        // A light stat-based poll: catches any change the file watcher misses.
        poll = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.reloadIfChanged() }
        }
    }

    var dir: URL? { jobURL?.deletingLastPathComponent() }

    /// Resolves a job path: relative paths are relative to the job folder.
    func file(_ path: String?) -> URL? {
        guard let path, !path.isEmpty else { return nil }
        if path.hasPrefix("/") { return URL(fileURLWithPath: path) }
        return dir?.appendingPathComponent(path)
    }

    private var appLog: URL? { dir?.appendingPathComponent("app.log") }

    // MARK: Opening

    /// Accepts a job.json, its folder, or a sermondrop://open?path=… URL.
    func open(_ url: URL) {
        if url.scheme == "sermondrop" {
            let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            if url.host == "new" {
                // sermondrop://new?path=…&path=… — same as dropping those files.
                let paths = items.filter { $0.name == "path" }.compactMap(\.value)
                create(from: paths.map { URL(fileURLWithPath: ($0 as NSString).expandingTildeInPath) })
                return
            }
            guard let path = items.first(where: { $0.name == "path" })?.value else {
                localError = "That link has no job path."
                return
            }
            open(URL(fileURLWithPath: (path as NSString).expandingTildeInPath))
            return
        }
        var target = url.standardizedFileURL
        var isDir: ObjCBool = false
        if FileManager.default.fileExists(atPath: target.path, isDirectory: &isDir), isDir.boolValue {
            target = target.appendingPathComponent("job.json")
        }
        guard FileManager.default.fileExists(atPath: target.path) else {
            localError = "No job at \(target.path)"
            return
        }
        jobURL = target
        localError = nil
        lastStamp = nil
        reloadIfChanged()
        watch()
        remember(target)
        NSDocumentController.shared.noteNewRecentDocumentURL(target)
    }

    func close() {
        watcher?.cancel()
        watcher = nil
        job = nil
        jobURL = nil
        localError = nil
    }

    func showOpenPanel() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.json]
        panel.canChooseDirectories = true
        panel.message = "Choose a job.json or its folder"
        if panel.runModal() == .OK, let url = panel.url { open(url) }
    }

    func revealFolder() {
        guard let jobURL else { return }
        NSWorkspace.shared.activateFileViewerSelecting([jobURL])
    }

    private func remember(_ url: URL) {
        recents.removeAll { $0.path == url.path }
        recents.insert(url, at: 0)
        recents = Array(recents.prefix(5))
        UserDefaults.standard.set(recents.map(\.path), forKey: "recentJobs")
    }

    // MARK: Watching

    private func watch() {
        watcher?.cancel()
        watcher = nil
        guard let path = jobURL?.path else { return }
        let fd = Darwin.open(path, O_EVTONLY)
        guard fd >= 0 else {
            // The file is mid-replace; try again shortly.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { [weak self] in self?.watch() }
            return
        }
        let src = DispatchSource.makeFileSystemObjectSource(
            fileDescriptor: fd, eventMask: [.write, .extend, .delete, .rename, .attrib], queue: .main)
        src.setEventHandler { [weak self, weak src] in
            guard let self, let src else { return }
            let replaced = !src.data.isDisjoint(with: [.delete, .rename])
            MainActor.assumeIsolated {
                self.reloadIfChanged()
                // Atomic saves replace the file: the old descriptor now points at nothing.
                if replaced {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { self.watch() ; self.reloadIfChanged() }
                }
            }
        }
        src.setCancelHandler { Darwin.close(fd) }
        src.resume()
        watcher = src
    }

    private func reloadIfChanged() {
        guard let url = jobURL else { return }
        let attrs = try? FileManager.default.attributesOfItem(atPath: url.path)
        let stamp = attrs?[.modificationDate] as? Date
        let size = attrs?[.size] as? Int
        guard let stamp else { return }
        // Compare size as well as time: two writes within the same second keep the same mtime on some volumes.
        let key = stamp.addingTimeInterval(Double(size ?? 0) / 1e9)
        if key == lastStamp { return }
        guard let data = try? Data(contentsOf: url) else { return }
        do {
            let fresh = try JSONDecoder().decode(Job.self, from: data)
            lastStamp = key
            if fresh != job { job = fresh; imageEpoch += 1 }
        } catch {
            // Half-written file or bad JSON: keep the last good job and try again on the next tick.
        }
    }

    // MARK: Commands

    private var jobArg: String { jobURL?.path ?? "" }

    /// Drop: create a job from the files, open it, then start analysis.
    func create(from urls: [URL]) {
        if urls.count == 1, urls[0].pathExtension.lowercased() == "json" {
            open(urls[0])
            return
        }
        creating = true
        localError = nil
        Task {
            let r = await CLI.run(["new"] + urls.map(\.path), log: nil)
            creating = false
            guard r.ok, !r.lastLine.isEmpty else {
                localError = "Couldn't create the job: \(r.errorLine)"
                return
            }
            open(URL(fileURLWithPath: r.lastLine))
            if let appLog { LogFile(appLog)?.write("$ run.py new …\n" + r.stdout + r.stderr) }
            guard jobURL != nil else { return }
            analyze()
        }
    }

    func analyze() { long(["analyze", jobArg]) }
    func render(_ talks: [Int]? = nil) { long(["render", jobArg] + (talks ?? []).map(String.init)) }
    func pickThumbs(_ talk: Int) { long(["thumbs", jobArg, String(talk)]) }
    func cancel() { long(["cancel", jobArg]) }

    /// Long commands run on their own and report through `task` in job.json.
    private func long(_ args: [String]) {
        guard jobURL != nil else { return }
        let log = appLog
        Task {
            let r = await CLI.run(args, log: log)
            reloadIfChanged()
            if !r.ok && job?.error == nil { localError = r.errorLine }
        }
    }

    /// `run.py set JOB path=value`, applied in order, one process per commit.
    /// run.py re-renders the card itself when a card field changes (title, speaker, thumb,
    /// short_title, nudge), so the app doesn't call `card` separately.
    func set(_ path: String, _ value: SetValue) {
        guard jobURL != nil else { return }
        let args = ["set", jobArg, CLI.assignment(path, value)]
        let log = appLog
        let previous = setChain
        setChain = Task {
            await previous?.value
            let r = await CLI.run(args, log: log)
            imageEpoch += 1  // the card file may have been rewritten in place
            reloadIfChanged()
            if !r.ok { localError = "Couldn't save \(path): \(r.errorLine)" }
        }
    }

    // MARK: Card framing

    /// The drag on the card preview ended: move the picture by `translation` (points) of a preview `size`.
    func dragCard(_ talk: Int, by translation: CGSize, in size: CGSize) {
        guard size.width > 0, size.height > 0 else { return }
        let n = nudge(talk)
        setNudge(talk, [n[0] + translation.width / size.width, n[1] + translation.height / size.height, n[2]])
    }

    func zoomCard(_ talk: Int, _ zoom: Double) {
        let n = nudge(talk)
        setNudge(talk, [n[0], n[1], min(1.6, max(0.8, zoom))])
    }

    func resetCard(_ talk: Int) { setNudge(talk, [0, 0, 1]) }

    /// The framing to build on: the last one sent, even if job.json hasn't caught up yet.
    func nudge(_ talk: Int) -> [Double] {
        if let n = pendingNudge[talk] { return n }
        return job?.talks.indices.contains(talk) == true ? (job!.talks[talk].nudge ?? [0, 0, 1]) : [0, 0, 1]
    }

    private func setNudge(_ talk: Int, _ n: [Double]) {
        let r = n.map { ($0 * 1000).rounded() / 1000 }
        pendingNudge[talk] = r
        let value: SetValue = r == [0, 0, 1] ? .null : .json("[\(r.map { String($0) }.joined(separator: ","))]")
        set("talks.\(talk).nudge", value)
        let previous = setChain
        setChain = Task {
            await previous?.value
            if pendingNudge[talk] == r { pendingNudge[talk] = nil }
        }
    }

    /// Waits until every queued `set`/`card` has finished.
    func settle() async { await setChain?.value }

    func dismissError() {
        localError = nil
        if job?.error != nil { set("error", .null) }
    }
}
