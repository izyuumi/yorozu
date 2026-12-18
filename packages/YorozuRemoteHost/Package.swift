// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "YorozuRemoteHost",
    platforms: [.macOS(.v14)],
    products: [.executable(name: "yorozu-remote-host", targets: ["yorozu-remote-host"])],
    dependencies: [
        .package(url: "https://github.com/stasel/WebRTC", exact: "159.0.0"),
    ],
    targets: [
        .target(name: "RemoteHostCore"),
        .executableTarget(
            name: "yorozu-remote-host",
            dependencies: ["RemoteHostCore", .product(name: "WebRTC", package: "WebRTC")],
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        .testTarget(name: "RemoteHostCoreTests", dependencies: ["RemoteHostCore"]),
    ]
)
