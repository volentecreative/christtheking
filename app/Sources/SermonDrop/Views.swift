import AppKit
import SwiftUI

// Screens are chosen purely from job.json: no job → Drop; a task → Working;
// stage rendered → Rendered; otherwise Review. An error shows as a banner on top.

enum Layout {
    static let margin: CGFloat = 40
    static let labelWidth: CGFloat = 76
}

struct RootView: View {
    @EnvironmentObject var store: JobStore

    var body: some View {
        VStack(spacing: 0) {
            if let message = store.job?.error ?? store.localError {
                ErrorBanner(message: message)
                Divider()
            }
            content
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(Color(nsColor: .windowBackgroundColor))
    }

    @ViewBuilder private var content: some View {
        if let job = store.job {
            if let task = job.task {
                WorkingView(job: job, task: task)
            } else if job.talks.isEmpty {
                NotAnalyzedView(job: job)
            } else if job.stage == "rendered" {
                RenderedView(job: job)
            } else {
                ReviewView(job: job)
            }
        } else {
            DropView()
        }
    }
}

// MARK: - Shared pieces

/// Date title, scrolling body, and an optional bottom bar holding the one primary action.
struct Page<Content: View, Footer: View>: View {
    let title: String
    @ViewBuilder var content: Content
    @ViewBuilder var footer: Footer

    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 32) {
                    Text(title)
                        .font(.system(size: 26, weight: .semibold))
                        .accessibilityAddTraits(.isHeader)
                    content
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(Layout.margin)
            }
            Divider()
            HStack(spacing: 16) { footer }
                .frame(maxWidth: .infinity, minHeight: 32, alignment: .trailing)
                .padding(.horizontal, Layout.margin)
                .padding(.vertical, 16)
        }
    }
}

struct PrimaryButton: View {
    let title: String
    let action: () -> Void

    var body: some View {
        Button(title, action: action)
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .accessibilityLabel(title)
    }
}

/// A text link in the label color (the accent is kept for the one primary button).
struct QuietLink: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .underline()
            .opacity(configuration.isPressed ? 0.5 : 1)
            .contentShape(Rectangle())
    }
}

struct KindLabel: View {
    let kind: String
    var body: some View {
        Text(kind.uppercased())
            .font(.system(size: 11, weight: .medium))
            .tracking(0.8)
            .foregroundStyle(.secondary)
    }
}

struct ErrorBanner: View {
    @EnvironmentObject var store: JobStore
    let message: String

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: "exclamationmark.triangle")
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
            Text(message)
                .lineLimit(1)
                .truncationMode(.tail)
                .help(message)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityLabel("Error: \(message)")
            if let log = logURL {
                Button("Show log") { NSWorkspace.shared.open(log) }
                    .buttonStyle(QuietLink())
                    .accessibilityLabel("Show log")
            }
            Button("Dismiss") { store.dismissError() }
                .accessibilityLabel("Dismiss error")
        }
        .padding(.horizontal, Layout.margin)
        .padding(.vertical, 10)
        .background(Color.primary.opacity(0.05))
    }

    private var logURL: URL? {
        guard let dir = store.dir else { return nil }
        let job = dir.appendingPathComponent("job.log")
        if FileManager.default.fileExists(atPath: job.path) { return job }
        let app = dir.appendingPathComponent("app.log")
        return FileManager.default.fileExists(atPath: app.path) ? app : nil
    }
}

/// An image file on disk; reloads when the file changes.
struct FileImage: View {
    @EnvironmentObject var store: JobStore
    let url: URL?

    var body: some View {
        let _ = store.imageEpoch
        if let image = load() {
            Image(nsImage: image).resizable().aspectRatio(contentMode: .fill)
        } else {
            Rectangle().fill(Color.primary.opacity(0.06))
        }
    }

    private func load() -> NSImage? {
        guard let url else { return nil }
        let attrs = try? FileManager.default.attributesOfItem(atPath: url.path)
        guard let stamp = attrs?[.modificationDate] as? Date else { return nil }
        let key = "\(url.path)|\(stamp.timeIntervalSince1970)" as NSString
        if let hit = ImageCache.shared.object(forKey: key) { return hit }
        guard let image = NSImage(contentsOf: url) else { return nil }
        ImageCache.shared.setObject(image, forKey: key)
        return image
    }
}

enum ImageCache {
    static let shared: NSCache<NSString, NSImage> = {
        let c = NSCache<NSString, NSImage>()
        c.countLimit = 60
        return c
    }()
}

// MARK: - Drop

struct DropView: View {
    @EnvironmentObject var store: JobStore
    @State private var targeted = false

