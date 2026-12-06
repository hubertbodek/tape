// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "Tape",
    platforms: [.macOS(.v15)],
    dependencies: [
        // Auto-updates in the release build (RELEASE.md → Updates). Exact: build.sh embeds this framework.
        .package(url: "https://github.com/sparkle-project/Sparkle", exact: "2.10.1"),
    ],
    targets: [
        .executableTarget(
            name: "Tape",
            dependencies: [.product(name: "Sparkle", package: "Sparkle")],
            path: "Sources/Tape",
            swiftSettings: [.swiftLanguageMode(.v5)],
            // build.sh puts Sparkle.framework in Tape.app/Contents/Frameworks.
            linkerSettings: [.unsafeFlags(["-Xlinker", "-rpath", "-Xlinker", "@executable_path/../Frameworks"])]
        ),
        .testTarget(
            name: "TapeTests",
            dependencies: ["Tape"],
            path: "Tests/TapeTests",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
    ]
)
