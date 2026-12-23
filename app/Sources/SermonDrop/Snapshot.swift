import AppKit
import SwiftUI

// Snapshot harness: `SermonDrop --snapshot <files-or-job.json…> --out <dir>`.
// Never shows a window or activates the app. It drives JobStore with the same calls the buttons
// make (drop, set in/out, choose a thumbnail, edit a title, render), waits for job.json to change,
// checks the result, and renders the real window content offscreen to PNGs.
// Point it at the fake CLI with `-cliScript …/dev/fake-run.py` (see dev/snapshots.sh).

enum Snapshot {
    nonisolated(unsafe) static var active = false
    nonisolated(unsafe) static var expandEdits = false
}

@MainActor
final class SnapshotHarness {
    private let store = JobStore.shared
    private let out: URL
    private let inputs: [URL]
    private var window: NSWindow!
    private var host: NSHostingView<AnyView>!
    private var failures = 0

    init(args: [String]) {
        var files: [URL] = []
        var outDir = "snapshots"
        var i = 0
        while i < args.count {
            if args[i] == "--out", i + 1 < args.count { outDir = args[i + 1]; i += 2; continue }
            if args[i] == "--snapshot" || args[i].hasPrefix("-") { i += args[i] == "--snapshot" ? 1 : 2; continue }
            files.append(URL(fileURLWithPath: args[i])); i += 1
        }
        inputs = files
        out = URL(fileURLWithPath: outDir)
    }

    func run() async {
        Snapshot.active = true
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        makeWindow()

        // 1. Drop screen (the harness's recents list may include earlier runs).
        store.close()
        await snap("1-drop")

        // 2. Drop the files: `new`, open, `analyze` — exactly what the drop zone does.
        store.create(from: inputs)
        await until("job opened") { self.store.job != nil }
        await until("analyze running", timeout: 30) { self.store.job?.task != nil }
        await until("analyze progress", timeout: 30) { (self.store.job?.task?.fraction ?? 0) > 0.3 }
        await snap("2-working-analyze")
        await until("analyze done", timeout: 180) { self.store.job?.task == nil && self.store.job?.stage == "review" }
        await snap("3-review")

        // 3. "Click around": the same calls the controls make.
        let t0 = store.job!.talks[0]
        store.set("talks.0.title", .text("Be Not Deceived"))          // title field commit
        store.set("talks.0.in", .number(t0.inPoint + 4.5))                          // Set In
        store.set("talks.0.out", .number(t0.outPoint - 1))                          // −1s on Out
        store.set("talks.0.thumb", .int(2))                            // choose thumbnail 3
        store.set("talks.1.speaker", .text("Douglas Wilson"))          // guest in the combo
        await until("edits landed") {
            let t = self.store.job!.talks
            return t[0].title == "Be Not Deceived" && t[0].thumb == 2 && t[1].speaker == "Douglas Wilson"
        }
        await store.settle()
        check("title saved", disk(["talks", 0, "title"]) as? String == "Be Not Deceived")
        check("in moved +4.5 s", abs((disk(["talks", 0, "in"]) as? Double ?? 0) - (t0.inPoint + 4.5)) < 0.01)
        check("out nudged −1 s", abs((disk(["talks", 0, "out"]) as? Double ?? 0) - (t0.outPoint - 1)) < 0.01)
        check("thumb chosen", disk(["talks", 0, "thumb"]) as? Int == 2)
        check("guest speaker saved", disk(["talks", 1, "speaker"]) as? String == "Douglas Wilson")
        check("detected unchanged", abs((disk(["talks", 0, "detected", "in"]) as? Double ?? 0) - t0.inPoint) < 0.01)
        check("shows Detected/Reset", store.job!.talks[0].movedFromDetected)
        await snap("4-review-edited")

        // Card framing: drag the preview, zoom, give the card its own wording.
        let before = cardData(0)
        store.dragCard(0, by: CGSize(width: 24, height: -12), in: CardEditor.size)   // drag end
        store.zoomCard(0, 1.2)                                                       // slider released
        store.set("talks.0.short_title", .text("No Empty Words"))                    // Card title field
        await store.settle()
        await until("framing landed") { self.store.job!.talks[0].nudge?[2] == 1.2 }
        let n = disk(["talks", 0, "nudge"]) as? [Double] ?? []
        check("nudge = [0.1, -0.089, 1.2]  (got \(n))",
              n.count == 3 && abs(n[0] - 0.1) < 0.001 && abs(n[1] + 0.089) < 0.001 && n[2] == 1.2)
        check("short_title saved", disk(["talks", 0, "short_title"]) as? String == "No Empty Words")
        check("card file re-rendered", cardData(0) != nil && cardData(0) != before)
        await snap("4b-review-card-framed")
        store.resetCard(0)
        store.set("talks.0.short_title", .text(""))
        await store.settle()
        check("reset clears nudge", disk(["talks", 0, "nudge"]) is NSNull)
        check("empty card title = null", disk(["talks", 0, "short_title"]) is NSNull)

        // 4. Render both → Working → Rendered.
        store.render(nil)
        await until("render running", timeout: 20) { self.store.job?.task?.name == "render" }
        await until("render progress", timeout: 20) { (self.store.job?.task?.fraction ?? 0) > 0.4 }
        await snap("5-working-render")
        await until("render done", timeout: 60) { self.store.job?.task == nil && self.store.job?.stage == "rendered" }
        check("both rendered", store.job!.talks.allSatisfy { $0.output != nil && !$0.needsRender })
        await snap("6-rendered")

        // 5. Change a rendered talk → "Changed — needs render" + "Render changes".
        store.set("talks.1.title", .text("The Seed of the Woman"))
        await until("changed") { self.store.job!.talks[1].needsRender }
        check("only the sermon needs render", !store.job!.talks[0].needsRender && store.job!.talks[1].needsRender)
        Snapshot.expandEdits = true
        await snap("7-rendered-changed-edit-open")
        Snapshot.expandEdits = false

        // 6. Transistor status written back by Claude.
        await rawSet("talks.0.transistor", #"{"id":"123","status":"draft","url":"https://dashboard.transistor.fm/"}"#)
        await until("transistor shown") { self.store.job!.talks[0].transistor?.status == "draft" }

        // 7. Error banner.
        store.set("error", .text("Render failed: ffmpeg exited 1 while encoding the sermon. See job.log for the full command and output."))
        await until("error shown") { self.store.job?.error != nil }
        await snap("8-error")
        store.dismissError()
        await until("error dismissed") { self.store.job?.error == nil }
        check("error cleared on disk", disk(["error"]) is NSNull)

        // 8. Edge cases in review: long title, guest speaker, no thumbnails, no proxy.
        store.set("stage", .text("review"))
        store.set("talks.0.title", .text("Do Not Let Anyone Deceive You With Empty Words, for Because of These Things the Wrath of God Comes"))
        store.set("talks.0.speaker", .text("A Visiting Guest Speaker From Out of Town"))
        await rawSet("talks.0.thumbs", "[]")
        store.set("talks.0.thumb", .null)
        await until("edge state") { self.store.job!.talks[0].thumbs.isEmpty && self.store.job?.stage == "review" }
        await snap("9-review-edge")
        store.set("proxy", .null)
        await until("no proxy") { self.store.job?.proxy == nil }
        await snap("10-review-no-proxy")

        // 9. An external edit shows up without the app doing anything.
        let started = Date()
        await rawSet("talks.1.title", "Changed from a terminal")
        await until("external edit", timeout: 3) { self.store.job!.talks[1].title == "Changed from a terminal" }
        check("external edit within 2 s", Date().timeIntervalSince(started) < 2.5)

        print(failures == 0 ? "ALL CHECKS PASSED" : "\(failures) CHECK(S) FAILED")
        exit(failures == 0 ? 0 : 1)
    }

    // MARK: Helpers

    private func makeWindow() {
        // Never ordered in, so it never appears on screen; it only gives the views a backing store.
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 980, height: 720),
                          styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        host = NSHostingView(rootView: AnyView(RootView().environmentObject(store)))
        host.frame = NSRect(x: 0, y: 0, width: 980, height: 720)
        window.contentView = host
    }

