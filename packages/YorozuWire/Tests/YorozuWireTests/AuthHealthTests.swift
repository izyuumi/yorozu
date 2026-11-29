import Foundation
import Testing
@testable import YorozuWire

struct AuthHealthTests {
    func decode(_ json: String) throws -> WireEvent {
        try JSONDecoder().decode(WireEvent.self, from: Data(json.utf8))
    }

    @Test func decodesAsAFirstClassEvent() throws {
        let event = try decode(#"{"kind":"auth_health","data":{"providers":[{"id":"openai","status":"expired"}]}}"#)
        #expect(event == .authHealth(AuthHealth(providers: [.init(id: "openai")])))
        #expect(event.kind == "auth_health")
        #expect(try decode(#"{"kind":"auth_health","data":{"providers":[]}}"#) == .authHealth(AuthHealth()))
    }

    @Test func dropsUnknownStatusesAndBadIdsButKeepsTheRest() throws {
        let event = try decode("""
            {"kind":"auth_health","future":1,"data":{"x":true,"providers":[
              {"id":"openai","status":"expired","label":"ignored"},
              {"id":"anthropic","status":"missing"},
              {"id":"Bad","status":"expired"},
              {"id":"-x","status":"expired"},
              {"id":"a b","status":"expired"},
              {"id":"evil\\n","status":"expired"},
              {"id":"\(String(repeating: "a", count: 65))","status":"expired"},
              {"id":"openai","status":"expired"},
              {"id":7,"status":"expired"},
              "nope",
              {"id":"open.ai_x-1","status":"expired"}]}}
            """)
        #expect(event == .authHealth(AuthHealth(providers: [.init(id: "open.ai_x-1"), .init(id: "openai")])))
    }

    @Test func keepsAtMostEight() throws {
        let entries = (0..<12).map { #"{"id":"p\#(String(format: "%02d", $0))","status":"expired"}"# }.joined(separator: ",")
        guard case .authHealth(let health) = try decode(#"{"kind":"auth_health","data":{"providers":[\#(entries)]}}"#) else {
            Issue.record("not auth_health"); return
        }
        #expect(health.providers.map(\.id) == (0..<8).map { String(format: "p%02d", $0) })
    }

    @Test func aMalformedEventStaysUnknown() throws {
        guard case .unknown = try decode(#"{"kind":"auth_health","data":{"providers":3}}"#) else { Issue.record("accepted"); return }
        guard case .unknown = try decode(#"{"kind":"auth_health","data":{}}"#) else { Issue.record("accepted"); return }
    }

    @Test func commandIsExact() {
        #expect(AuthHealth.Provider(id: "openai-codex").command == "openclaw models auth login --provider openai-codex")
        #expect(AuthHealth.capability == "auth-health")
    }

    @Test func roundTrips() throws {
        let event = WireEvent.authHealth(AuthHealth(providers: [.init(id: "openai")]))
        #expect(String(decoding: try event.encoded(), as: UTF8.self)
            == #"{"data":{"providers":[{"id":"openai","status":"expired"}]},"kind":"auth_health"}"#)
        #expect(try JSONDecoder().decode(WireEvent.self, from: event.encoded()) == event)
    }
}