    var body: some View {
        VStack(alignment: .leading, spacing: 32) {
            RoundedRectangle(cornerRadius: 12)
                .strokeBorder(targeted ? Color.primary : Color.secondary.opacity(0.5),
                              style: StrokeStyle(lineWidth: targeted ? 2 : 1, dash: [6, 5]))
                .background(RoundedRectangle(cornerRadius: 12).fill(Color.primary.opacity(targeted ? 0.05 : 0.02)))
                .overlay {
                    VStack(spacing: 10) {
                        if store.creating {
                            ProgressView().controlSize(.small)
                            Text("Creating the job…").foregroundStyle(.secondary)
                        } else {
                            Text("Drop the service files or folder here")
                                .font(.system(size: 20, weight: .medium))
                            Text("CAM 1, CAM 2, MIC 1 from Andrew's Drive link")
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 280, maxHeight: .infinity)
                .accessibilityElement(children: .combine)
                .accessibilityLabel("Drop zone. Drop the service files or folder here.")

            if !store.recents.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Open recent")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.secondary)
                        .padding(.bottom, 6)
                    ForEach(store.recents, id: \.path) { url in
                        RecentRow(url: url)
                    }
                }
            }
        }
        .padding(Layout.margin)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .dropDestination(for: URL.self) { urls, _ in
            guard !urls.isEmpty else { return false }
            store.create(from: urls)
            return true
        } isTargeted: { targeted = $0 }
    }
}

struct RecentRow: View {
    @EnvironmentObject var store: JobStore
    let url: URL
    @State private var hover = false

    var body: some View {
        Button { store.open(url) } label: {
            HStack(spacing: 16) {
                Text(name)
                Text(folder)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .frame(maxWidth: .infinity, alignment: .trailing)
            }
            .padding(.vertical, 6)
            .padding(.horizontal, 8)
            .background(RoundedRectangle(cornerRadius: 6).fill(Color.primary.opacity(hover ? 0.06 : 0)))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .padding(.horizontal, -8)
        .accessibilityLabel("Open \(name)")
    }

    private var folder: String {
        (url.deletingLastPathComponent().path as NSString).abbreviatingWithTildeInPath
    }

    /// "Sunday, December 20, 2026" from a dated folder, else the folder name.
    private var name: String {
        let base = url.deletingLastPathComponent().lastPathComponent
        let parse = DateFormatter()
        parse.locale = Locale(identifier: "en_US_POSIX")
        parse.dateFormat = "yyyy-MM-dd"
        guard let d = parse.date(from: base) else { return base }
        let out = DateFormatter()
        out.dateFormat = "EEEE, MMMM d, yyyy"
        return out.string(from: d)
    }
}

// MARK: - Working

struct WorkingView: View {
    @EnvironmentObject var store: JobStore
    let job: Job
    let task: JobTask

    var body: some View {
        Page(title: job.displayDate) {
            VStack(alignment: .leading, spacing: 12) {
                Text(task.step ?? defaultStep)
                    .font(.system(size: 15))
                if let f = task.fraction {
                    ProgressView(value: min(max(f, 0), 1))
                        .accessibilityLabel("Progress")
                        .accessibilityValue("\(Int(f * 100)) percent")
                    Text("\(Int((f * 100).rounded()))%")
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                } else {
                    ProgressView()
                        .progressViewStyle(.linear)
                        .accessibilityLabel("Working")
                }
            }
            .frame(maxWidth: 560, alignment: .leading)

            if !job.talks.isEmpty && task.name != "analyze" {
                VStack(alignment: .leading, spacing: 24) {
                    ForEach(Array(job.talks.enumerated()), id: \.offset) { i, talk in
                        TalkSummary(talk: talk, index: i, actions: false)
                    }
                }
            }
        } footer: {
            Button("Cancel") { store.cancel() }
                .accessibilityLabel("Cancel \(task.name ?? "task")")
        }
    }

    private var defaultStep: String {
        switch task.name {
        case "analyze": return "Analyzing the service"
        case "thumbs": return "Picking thumbnails"
        case "render": return "Rendering"
        default: return "Working"
        }
    }
}

// MARK: - Not analyzed

struct NotAnalyzedView: View {
    @EnvironmentObject var store: JobStore
    let job: Job

    var body: some View {
        Page(title: job.displayDate) {
            Text(job.stage == "error" ? "Analysis didn't finish." : "Not analyzed yet.")
                .foregroundStyle(.secondary)
        } footer: {
            PrimaryButton(title: "Analyze") { store.analyze() }
        }
    }
}

// MARK: - Review

struct ReviewView: View {
    @EnvironmentObject var store: JobStore
    let job: Job

