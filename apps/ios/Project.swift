import Foundation
import ProjectDescription

let version = "0.0.0"

func bundleVersion(build: Int) -> String {
    let p = version.split(separator: ".").compactMap { Int($0) }
    guard p[1] < 100, p[2] < 100, (1..<1000).contains(build) else { fatalError("Version \(version) build \(build) overflows CFBundleVersion") }
    return String(p[0] * 10_000_000 + p[1] * 100_000 + p[2] * 1_000 + build)
}

let notificationKeychainGroup = "$(AppIdentifierPrefix)to.yumi.yorozu.notifications"
let pairingKeychainGroup = "$(AppIdentifierPrefix)to.yumi.yorozu.ios"
let appGroup = "group.to.yumi.yorozu"
let voiceInput = Environment.voiceInput.getBoolean(default: true)
let testHomeName = "YorozuTests-\(UUID().uuidString)"
func signing(_ extra: SettingsDictionary = [:]) -> Settings {
    .settings(base: [
        "DEVELOPMENT_TEAM": "AN5KM8QGEF",
        "CODE_SIGN_STYLE": "Automatic",
        "MARKETING_VERSION": .string(version),
        "CURRENT_PROJECT_VERSION": .string(bundleVersion(build: 1)),
        "YOROZU_BUILD": "1",
    ].merging(extra) { _, new in new })
}

