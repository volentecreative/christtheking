import Foundation

// job.json, decoded tolerantly: unknown keys are ignored, and a missing or mistyped
// optional key becomes nil instead of failing the whole file. See JOB_FORMAT.md.

struct Job: Decodable, Equatable {
    var version: Int?
    var date: String?
    var dir: String?
    var proxy: String?
    var stage: String
    var task: JobTask?
    var error: String?
    var speakers: [Speaker]
    var talks: [Talk]

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: AnyKey.self)
        version = c.lossy(Int.self, "version")
        date = c.lossy(String.self, "date")
        dir = c.lossy(String.self, "dir")
        proxy = c.lossy(String.self, "proxy")
        stage = c.lossy(String.self, "stage") ?? "new"
        task = c.lossy(JobTask.self, "task")
        error = c.lossy(String.self, "error")
        speakers = c.lossy([Speaker].self, "speakers") ?? []
        talks = c.lossy([Talk].self, "talks") ?? []
    }

    /// "Sunday, December 20" from "2026-12-20".
    var displayDate: String {
        guard let date else { return "Untitled service" }
        let parse = DateFormatter()
        parse.locale = Locale(identifier: "en_US_POSIX")
        parse.dateFormat = "yyyy-MM-dd"
        guard let d = parse.date(from: date) else { return date }
        let out = DateFormatter()
        out.dateFormat = "EEEE, MMMM d"
        return out.string(from: d)
    }
}

struct JobTask: Decodable, Equatable {
    var name: String?
    var talk: Int?
    var step: String?
    var fraction: Double?
    var pid: Int?
    var started: String?

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: AnyKey.self)
        name = c.lossy(String.self, "name")
        talk = c.lossy(Int.self, "talk")
        step = c.lossy(String.self, "step")
        fraction = c.lossy(Double.self, "fraction")
        pid = c.lossy(Int.self, "pid")
        started = c.lossy(String.self, "started")
    }
}

struct Speaker: Decodable, Equatable {
    var name: String
    var title: String?

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: AnyKey.self)
        name = c.lossy(String.self, "name") ?? ""
        title = c.lossy(String.self, "title")
    }
}

struct Thumb: Decodable, Equatable {
    var t: Double?
    var path: String

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: AnyKey.self)
        t = c.lossy(Double.self, "t")
        path = c.lossy(String.self, "path") ?? ""
    }
}

struct Detected: Decodable, Equatable {
    var inPoint: Double?
    var outPoint: Double?
    var note: String?

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: AnyKey.self)
        inPoint = c.lossy(Double.self, "in")
        outPoint = c.lossy(Double.self, "out")
        note = c.lossy(String.self, "note")
    }
}

/// The fields a render was made with; compared against the talk to spot stale outputs.
struct RenderedWith: Decodable, Equatable {
    var inPoint: Double?
    var outPoint: Double?
    var title: String?
    var speaker: String?
    var series: String?
    var thumb: Int?

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: AnyKey.self)
        inPoint = c.lossy(Double.self, "in")
        outPoint = c.lossy(Double.self, "out")
        title = c.lossy(String.self, "title")
        speaker = c.lossy(String.self, "speaker")
        series = c.lossy(String.self, "series")
        thumb = c.lossy(Int.self, "thumb")
    }
}

struct Transistor: Decodable, Equatable {
    var id: String?
    var status: String?
    var url: String?

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: AnyKey.self)
        id = c.lossy(String.self, "id")
        status = c.lossy(String.self, "status")
        url = c.lossy(String.self, "url")
    }
}

struct Talk: Decodable, Equatable {
    var kind: String
    var title: String
    var speaker: String
    var series: String?
    var scripture: String?
    var inPoint: Double
    var outPoint: Double
    var detected: Detected?
    var thumbs: [Thumb]
    var thumb: Int?
    var card: String?
    /// Card framing: [dx, dy, zoom] in shares of the card size; nil = automatic.
    var nudge: [Double]?
    /// Wording on the card in place of the automatic shortening; nil = automatic.
    var shortTitle: String?
    var output: String?
    var renderedWith: RenderedWith?
    var transistor: Transistor?

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: AnyKey.self)
        kind = c.lossy(String.self, "kind") ?? "Talk"
        title = c.lossy(String.self, "title") ?? ""
        speaker = c.lossy(String.self, "speaker") ?? ""
        series = c.lossy(String.self, "series")
        scripture = c.lossy(String.self, "scripture")
        inPoint = c.lossy(Double.self, "in") ?? 0
        outPoint = c.lossy(Double.self, "out") ?? 0
        detected = c.lossy(Detected.self, "detected")
        thumbs = c.lossy([Thumb].self, "thumbs") ?? []
        thumb = c.lossy(Int.self, "thumb")
        card = c.lossy(String.self, "card")
        nudge = c.lossy([Double].self, "nudge").flatMap { $0.count == 3 ? $0 : nil }
        shortTitle = c.lossy(String.self, "short_title")
        output = c.lossy(String.self, "output")
        renderedWith = c.lossy(RenderedWith.self, "rendered_with")
        transistor = c.lossy(Transistor.self, "transistor")
    }

    var duration: Double { max(0, outPoint - inPoint) }

    /// True when in/out differ from what the analyzer detected.
    var movedFromDetected: Bool {
        guard let d = detected else { return false }
        return !same(d.inPoint, inPoint) || !same(d.outPoint, outPoint)
    }

    /// True when there is no output yet, or the output was made with different fields.
    var needsRender: Bool {
        guard output != nil, let r = renderedWith else { return true }
        return !same(r.inPoint, inPoint) || !same(r.outPoint, outPoint)
            || (r.title ?? "") != title || (r.speaker ?? "") != speaker
            || (r.series ?? "") != (series ?? "") || r.thumb != thumb
    }

    private func same(_ a: Double?, _ b: Double) -> Bool {
        guard let a else { return false }
        return abs(a - b) < 0.05
    }
}

// MARK: - Tolerant decoding helpers

struct AnyKey: CodingKey {
    var stringValue: String
    var intValue: Int? { nil }
    init(_ s: String) { stringValue = s }
    init?(stringValue: String) { self.stringValue = stringValue }
    init?(intValue: Int) { return nil }
}

extension KeyedDecodingContainer where Key == AnyKey {
    func lossy<T: Decodable>(_ type: T.Type, _ key: String) -> T? {
        (try? decodeIfPresent(type, forKey: AnyKey(key))) ?? nil
    }
}

// MARK: - Time formatting

enum TimeText {
    /// 2079.4 -> "0:34:39.4"
    static func format(_ seconds: Double) -> String {
        let tenths = Int((max(0, seconds) * 10).rounded())
        let h = tenths / 36000, m = (tenths / 600) % 60, s = (tenths / 10) % 60, f = tenths % 10
        return String(format: "%d:%02d:%02d.%d", h, m, s, f)
    }

    /// 2108 -> "35 min" ; 268 -> "4 min 28 s"
    static func duration(_ seconds: Double) -> String {
        let total = Int(seconds.rounded())
        let m = total / 60, s = total % 60
        if m >= 10 { return "\(m) min" }
        return s == 0 ? "\(m) min" : "\(m) min \(s) s"
    }

    /// Accepts "1:05:20.5", "34:39", or plain seconds "2079.4".
    static func parse(_ text: String) -> Double? {
        let parts = text.trimmingCharacters(in: .whitespaces).split(separator: ":")
        guard (1...3).contains(parts.count) else { return nil }
        var total = 0.0
        for p in parts {
            guard let v = Double(p), v >= 0 else { return nil }
            total = total * 60 + v
        }
        return total
    }
}
