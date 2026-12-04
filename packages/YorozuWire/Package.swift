// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "YorozuWire",
    platforms: [.macOS(.v15), .iOS(.v18)],
    products: [.library(name: "YorozuWire", targets: ["YorozuWire"])],
    targets: [
        .target(name: "CMLKEMNative", exclude: ["mlkem", "LICENSE", "README.md", "yorozu_mlkem_config.h"],
            sources: ["yorozu_mlkem.c"], cSettings: [.headerSearchPath(".")], linkerSettings: [.linkedFramework("Security")]),
        .target(name: "YorozuWire", dependencies: ["CMLKEMNative"]),
        .testTarget(name: "YorozuWireTests", dependencies: ["YorozuWire"], exclude: ["pq-host.mjs"], resources: [.copy("Fixtures")]),
    ]
)
