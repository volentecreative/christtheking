import AVKit
import AppKit
import SwiftUI

// One talk's editable fields. Every commit is a `run.py set` call; the view then shows
// whatever job.json says, so edits from a terminal land here too.

struct TalkEditor: View {
    @EnvironmentObject var store: JobStore
    let job: Job
    let talk: Talk
    let index: Int
    var showsKind = true
    /// Set after in/out move in this session, to offer new thumbnails.
    @State private var movedThisSession = false
    @StateObject private var player = PlayerModel()

    private var key: String { "talks.\(index)" }
    private var proxyURL: URL? { store.file(job.proxy) }

    var body: some View {
        VStack(alignment: .leading, spacing: 24) {
            if showsKind { KindLabel(kind: talk.kind) }
            HStack(alignment: .top, spacing: 32) {
                fields
                if proxyURL != nil { playerColumn }
            }
            thumbnails
        }
        .onAppear {
            if let url = proxyURL, !Snapshot.active { player.load(url, at: talk.inPoint) }
        }
    }

    // MARK: Fields

    private var fields: some View {
        VStack(alignment: .leading, spacing: 12) {
            FieldRow {
                FieldLabel("Title")
                CommitField(label: "Title", value: talk.title) { set("title", .text($0)) }
                    .frame(maxWidth: .infinity)
            }
            FieldRow {
                FieldLabel("Speaker")
                SpeakerField(names: job.speakers.map(\.name), value: talk.speaker) {
                    set("speaker", .text($0))
                }
            }
            FieldRow {
                FieldLabel("Series")
                CommitField(label: "Series", value: talk.series ?? "", prompt: "Optional") {
                    set("series", $0.isEmpty ? .null : .text($0))
                }
            }
            FieldRow {
                FieldLabel("In")
                pointRow(\.inPoint, field: "in", setLabel: "Set In")
            }
            FieldRow {
                FieldLabel("Out")
                pointRow(\.outPoint, field: "out", setLabel: "Set Out")
            }
            if talk.movedFromDetected, let d = talk.detected {
                FieldRow {
                    FieldLabel("")
                    HStack(spacing: 8) {
                        Text("Detected: \(TimeText.format(d.inPoint ?? 0)) – \(TimeText.format(d.outPoint ?? 0))")
                            .foregroundStyle(.secondary)
                            .monospacedDigit()
                        Button("Reset") { reset(d) }
                            .buttonStyle(QuietLink())
                            .accessibilityLabel("Reset \(talk.kind) in and out to detected")
                    }
                    .font(.callout)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func pointRow(_ kp: KeyPath<Talk, Double>, field: String, setLabel: String) -> some View {
        let value = talk[keyPath: kp]
        let name = field == "in" ? "In" : "Out"
        return HStack(spacing: 8) {
            if proxyURL != nil {
                Text(TimeText.format(value))
                    .monospacedDigit()
                    .frame(width: 76, alignment: .leading)
                    .accessibilityLabel("\(talk.kind) \(name)")
                    .accessibilityValue(TimeText.format(value))
            } else {
                CommitField(label: "\(talk.kind) \(name)", value: TimeText.format(value), debounce: false,
                            accept: { TimeText.parse($0) != nil }) {
                    if let t = TimeText.parse($0) { setPoint(field, t) }
                }
                .monospacedDigit()
                .frame(width: 104)
            }
            Group {
                Button("−1s") { setPoint(field, max(0, value - 1)) }
                    .accessibilityLabel("\(name) back one second")
                Button("+1s") { setPoint(field, value + 1) }
                    .accessibilityLabel("\(name) forward one second")
                if proxyURL != nil {
                    Button(setLabel) { setPoint(field, player.now) }
                        .accessibilityLabel("\(setLabel) to the player's current time")
                }
            }
            .controlSize(.small)
        }
    }

    // MARK: Player

    private var playerColumn: some View {
        VStack(alignment: .leading, spacing: 8) {
            Group {
                if Snapshot.active {
                    // AVPlayerView doesn't draw offscreen; show the frame at In instead.
                    FileStill(url: proxyURL, at: talk.inPoint)
                } else {
                    PlayerView(player: player.player)
                }
            }
                .frame(width: 320, height: 180)
                .clipShape(RoundedRectangle(cornerRadius: 4))
                .focusable()
                .onKeyPress(.space) { player.toggle(); return .handled }
                .accessibilityLabel("\(talk.kind) preview")
            HStack(spacing: 8) {
                Button { player.play(from: talk.inPoint) } label: { Label("Play from In", systemImage: "play.fill") }
                    .accessibilityLabel("Play from In")
                Button { player.play(from: max(talk.inPoint, talk.outPoint - 5), until: talk.outPoint) } label: {
                    Label("Play to Out", systemImage: "play.fill")
                }
                .accessibilityLabel("Play the last five seconds before Out")
            }
            .controlSize(.small)
        }
    }

    // MARK: Thumbnails

    private var thumbnails: some View {
        HStack(alignment: .top, spacing: 16) {
            FieldLabel("Thumbnail")
            if talk.thumbs.isEmpty {
                Button("No usable frames — Pick again") { store.pickThumbs(index) }
                    .accessibilityLabel("No usable frames. Pick thumbnails again")
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 8) {
                        ForEach(Array(talk.thumbs.enumerated()), id: \.offset) { i, thumb in
                            thumbButton(i, thumb)
                        }
                    }
                    if movedThisSession {
                        Button("Pick thumbnails again") { store.pickThumbs(index); movedThisSession = false }
                            .buttonStyle(QuietLink())
                            .font(.callout)
                            .accessibilityLabel("Pick thumbnails again for the new in and out")
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            CardEditor(talk: talk, index: index)
        }
    }

    private func thumbButton(_ i: Int, _ thumb: Thumb) -> some View {
        let selected = talk.thumb == i
        return Button { set("thumb", .int(i)) } label: {
            FileImage(url: store.file(thumb.path))
                .aspectRatio(16 / 9, contentMode: .fit)
                .frame(minWidth: 48, maxWidth: 96)
                .clipShape(RoundedRectangle(cornerRadius: 3))
                .padding(2)
                .overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(selected ? Color.primary : .clear, lineWidth: 2))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Thumbnail option \(i + 1)" + (thumb.t.map { " at \(TimeText.format($0))" } ?? ""))
        .accessibilityAddTraits(selected ? [.isSelected] : [])
    }

    // MARK: Commits

    private func set(_ field: String, _ value: SetValue) {
        store.set("\(key).\(field)", value)
    }

    private func setPoint(_ field: String, _ t: Double) {
        set(field, .number(t))
        movedThisSession = true
    }

    private func reset(_ d: Detected) {
        if let i = d.inPoint { set("in", .number(i)) }
        if let o = d.outPoint { set("out", .number(o)) }
        movedThisSession = true
        if let i = d.inPoint { player.seek(i) }
    }
}

/// Label column plus content, aligned on the first baseline; the content takes the rest of the width.
struct FieldRow<Content: View>: View {
    @ViewBuilder var content: Content
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 16) { content }
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// The card preview with light framing controls: drag the picture, zoom, and the card's wording.
struct CardEditor: View {
    @EnvironmentObject var store: JobStore
    let talk: Talk
    let index: Int
    static let size = CGSize(width: 240, height: 135)

    @State private var drag: CGSize = .zero
    @State private var zoom: Double = 1
    @State private var zooming = false

    private var nudge: [Double] { talk.nudge ?? [0, 0, 1] }

    private var cardStamp: Date? {
        _ = store.imageEpoch
        guard let url = store.file(talk.card) else { return nil }
        return (try? FileManager.default.attributesOfItem(atPath: url.path))?[.modificationDate] as? Date
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            FileImage(url: store.file(talk.card))
                // Live feedback until the new card arrives: shift by the drag, scale by the slider.
                .offset(drag)
                .scaleEffect(zooming ? zoom / nudge[2] : 1)
                .frame(width: Self.size.width, height: Self.size.height)
                .clipShape(RoundedRectangle(cornerRadius: 4))
                .contentShape(Rectangle())
                .gesture(
                    DragGesture(minimumDistance: 2)
                        .onChanged { drag = $0.translation }
                        .onEnded { store.dragCard(index, by: $0.translation, in: Self.size) }
                )
                .help("Drag to move the picture")
                .accessibilityLabel("\(talk.kind) card preview. Drag to move the picture.")
            HStack(spacing: 12) {
                Slider(value: $zoom, in: 0.8...1.6) {
                    Text("Zoom")
                } minimumValueLabel: {
                    Image(systemName: "minus.magnifyingglass").foregroundStyle(.secondary)
                } maximumValueLabel: {
                    Image(systemName: "plus.magnifyingglass").foregroundStyle(.secondary)
                } onEditingChanged: { editing in
                    zooming = editing
                    if !editing { store.zoomCard(index, zoom) }
                }
                .labelsHidden()
                .controlSize(.small)
                .accessibilityLabel("\(talk.kind) card zoom")
                .accessibilityValue(String(format: "%.2f", zoom))
                // Always laid out so the slider doesn't change width; shown only when framing is set.
                Button("Reset") { store.resetCard(index) }
                    .buttonStyle(QuietLink())
                    .font(.callout)
                    .opacity(talk.nudge == nil ? 0 : 1)
                    .disabled(talk.nudge == nil)
                    .accessibilityHidden(talk.nudge == nil)
                    .accessibilityLabel("Reset \(talk.kind) card framing")
            }
            VStack(alignment: .leading, spacing: 4) {
                Text("Card title").font(.callout).foregroundStyle(.secondary).accessibilityHidden(true)
                CommitField(label: "\(talk.kind) card title", value: talk.shortTitle ?? "", prompt: "Automatic") {
                    store.set("talks.\(index).short_title", $0.isEmpty ? .null : .text($0))
                }
            }
        }
        .frame(width: Self.size.width)
        .onAppear { zoom = nudge[2] }
        .onChange(of: talk.nudge) { _, n in if !zooming { zoom = n?[2] ?? 1 } }
        // The re-rendered card has the move baked in: drop the visual offset when the file changes.
        .onChange(of: cardStamp) { _, _ in drag = .zero }
    }
}

struct FieldLabel: View {
    let text: String
    init(_ text: String) { self.text = text }
    var body: some View {
        Text(text)
            .foregroundStyle(.secondary)
            .frame(width: Layout.labelWidth, alignment: .leading)
            .accessibilityHidden(true)
    }
}

/// A text field that commits on Return, on focus loss, or ~600 ms after typing stops.
/// While focused it keeps what you typed; otherwise it follows job.json.
struct CommitField: View {
    let label: String
    let value: String
    var prompt: String = ""
    var debounce = true
    var accept: (String) -> Bool = { _ in true }
    let commit: (String) -> Void

    @State private var draft = ""
    @State private var pending: Task<Void, Never>?
    @FocusState private var focused: Bool

    var body: some View {
        TextField(label, text: $draft, prompt: Text(prompt))
            .labelsHidden()
            .textFieldStyle(.roundedBorder)
            .focused($focused)
            .accessibilityLabel(label)
            .onAppear { draft = value }
            .onSubmit { flush() }
            .onChange(of: focused) { _, now in if !now { flush() } }
            .onChange(of: value) { _, new in if !focused { draft = new } }
            .onChange(of: draft) { _, _ in
                guard debounce, focused else { return }
                pending?.cancel()
                pending = Task {
                    try? await Task.sleep(for: .milliseconds(600))
                    if !Task.isCancelled { flush() }
                }
            }
    }

    private func flush() {
        pending?.cancel()
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard text != value else { return }
        guard accept(text) else { draft = value; return }
        commit(text)
    }
}

/// Speaker: an editable combo box, the known speakers plus free text for guests.
struct SpeakerField: NSViewRepresentable {
    let names: [String]
    let value: String
    let commit: (String) -> Void

    func makeNSView(context: Context) -> NSComboBox {
        let box = NSComboBox()
        box.isEditable = true
        box.completes = true
        box.usesDataSource = false
        box.numberOfVisibleItems = 10
        box.delegate = context.coordinator
        box.setAccessibilityLabel("Speaker")
        box.addItems(withObjectValues: names)
        box.stringValue = value
        return box
    }

    func updateNSView(_ box: NSComboBox, context: Context) {
        context.coordinator.parent = self
        let current = box.objectValues.compactMap { $0 as? String }
        if current != names {
            box.removeAllItems()
            box.addItems(withObjectValues: names)
        }
        if box.currentEditor() == nil, box.stringValue != value { box.stringValue = value }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, NSComboBoxDelegate {
        var parent: SpeakerField
        init(_ parent: SpeakerField) { self.parent = parent }

        func comboBoxSelectionDidChange(_ note: Notification) {
            guard let box = note.object as? NSComboBox, box.indexOfSelectedItem >= 0,
                  let name = box.itemObjectValue(at: box.indexOfSelectedItem) as? String else { return }
            send(name)
        }

        func controlTextDidEndEditing(_ note: Notification) {
            guard let box = note.object as? NSComboBox else { return }
            send(box.stringValue)
        }

        private func send(_ raw: String) {
            let name = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !name.isEmpty, name != parent.value else { return }
            parent.commit(name)
        }
    }
}

/// AVPlayerView with inline controls. (SwiftUI's VideoPlayer crashes in SwiftPM-built apps.)
struct PlayerView: NSViewRepresentable {
    let player: AVPlayer

    func makeNSView(context: Context) -> AVPlayerView {
        let v = AVPlayerView()
        v.player = player
        v.controlsStyle = .inline
        v.showsFullScreenToggleButton = false
        v.videoGravity = .resizeAspect
        return v
    }

    func updateNSView(_ v: AVPlayerView, context: Context) {
        if v.player !== player { v.player = player }
    }
}

/// A small AVPlayer wrapper for scrubbing the proxy.
@MainActor
final class PlayerModel: ObservableObject {
    let player = AVPlayer()
    private var loaded: URL?
    private var stopToken: Any?

    var now: Double {
        let t = player.currentTime().seconds
        return t.isFinite ? (t * 10).rounded() / 10 : 0
    }

    func load(_ url: URL, at t: Double) {
        guard loaded != url else { return }
        loaded = url
        player.replaceCurrentItem(with: AVPlayerItem(url: url))
        seek(t)
    }

    func seek(_ t: Double) {
        player.seek(to: CMTime(seconds: t, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
    }

    func toggle() {
        if player.timeControlStatus == .playing { player.pause() } else { player.play() }
    }

    func play(from start: Double, until end: Double? = nil) {
        if let stopToken { player.removeTimeObserver(stopToken); self.stopToken = nil }
        seek(start)
        if let end {
            stopToken = player.addBoundaryTimeObserver(
                forTimes: [NSValue(time: CMTime(seconds: end, preferredTimescale: 600))], queue: .main
            ) { [weak self] in
                MainActor.assumeIsolated { self?.player.pause() }
            }
        }
        player.play()
    }
}

/// A still frame from a video, for snapshots.
struct FileStill: View {
    let url: URL?
    let at: Double
    @State private var image: NSImage?

    var body: some View {
        ZStack {
            Color.black
            if let image { Image(nsImage: image).resizable().aspectRatio(contentMode: .fit) }
        }
        .task(id: "\(url?.path ?? "")@\(at)") {
            guard let url else { return }
            let gen = AVAssetImageGenerator(asset: AVURLAsset(url: url))
            gen.maximumSize = CGSize(width: 640, height: 360)
            gen.requestedTimeToleranceBefore = .zero
            gen.requestedTimeToleranceAfter = .zero
            if let cg = try? await gen.image(at: CMTime(seconds: at, preferredTimescale: 600)).image {
                image = NSImage(cgImage: cg, size: .zero)
            }
        }
    }
}
