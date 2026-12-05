// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "Tape",
    platforms: [.macOS(.v15)],
    targets: [
        .executableTarget(
            name: "Tape",
            path: "Sources/Tape",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        .testTarget(
            name: "TapeTests",
            dependencies: ["Tape"],
            path: "Tests/TapeTests",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
    ]
)
