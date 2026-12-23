// swift-tools-version:6.0
import PackageDescription

let package = Package(
    name: "SermonDrop",
    platforms: [.macOS(.v14)],
    targets: [
        .executableTarget(name: "SermonDrop", path: "Sources/SermonDrop")
    ],
    swiftLanguageModes: [.v5]
)
