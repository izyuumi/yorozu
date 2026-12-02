import Foundation
import Testing
import YorozuWire

@MainActor
@Suite struct SignInBannerTests {
    private let harness: ModelHarness

    init() throws {
        harness = try ModelHarness()
    }

    private func opened(capable: Bool = true) async throws -> (AppModel, ScriptedTransport) {
        _ = try harness.store(paired: true)
        let model = try await harness.openFirstSession(capabilities: capable ? [AuthHealth.capability] : [])
        return (model, try #require(harness.scripted))
    }

    private func health(_ ids: String...) -> RelayConnection.Update {
        .event(.authHealth(AuthHealth(providers: ids.map { AuthHealth.Provider(id: $0) })))
    }

    private func shows(_ model: AppModel, _ ids: [String]) async -> Bool {
        await harness.settled { model.signInBanner.map(\.id) == ids }
    }

    private func staysHidden(_ model: AppModel) async throws -> Bool {
        try await Task.sleep(for: .milliseconds(100))
        return model.signInBanner.isEmpty
    }

    @Test func theClientListsTheCapability() async throws {
        _ = try await opened()
        #expect(harness.transports.local?.capabilities.contains(AuthHealth.capability) == true)
        #expect(harness.transports.local?.capabilities.contains(ErrorInfo.reasonCapability) == true)
    }

    @Test func theBannerShowsTheProviderAndTheCommand() async throws {
        let (model, transport) = try await opened()
        #expect(model.signInBanner.isEmpty)
        await transport.emit(health("openai"))
        #expect(await shows(model, ["openai"]))
        #expect(model.signInBanner.map(\.command) == ["openclaw models auth login --provider openai"])
        #expect(SignInHealth.sentence(model.signInBanner).contains("openai"))
    }

    @Test func severalProvidersShareOneSentenceAndEachHasItsOwnCommand() async throws {
        let (model, transport) = try await opened()
        await transport.emit(health("anthropic", "openai"))
        #expect(await shows(model, ["anthropic", "openai"]))
        let sentence = SignInHealth.sentence(model.signInBanner)
        #expect(sentence.contains("anthropic") && sentence.contains("openai"))
        #expect(sentence.components(separatedBy: "sign in to").count == 2)
        #expect(model.signInBanner.map(\.command) == [
            "openclaw models auth login --provider anthropic", "openclaw models auth login --provider openai",
        ])
    }

    @Test func dismissHidesForTwentyFourHours() async throws {
        let (model, transport) = try await opened()
        await transport.emit(health("openai"))
        #expect(await shows(model, ["openai"]))
        model.dismissSignIn()
        #expect(model.signInBanner.isEmpty)
        harness.clock += 24 * 60 * 60 - 60
        model.setActive(true)
        #expect(model.signInBanner.isEmpty)
        harness.clock += 120
        model.setActive(true)
        #expect(model.signInBanner.map(\.id) == ["openai"])
    }

    @MainActor final class Gate {
        var delays: [TimeInterval] = []
        private var pending: [CheckedContinuation<Void, Never>] = []
        var waiting: Bool { !pending.isEmpty }

        func wait(_ delay: TimeInterval) async {
            delays.append(delay)
            await withCheckedContinuation { pending.append($0) }
        }

        func fire() {
            let resumed = pending
            pending = []
            for continuation in resumed { continuation.resume() }
        }
    }

    @Test func anExpiredDismissShowsAgainWhileTheAppStaysInFront() async throws {
        let (model, transport) = try await opened()
        let gate = Gate()
        model.signInAfter = { await gate.wait($0) }
        await transport.emit(health("openai"))
        #expect(await shows(model, ["openai"]))
        model.dismissSignIn()
        #expect(model.signInBanner.isEmpty)
        #expect(await harness.settled { gate.waiting })
        #expect(gate.delays == [SignInHealth.dismissFor])
        harness.clock += SignInHealth.dismissFor + 1
        gate.fire()
        #expect(await shows(model, ["openai"]))
        #expect(gate.delays.count == 1)
    }

    @Test func aDismissedSetStaysHiddenAfterAClearAndAcrossARelaunch() async throws {
        let (model, transport) = try await opened()
        await transport.emit(health("openai"))
        #expect(await shows(model, ["openai"]))
        model.dismissSignIn()
        await transport.emit(health())
        #expect(try await staysHidden(model))
        await transport.emit(health("openai"))
        #expect(try await staysHidden(model))

        let relaunched = try await harness.openFirstSession(capabilities: [AuthHealth.capability])
        let next = try #require(harness.scripted)
        await next.emit(health("openai"))
        #expect(try await staysHidden(relaunched))
        await next.emit(health("anthropic"))
        #expect(await shows(relaunched, ["anthropic"]))
    }

    @Test func aDifferentSetShows() async throws {
        let (model, transport) = try await opened()
        await transport.emit(health("openai"))
        #expect(await shows(model, ["openai"]))
        model.dismissSignIn()
        await transport.emit(health("anthropic", "openai"))
        #expect(await shows(model, ["anthropic", "openai"]))
        await transport.emit(health())
        #expect(await shows(model, []))
        await transport.emit(health("anthropic"))
        #expect(await shows(model, ["anthropic"]))
    }

    @Test func theClearedStateRemovesTheBannerButKeepsTheDismiss() async throws {
        let (model, transport) = try await opened()
        await transport.emit(health("openai"))
        #expect(await shows(model, ["openai"]))
        await transport.emit(health())
        #expect(await shows(model, []))
        await transport.emit(health("openai"))
        #expect(await shows(model, ["openai"]))
        model.dismissSignIn()
        await transport.emit(health())
        await transport.emit(health("openai"))
        #expect(try await staysHidden(model))
        #expect(harness.defaults.data(forKey: SignInHealth.key) != nil)
    }

    @Test func anOlderPluginShowsNoBanner() async throws {
        let (model, transport) = try await opened(capable: false)
        await transport.emit(health("openai"))
        #expect(try await staysHidden(model))
    }

    @Test func aKnownEntryShowsBesideAnUnknownStatus() async throws {
        let (model, transport) = try await opened()
        let event = try JSONDecoder().decode(WireEvent.self, from: Data("""
            {"kind":"auth_health","data":{"providers":[{"id":"anthropic","status":"missing"},{"id":"openai","status":"expired","x":1}]}}
            """.utf8))
        await transport.emit(.event(event))
        #expect(await shows(model, ["openai"]))
        await transport.emit(.event(.authHealth(AuthHealth(providers: [
            AuthHealth.Provider(id: "google", status: "someday"), AuthHealth.Provider(id: "mistral"),
        ]))))
        #expect(await shows(model, ["mistral"]))
    }

    @Test func anIdThatFailsThePatternIsNeitherShownNorCopied() async throws {
        let (model, transport) = try await opened()
        await transport.emit(health("openai; rm -rf ~", "Upper", "openai"))
        #expect(await shows(model, ["openai"]))
        #expect(model.signInBanner.map(\.command) == ["openclaw models auth login --provider openai"])
    }

    @Test func afterAReconnectTheBannerWaitsForTheNextEvent() async throws {
        let (model, transport) = try await opened()
        await transport.emit(health("openai"))
        #expect(await shows(model, ["openai"]))
        await transport.emit(.state(.connecting))
        #expect(await shows(model, []))
        await transport.emit(.state(.ready))
        await transport.emit(.sessionOpen(PeerInfo(app: "test", capabilities: [AuthHealth.capability])))
        #expect(try await staysHidden(model))
        await transport.emit(health("openai"))
        #expect(await shows(model, ["openai"]))
    }

    private static let chatGPT = AuthHealth.Provider(id: "openai", label: "ChatGPT", login: .init(command: "/login codex"))
    private static let claude = AuthHealth.Provider(id: "claude-cli", label: "Claude", hostHint: "claude auth login")
    private static let anthropic = AuthHealth.Provider(id: "anthropic", label: "Claude",
        hostHint: "openclaw models auth login --provider anthropic")

    private func login(_ capabilities: [String] = [AuthHealth.capability, AuthHealth.loginCapability]) async throws -> (AppModel, ScriptedTransport) {
        _ = try harness.store(paired: true)
        let model = try await harness.openFirstSession(capabilities: capabilities)
        return (model, try #require(harness.scripted))
    }

    @Test func signInShowsOnlyForAChatLoginWhenTheSessionListsAuthLogin() async throws {
        let (model, transport) = try await login()
        await transport.emit(.event(.authHealth(AuthHealth(providers: [Self.chatGPT, Self.anthropic, Self.claude]))))
        #expect(await shows(model, ["anthropic", "claude-cli", "openai"]))
        #expect(model.signInBanner.map(model.signInAction) == [
            .hint("openclaw models auth login --provider anthropic"), .hint("claude auth login"), .signIn("/login codex"),
        ])
        #expect(SignInHealth.sentence(model.signInBanner).contains("ChatGPT"))
        #expect(!SignInHealth.sentence(model.signInBanner).contains("openai"))

        let (older, olderTransport) = try await login([AuthHealth.capability])
        await olderTransport.emit(.event(.authHealth(AuthHealth(providers: [Self.chatGPT]))))
        #expect(await shows(older, ["openai"]))
        #expect(older.signInBanner.map(older.signInAction) == [.command("openclaw models auth login --provider openai")])
    }

    @Test func onlyTheAnthropicHostHintAdvisesChoosingAnAPIKey() {
        #expect(SignInHealth.hintAdvice(for: "openclaw models auth login --provider anthropic")?.contains("choose an API key") == true)
        #expect(SignInHealth.hintAdvice(for: "claude auth login") == nil)
    }

    @Test func anUnknownLoginKindShowsTodaysBanner() async throws {
        let (model, transport) = try await login()
        let event = try JSONDecoder().decode(WireEvent.self, from: Data("""
            {"kind":"auth_health","data":{"providers":[{"id":"openai","status":"expired","label":"ChatGPT",
            "login":{"kind":"browser","command":"/login codex"},"hostStep":"later"}]}}
            """.utf8))
        await transport.emit(.event(event))
        #expect(await shows(model, ["openai"]))
        #expect(model.signInBanner.map(model.signInAction) == [.command("openclaw models auth login --provider openai")])
    }

    @Test func oldEntriesAreUnchanged() async throws {
        let (model, transport) = try await login()
        await transport.emit(health("openai"))
        #expect(await shows(model, ["openai"]))
        #expect(model.signInBanner.map(model.signInAction) == [.command("openclaw models auth login --provider openai")])
        #expect(SignInHealth.sentence(model.signInBanner)
            == "The host can’t sign in to openai. Some replies or titles may be slow or fail.")
    }

    @Test func theHostStepReplacesSignIn() async throws {
        let (model, transport) = try await login()
        var stepped = Self.chatGPT
        stepped.hostStep = AuthHealth.Provider.oldProfileFirst
        await transport.emit(.event(.authHealth(AuthHealth(providers: [stepped]))))
        #expect(await shows(model, ["openai"]))
        let text = "Signed in. One step left on the host: in OpenClaw’s Models page, remove the old ChatGPT sign-in or move the new one first."
        #expect(model.signInBanner.map(model.signInAction) == [.hostStep(text)])
        #expect(model.signInSettings?.map(model.signInAction) == [.hostStep(text)])
    }

    @Test func aDismissedEntryShowsAgainWithTheHostStep() async throws {
        let (model, transport) = try await login()
        await transport.emit(health("openai"))
        #expect(await shows(model, ["openai"]))
        model.dismissSignIn()
        #expect(model.signInBanner.isEmpty)
        await transport.emit(.event(.authHealth(AuthHealth(providers: [
            AuthHealth.Provider(id: "openai", hostStep: AuthHealth.Provider.oldProfileFirst),
        ]))))
        #expect(await shows(model, ["openai"]))
    }

    @Test func settingsListsTheSetOnlyWithAuthHealth() async throws {
        let (model, transport) = try await login()
        await transport.emit(health())
        #expect(await harness.settled { model.signInSettings == [] })
        #expect(SignInHealth.noProblems == "No sign-in problems found.")
        await transport.emit(.event(.authHealth(AuthHealth(providers: [Self.chatGPT]))))
        #expect(await shows(model, ["openai"]))
        model.dismissSignIn()
        #expect(model.signInBanner.isEmpty)
        #expect(model.signInSettings == [Self.chatGPT])

        let (older, olderTransport) = try await login([])
        await olderTransport.emit(health("openai"))
        #expect(try await staysHidden(older))
        #expect(older.signInSettings == nil)
    }

    @Test func unpairClearsTheDismiss() async throws {
        let (model, transport) = try await opened()
        await transport.emit(health("openai"))
        #expect(await shows(model, ["openai"]))
        model.dismissSignIn()
        #expect(harness.defaults.data(forKey: SignInHealth.key) != nil)
        model.unpair()
        #expect(model.signInBanner.isEmpty)
        #expect(harness.defaults.data(forKey: SignInHealth.key) == nil)
    }
}
