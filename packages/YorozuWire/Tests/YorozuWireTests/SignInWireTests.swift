import Foundation
import Testing
@testable import YorozuWire

struct SignInWireTests {
    func decode(_ json: String) throws -> WireEvent {
        try JSONDecoder().decode(WireEvent.self, from: Data(json.utf8))
    }

    func providers(_ entries: String) throws -> [AuthHealth.Provider] {
        guard case .authHealth(let health) = try decode(#"{"kind":"auth_health","data":{"providers":[\#(entries)]}}"#) else {
            Issue.record("not auth_health")
            return []
        }
        return health.providers
    }

    @Test func theLoginCapabilityIsNamed() {
        #expect(AuthHealth.loginCapability == "auth-login")
    }

    @Test func newProviderFieldsDecode() throws {
        let decoded = try providers("""
            {"id":"anthropic","status":"expired","label":"Claude","hostHint":"openclaw models auth login --provider anthropic"},
            {"id":"claude-cli","status":"expired","label":"Claude","hostHint":"claude auth login"},
            {"id":"openai","status":"expired","label":"ChatGPT","login":{"kind":"chat","command":"/login codex"},"hostStep":"old-profile-first"}
            """)
        #expect(decoded == [
            AuthHealth.Provider(id: "anthropic", label: "Claude", hostHint: "openclaw models auth login --provider anthropic"),
            AuthHealth.Provider(id: "claude-cli", label: "Claude", hostHint: "claude auth login"),
            AuthHealth.Provider(id: "openai", label: "ChatGPT", login: .init(kind: "chat", command: "/login codex"),
                hostStep: AuthHealth.Provider.oldProfileFirst),
        ])
    }

    @Test func oldProviderEntriesStayAsTheyWere() throws {
        #expect(try providers(#"{"id":"openai","status":"expired"}"#) == [AuthHealth.Provider(id: "openai")])
        let event = WireEvent.authHealth(AuthHealth(providers: [.init(id: "openai")]))
        #expect(String(decoding: try event.encoded(), as: UTF8.self)
            == #"{"data":{"providers":[{"id":"openai","status":"expired"}]},"kind":"auth_health"}"#)
    }

    @Test func unknownKindsStepsAndBadFieldsAreDroppedButTheEntryStays() throws {
        let decoded = try providers("""
            {"id":"a","status":"expired","login":{"kind":"browser","command":"/login codex"},"hostStep":"someday","future":{"x":1}},
            {"id":"b","status":"expired","login":{"kind":"chat"},"label":7,"hostHint":["x"]},
            {"id":"c","status":"expired","login":{"kind":"chat","command":"/login codex\\nrm -rf"},"label":"Chat\\nGPT","hostHint":"x\\ny"},
            {"id":"d","status":"expired","login":"chat","label":"","hostHint":"\(String(repeating: "x", count: 300))"}
            """)
        #expect(decoded == ["a", "b", "c", "d"].map { AuthHealth.Provider(id: $0) })
    }

    @Test func providersDifferOnTheirFullEntry() {
        let plain = AuthHealth.Provider(id: "openai")
        var stepped = plain
        stepped.hostStep = AuthHealth.Provider.oldProfileFirst
        #expect(plain != stepped)
        #expect(Set([plain]) != Set([stepped]))
    }

    @Test func anOldReplyDecodesWithoutSignIn() throws {
        guard case .reply(let reply) = try decode(#"{"kind":"reply","data":{"convId":"00000000-0000-4000-8000-000000004000","messageId":"00000000-0000-4000-8000-000000004001","text":"hi","ts":1}}"#) else {
            Issue.record("not a reply"); return
        }
        #expect(reply.signIn == nil)
        #expect(reply.text == "hi")
    }

    @Test func aReplyCarriesTheSignInCode() throws {
        let json = """
            {"kind":"reply","future":1,"data":{"convId":"00000000-0000-4000-8000-000000004000","messageId":"00000000-0000-4000-8000-000000004001","text":"OpenAI Codex device code","ts":1,"x":true,
            "signIn":{"url":"https://auth.openai.com/codex/device","code":"FAKE-0000","expiresIn":840,"extra":"ignored"}}}
            """
        guard case .reply(let reply) = try decode(json) else { Issue.record("not a reply"); return }
        #expect(reply.signIn == SignIn(url: "https://auth.openai.com/codex/device", code: "FAKE-0000", expiresIn: 840))
        #expect(reply.text == "OpenAI Codex device code")
    }

    @Test func aBadSignInIsDroppedAndTheReplyStays() throws {
        let bad = [
            #"{"url":"http://auth.openai.com/codex/device","code":"FAKE-0000","expiresIn":840}"#,
            #"{"url":"https://auth.openai.com.example/x","code":"FAKE-0000","expiresIn":840}"#,
            #"{"url":"https://evil.test/","code":"FAKE-0000","expiresIn":840}"#,
            #"{"url":"https://auth.openai.com/codex/device","code":"fake-0000","expiresIn":840}"#,
            #"{"url":"https://auth.openai.com/codex/device","code":"-FAKE","expiresIn":840}"#,
            #"{"url":"https://auth.openai.com/codex/device","code":"FAK","expiresIn":840}"#,
            #"{"url":"https://auth.openai.com/codex/device","code":"FAKE-0000","expiresIn":-1}"#,
            #"{"url":"https://auth.openai.com/codex/device","code":"FAKE-0000"}"#,
            #""yes""#,
        ]
        for signIn in bad {
            let json = #"{"kind":"reply","data":{"convId":"00000000-0000-4000-8000-000000004000","messageId":"00000000-0000-4000-8000-000000004001","text":"t","ts":1,"signIn":\#(signIn)}}"#
            guard case .reply(let reply) = try decode(json) else { Issue.record("dropped the reply for \(signIn)"); continue }
            #expect(reply.signIn == nil, "\(signIn)")
        }
    }

    @Test func aReplyWithSignInRoundTrips() throws {
        let event = WireEvent.reply(Reply(convId: "00000000-0000-4000-8000-000000004000", messageId: "00000000-0000-4000-8000-000000004001", text: "t", ts: 1,
            signIn: SignIn(url: "https://auth.openai.com/codex/device", code: "FAKE-0000", expiresIn: 60)))
        #expect(try JSONDecoder().decode(WireEvent.self, from: event.encoded()) == event)
    }
}