let project = Project(
    name: "Yorozu",
    packages: [
        .local(path: "../../packages/YorozuWire"),
        .local(path: "../../packages/YorozuVoice"),
        .local(path: "../../packages/YorozuRemoteHost"),
        .remote(url: "https://github.com/sparkle-project/Sparkle", requirement: .upToNextMajor(from: "2.9.0")),
        .remote(url: "https://github.com/stasel/WebRTC", requirement: .exact("159.0.0")),
    ] + (voiceInput ? [.local(path: "../../packages/Llama")] : []),
    targets: [
        .target(
            name: "YorozuIOS",
            destinations: [.iPhone, .iPad, .mac],
            product: .app,
            productName: "Yorozu",
            bundleId: "to.yumi.yorozu.ios",
            deploymentTargets: .multiplatform(iOS: "18.0", macOS: "15.0"),
            infoPlist: .extendingDefault(with: [
                "CFBundleShortVersionString": "$(MARKETING_VERSION)",
                "CFBundleVersion": "$(CURRENT_PROJECT_VERSION)",
                "YorozuBuild": "$(YOROZU_BUILD)",
                "SUFeedURL": "https://yorozu.yumi.to/appcast.xml",
                "SUPublicEDKey": "pD6gPv1CP/XDvIJXbztjQRTIkgR/kfMMYT/Mpp8aQvI=",
                "SUEnableAutomaticChecks": true,
                "SUAutomaticallyUpdate": true,
                "SUAllowsAutomaticUpdates": true,
                "SUScheduledCheckInterval": 3600,
                "UILaunchStoryboardName": "LaunchScreen",
                "ITSAppUsesNonExemptEncryption": false,
                "CFBundleDisplayName": "Yorozu",
                "CFBundleName": "Yorozu",
                "LSApplicationCategoryType": "public.app-category.productivity",
                "NSCameraUsageDescription": "Yorozu scans the pairing QR code shown by your Mac, and takes photos you choose to send in a message.",
                "NSPhotoLibraryAddUsageDescription": "Yorozu saves pictures to your library when you ask it to.",
                "NSMicrophoneUsageDescription": "Yorozu turns what you say into a message, on this device, when you use voice input.",
                "UIBackgroundModes": ["remote-notification"],
                "NSBonjourServices": ["_yorozu._tcp"],
                "NSLocalNetworkUsageDescription": "Yorozu connects directly to your host on the same network, for faster messages.",
                "NSSupportsLiveActivities": true,
                "BAAppGroupID": .string(appGroup),
                "BAHasManagedAssetPacks": true,
                "BAUsesAppleHosting": true,
                "YorozuNotificationKeychainAccessGroup": .string(notificationKeychainGroup),
                "UTExportedTypeDeclarations": [
                    [
                        "UTTypeIdentifier": "to.yumi.yorozu.conversation",
                        "UTTypeDescription": "Yorozu Conversation",
                        "UTTypeConformsTo": ["public.data"],
                    ]
                ],
                "CFBundleURLTypes": [
                    [
                        "CFBundleURLName": "to.yumi.yorozu.pair",
                        "CFBundleURLSchemes": ["yorozu"],
                    ]
                ],
            ]),
            sources: [
                "Sources/YorozuIOS/**", "Sources/Shared/**", "Sources/Client/**", "Sources/ShareInbox/**",
                "Sources/WidgetShared/**",
            ],
            resources: [
                "Resources/AppIcon.icon",
                .glob(pattern: "Resources/LaunchScreen.storyboard", inclusionCondition: .when([.ios])),
                "Resources/Assets.xcassets",
                "Resources/AppShortcuts.xcstrings",
                "Resources/InfoPlist.xcstrings",
                "Resources/Localizable.xcstrings",
                "Resources/PrivacyInfo.xcprivacy",
            ],
            entitlements: .dictionary([
                "aps-environment": "production",
                "com.apple.developer.associated-domains": ["applinks:yorozu.yumi.to"],
                "keychain-access-groups": [.string(pairingKeychainGroup), .string(notificationKeychainGroup)],
                "com.apple.security.application-groups": [.string(appGroup)],
            ]),
            scripts: [
                .post(
                    script: """
                    [ "$PLATFORM_NAME" = macosx ] || exit 0
                    dest="$TARGET_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH/openclaw-channel"
                    rm -rf "$dest" && mkdir -p "$dest"
                    cd "$SRCROOT/../../plugins/openclaw-yorozu"
                    cp -R index.ts setup-entry.ts openclaw.plugin.json package.json README.md src "$dest/"
                    """,
                    name: "Bundle the OpenClaw plugin",
                    outputPaths: ["$(TARGET_BUILD_DIR)/$(UNLOCALIZED_RESOURCES_FOLDER_PATH)/openclaw-channel"],
                    basedOnDependencyAnalysis: false
                ),
            ],
            dependencies: [
                .package(product: "YorozuWire"),
                .package(product: "VoiceText"),
                .package(product: "SpeechEngines"),
                .package(product: "Sparkle", condition: .when([.macos])),
                .package(product: "WebRTC"),
                .package(product: "RemoteHostKit", condition: .when([.macos])),
                .package(product: "RemoteHostCore", condition: .when([.macos])),
                .target(name: "YorozuNotificationService", condition: .when([.ios])),
                .target(name: "YorozuShare", condition: .when([.ios])),
                .target(name: "YorozuAssets", condition: .when([.ios])),
                .target(name: "YorozuWidgets", condition: .when([.ios])),
            ] + (voiceInput ? [.package(product: "llama")] : []),
            settings: signing([
                "PRODUCT_MODULE_NAME": "YorozuIOS",
                "ASSETCATALOG_COMPILER_APPICON_NAME": "AppIcon",
                "PRODUCT_BUNDLE_IDENTIFIER[sdk=macosx*]": "to.yumi.yorozu",
                "ENABLE_USER_SCRIPT_SANDBOXING": "NO",
            ])
        ),
        .target(
            name: "YorozuNotificationService",
            destinations: [.iPhone, .iPad],
            product: .appExtension,
            bundleId: "to.yumi.yorozu.ios.notification-service",
            deploymentTargets: .iOS("18.0"),
            infoPlist: .extendingDefault(with: [
                "CFBundleShortVersionString": "$(MARKETING_VERSION)",
                "CFBundleVersion": "$(CURRENT_PROJECT_VERSION)",
                "CFBundleDisplayName": "Yorozu Notification Service",
                "YorozuNotificationKeychainAccessGroup": .string(notificationKeychainGroup),
                "NSExtension": [
                    "NSExtensionPointIdentifier": "com.apple.usernotifications.service",
                    "NSExtensionPrincipalClass": "$(PRODUCT_MODULE_NAME).NotificationService",
                ],
            ]),
            sources: [
                "Sources/YorozuNotificationService/**",
                "Sources/Shared/**",
                .glob("Sources/WidgetShared/Model/**", excluding: ["Sources/WidgetShared/Model/YorozuActivityAttributes.swift"]),
            ],
            resources: ["Resources/Localizable.xcstrings"],
            entitlements: .dictionary([
                "keychain-access-groups": [.string(notificationKeychainGroup)],
                "com.apple.security.application-groups": [.string(appGroup)],
            ]),
            dependencies: [.package(product: "YorozuWire")],
            settings: signing()
        ),
        .target(
            name: "YorozuShare",
            destinations: [.iPhone, .iPad],
            product: .appExtension,
            bundleId: "to.yumi.yorozu.ios.share",
            deploymentTargets: .iOS("18.0"),
            infoPlist: .extendingDefault(with: [
                "CFBundleShortVersionString": "$(MARKETING_VERSION)",
                "CFBundleVersion": "$(CURRENT_PROJECT_VERSION)",
                "CFBundleDisplayName": "Yorozu",
                "NSExtension": [
                    "NSExtensionPointIdentifier": "com.apple.share-services",
                    "NSExtensionPrincipalClass": "$(PRODUCT_MODULE_NAME).ShareViewController",
                    "NSExtensionAttributes": [
                        "NSExtensionActivationRule": [
                            "NSExtensionActivationSupportsText": true,
                            "NSExtensionActivationSupportsWebURLWithMaxCount": 1,
                            "NSExtensionActivationSupportsImageWithMaxCount": 1,
                            "NSExtensionActivationSupportsFileWithMaxCount": 1,
                        ],
                    ],
                ],
            ]),
            sources: ["Sources/YorozuShare/**", "Sources/ShareInbox/**"],
            resources: ["Resources/Localizable.xcstrings"],
            entitlements: .dictionary([
                "keychain-access-groups": [.string(pairingKeychainGroup)],
                "com.apple.security.application-groups": [.string(appGroup)],
            ]),
            dependencies: [.package(product: "YorozuWire")],
            settings: signing()
        ),
        .target(
            name: "YorozuAssets",
            destinations: [.iPhone, .iPad],
            product: .extensionKitExtension,
            bundleId: "to.yumi.yorozu.ios.assets",
            deploymentTargets: .iOS("26.0"),
            infoPlist: .extendingDefault(with: [
                "CFBundleShortVersionString": "$(MARKETING_VERSION)",
                "CFBundleVersion": "$(CURRENT_PROJECT_VERSION)",
                "CFBundleDisplayName": "Yorozu Assets",
                "EXAppExtensionAttributes": [
                    "EXExtensionPointIdentifier": "com.apple.background-asset-downloader-extension",
                ],
            ]),
            sources: ["Sources/YorozuAssets/**"],
            entitlements: .dictionary(["com.apple.security.application-groups": [.string(appGroup)]]),
            settings: signing()
        ),
        .target(
            name: "YorozuWidgets",
            destinations: [.iPhone, .iPad],
            product: .appExtension,
            bundleId: "to.yumi.yorozu.ios.widgets",
            deploymentTargets: .iOS("18.0"),
            infoPlist: .extendingDefault(with: [
                "CFBundleShortVersionString": "$(MARKETING_VERSION)",
                "CFBundleVersion": "$(CURRENT_PROJECT_VERSION)",
                "CFBundleDisplayName": "Yorozu",
                "NSExtension": ["NSExtensionPointIdentifier": "com.apple.widgetkit-extension"],
            ]),
            sources: ["Sources/YorozuWidgets/**", "Sources/WidgetShared/**"],
            resources: ["Resources/Localizable.xcstrings", "Resources/Widgets.xcassets"],
            entitlements: .dictionary(["com.apple.security.application-groups": [.string(appGroup)]]),
            settings: signing()
        ),
        .target(
            name: "YorozuTests",
            destinations: [.mac],
            product: .unitTests,
            bundleId: "to.yumi.yorozu.tests",
            deploymentTargets: .macOS("15.0"),
            sources: [
                "Tests/**", "Sources/ShareInbox/Pairing.swift", "Sources/ShareInbox/PairingMigration.swift", "Sources/ShareInbox/Keychain.swift",
                "Sources/Client/Store.swift", "Sources/Client/SupportDirectory.swift", "Sources/Client/StoredNamesMigration.swift",
                "Sources/Client/WidgetPublisher.swift", "Sources/Client/ActivityReports.swift", "Sources/Client/CronSchedule.swift",
                "Sources/Client/ConnectionRoute.swift", "Sources/Client/LocalPairingFile.swift", "Sources/Client/PairingEntry.swift",
                "Sources/Client/SceneLifecycle.swift", "Sources/Client/RequestQueue.swift", "Sources/Client/ConversationActions.swift", "Sources/Client/ChatSource.swift",
                "Sources/Client/ComposerFocus.swift", "Sources/Client/OutageMemory.swift", "Sources/Client/ConversationSearch.swift",
                "Sources/Client/SignInHealth.swift", "Sources/Client/ComposerDraftStore.swift", "Sources/Client/RemoteControlStore.swift",
                "Sources/WidgetShared/Model/**", "Sources/WidgetShared/Interface/WidgetLink.swift",
                "Sources/WidgetShared/Interface/Launcher.swift", "Sources/YorozuIOS/LaunchColumns.swift", "Sources/YorozuIOS/ChatPair.swift",
                "Sources/YorozuIOS/ComposerCursor.swift", "Sources/YorozuIOS/ChatMarkdown.swift",
                "Sources/YorozuIOS/ProseText.swift",
                "Sources/YorozuIOS/HomeRoute.swift",
                "Sources/Client/AppModel.swift", "Sources/Client/ClientTransport.swift", "Sources/Client/DemoData.swift",
                "Sources/Client/DemoDownloads.swift", "Sources/Client/SplitPanes.swift",
                "Sources/Client/DeviceCodePairing.swift", "Sources/Client/Transfers.swift", "Sources/Client/FailedTurn.swift",
                "Sources/Client/Downloads.swift", "Sources/Client/IdleUpdate.swift",
                "Sources/Client/RemoteHostControl.swift", "Sources/Client/MenuBarMode.swift",
                "Sources/ShareInbox/DeviceModel.swift", "Sources/ShareInbox/ShareInbox.swift",
                "Sources/WidgetShared/Interface/Palette.swift", "Sources/YorozuIOS/Push.swift", "Sources/YorozuIOS/YorozuIntents.swift",
                "Sources/YorozuIOS/ChatScrollEdge.swift",
                "Sources/YorozuIOS/VoiceInput.swift", "Sources/YorozuIOS/VoiceRecorder.swift", "Sources/YorozuIOS/VoiceSetup.swift",
                "Sources/YorozuIOS/VoiceModel.swift", "Sources/YorozuIOS/Transcriber.swift", "Sources/YorozuIOS/Metrics.swift",
                "Sources/YorozuIOS/YorozuDesignTokens.swift",
                "Sources/YorozuIOS/Zoom.swift", "Sources/YorozuIOS/YorozuTheme.swift",
            ],
            dependencies: [.package(product: "YorozuWire"), .package(product: "VoiceText"), .package(product: "SpeechEngines"),
                .package(product: "RemoteHostCore")],
            settings: .settings(base: ["DEVELOPMENT_TEAM": "AN5KM8QGEF", "CODE_SIGN_STYLE": "Automatic"])
        ),
    ],
    schemes: [
        .scheme(
            name: "YorozuTests",
            buildAction: .buildAction(targets: ["YorozuTests"]),
            testAction: .targets(
                ["YorozuTests"],
                arguments: .arguments(
                    environmentVariables: [
                        "HOME": .environmentVariable(value: "$(TMPDIR)/\(testHomeName)", isEnabled: true),
                        "CFFIXED_USER_HOME": .environmentVariable(value: "$(TMPDIR)/\(testHomeName)", isEnabled: true),
                    ],
                    launchArguments: [.launchArgument(name: "--demo", isEnabled: true)]
                ),
                configuration: .debug,
                expandVariableFromTarget: "YorozuTests",
                preActions: [.executionAction(
                    scriptText: """
                    test_home="${TMPDIR%/}/\(testHomeName)"
                    mkdir -p -m 700 "$test_home"
                    """,
                    target: "YorozuTests"
                )]
            )
        ),
    ]
)
