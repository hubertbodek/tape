// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "Tasma",
    platforms: [.macOS(.v15)],
    targets: [
        .executableTarget(
            name: "Tasma",
            path: "Sources/Tasma",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        .testTarget(
            name: "TasmaTests",
            dependencies: ["Tasma"],
            path: "Tests/TasmaTests",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
    ]
)