    private func snap(_ name: String) async {
        // Rebuild the content so @State that depends on Snapshot flags starts fresh.
        host.rootView = AnyView(RootView().environmentObject(store).id(UUID()))
        try? await Task.sleep(for: .milliseconds(900))
        host.layoutSubtreeIfNeeded()
        host.display()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return }
        host.cacheDisplay(in: host.bounds, to: rep)
        let url = out.appendingPathComponent("\(name).png")
        try? rep.representation(using: .png, properties: [:])?.write(to: url)
        print("snap  \(url.path)  (\(rep.pixelsWide)x\(rep.pixelsHigh))")
    }

    private func until(_ what: String, timeout: Double = 10, _ ok: @escaping () -> Bool) async {
        let end = Date().addingTimeInterval(timeout)
        while Date() < end {
            if ok() { return }
            try? await Task.sleep(for: .milliseconds(100))
        }
        check("timed out waiting for: \(what)", false)
    }

    /// Writes a raw JSON value through the CLI, as Claude would from a terminal.
    private func rawSet(_ path: String, _ json: String) async {
        guard let job = store.jobURL else { return }
        await store.settle()
        _ = await CLI.run(["set", job.path, "\(path)=\(json)"], log: nil)
    }

    private func cardData(_ talk: Int) -> Data? {
        store.file(store.job?.talks[talk].card).flatMap { try? Data(contentsOf: $0) }
    }

    private func disk(_ path: [Any]) -> Any? {
        guard let url = store.jobURL, let data = try? Data(contentsOf: url),
              var node = try? JSONSerialization.jsonObject(with: data) else { return nil }
        for key in path {
            if let k = key as? String, let d = node as? [String: Any], let v = d[k] { node = v }
            else if let i = key as? Int, let a = node as? [Any], i < a.count { node = a[i] }
            else { return nil }
        }
        return node
    }

    private func check(_ what: String, _ ok: Bool) {
        print(ok ? "PASS  \(what)" : "FAIL  \(what)")
        if !ok { failures += 1 }
    }
}
