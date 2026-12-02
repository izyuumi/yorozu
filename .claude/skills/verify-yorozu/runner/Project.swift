import ProjectDescription

let project = Project(
    name: "VerifyYorozu",
    targets: [
        .target(
            name: "VerifyYorozu",
            destinations: [.iPhone],
            product: .uiTests,
            bundleId: "to.yumi.yorozu.verify.runner",
            deploymentTargets: .iOS("18.0"),
            infoPlist: .default,
            sources: ["Tests/**"]
        )
    ],
    schemes: [
        .scheme(name: "VerifyYorozu", shared: true,
                buildAction: .buildAction(targets: ["VerifyYorozu"]),
                testAction: .targets(["VerifyYorozu"]))
    ]
)