    var body: some View {
        Page(title: job.displayDate) {
            ForEach(Array(job.talks.enumerated()), id: \.offset) { i, talk in
                if i > 0 { Divider() }
                TalkEditor(job: job, talk: talk, index: i)
            }
        } footer: {
            let pending = job.talks.indices.filter { job.talks[$0].needsRender }
            if !pending.isEmpty {
                PrimaryButton(title: renderLabel(pending.count, of: job.talks.count)) {
                    store.render(pending.count == job.talks.count ? nil : pending)
                }
            }
        }
    }
}

func renderLabel(_ count: Int, of total: Int) -> String {
    if count == 1 { return "Render" }
    return count == 2 ? "Render both" : "Render all"
}

// MARK: - Rendered

struct RenderedView: View {
    @EnvironmentObject var store: JobStore
    let job: Job

    var body: some View {
        Page(title: job.displayDate) {
            ForEach(Array(job.talks.enumerated()), id: \.offset) { i, talk in
                if i > 0 { Divider() }
                VStack(alignment: .leading, spacing: 16) {
                    TalkSummary(talk: talk, index: i, actions: true)
                    EditDisclosure(job: job, talk: talk, index: i)
                }
            }
        } footer: {
            let changed = job.talks.indices.filter { job.talks[$0].needsRender }
            if changed.isEmpty {
                Text(allSent ? "Sent to Transistor." : "Ready. Ask Claude to send these to Transistor.")
                    .foregroundStyle(.secondary)
            } else {
                PrimaryButton(title: "Render changes") { store.render(changed) }
            }
        }
    }

    private var allSent: Bool { job.talks.allSatisfy { $0.transistor != nil } }
}

struct EditDisclosure: View {
    let job: Job
    let talk: Talk
    let index: Int
    @State private var open = Snapshot.expandEdits

    var body: some View {
        DisclosureGroup(isExpanded: $open) {
            TalkEditor(job: job, talk: talk, index: index, showsKind: false)
                .padding(.top, 16)
        } label: {
            Text("Edit")
                .foregroundStyle(.secondary)
                .onTapGesture { withAnimation { open.toggle() } }
        }
        .accessibilityLabel("Edit \(talk.kind)")
    }
}

/// Card, title, speaker, and duration; with actions and status once rendered.
struct TalkSummary: View {
    @EnvironmentObject var store: JobStore
    let talk: Talk
    let index: Int
    let actions: Bool

    var body: some View {
        HStack(alignment: .top, spacing: 20) {
            FileImage(url: store.file(talk.card))
                .frame(width: 192, height: 108)
                .clipShape(RoundedRectangle(cornerRadius: 4))
                .accessibilityLabel("\(talk.kind) thumbnail")
            VStack(alignment: .leading, spacing: 6) {
                KindLabel(kind: talk.kind)
                Text(talk.title.isEmpty ? "Untitled" : talk.title)
                    .font(.system(size: 17, weight: .semibold))
                    .lineLimit(2)
                Text([talk.speaker, talk.series, TimeText.duration(talk.duration)]
                        .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "  ·  "))
                    .foregroundStyle(.secondary)
                if actions { status.padding(.top, 4) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if actions, let out = store.file(talk.output) {
                HStack(spacing: 8) {
                    Button { openInQuickTime(out) } label: { Label("Play", systemImage: "play.fill") }
                        .accessibilityLabel("Play \(talk.kind) in QuickTime")
                    Button("Show in Finder") { NSWorkspace.shared.activateFileViewerSelecting([out]) }
                        .accessibilityLabel("Show \(talk.kind) in Finder")
                }
            }
        }
    }

    @ViewBuilder private var status: some View {
        if talk.output == nil {
            Text("Not rendered").foregroundStyle(.secondary)
        } else if talk.needsRender {
            Text("Changed — needs render").fontWeight(.medium)
        } else if let t = talk.transistor {
            HStack(spacing: 8) {
                Text("Transistor \(t.status ?? "draft")")
                if let s = t.url, let url = URL(string: s) {
                    Button("Open") { NSWorkspace.shared.open(url) }
                        .buttonStyle(QuietLink())
                        .accessibilityLabel("Open on Transistor")
                }
            }
        } else {
            Label("Ready for Transistor", systemImage: "checkmark")
        }
    }

    private func openInQuickTime(_ url: URL) {
        let qt = URL(fileURLWithPath: "/System/Applications/QuickTime Player.app")
        NSWorkspace.shared.open([url], withApplicationAt: qt, configuration: NSWorkspace.OpenConfiguration())
    }
}
