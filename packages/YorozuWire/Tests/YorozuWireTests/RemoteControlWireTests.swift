import Foundation
import Testing
@testable import YorozuWire

struct RemoteControlWireTests {
    let convId = "11111111-1111-4111-8111-111111111111"
    let sessionId = "44444444-4444-4444-8444-444444444444"
    let token = String(repeating: "A", count: 43)

    func decode(_ json: String) throws -> WireEvent {
        try JSONDecoder().decode(WireEvent.self, from: Data(json.utf8))
    }

    func object(_ data: Data) throws -> [String: Any] {
        try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    @Test func decodesTheHostBubbleStates() throws {
        let pending = try decode(#"""
            {"kind":"remote_session","future":1,"data":{"convId":"\#(convId)","sessionId":"\#(sessionId)","state":"pending",
             "token":"\#(token)","expiresAt":120000,"thumbnail":"AAEC","width":854,"height":480,"x":true}}
            """#)
        #expect(pending == .remoteSession(RemoteSession(convId: convId, sessionId: sessionId, state: .pending, token: token,
            expiresAt: 120_000, thumbnail: "AAEC", width: 854, height: 480)))
        #expect(pending.kind == "remote_session")
        guard case .remoteSession(let session) = pending else { Issue.record("not remote_session"); return }
        #expect(session.thumbnailData == Data([0, 1, 2]))

        for state in ["live", "ended", "failed", "locked"] {
            let event = try decode(#"{"kind":"remote_session","data":{"convId":"\#(convId)","sessionId":"\#(sessionId)","state":"\#(state)","reason":"locked"}}"#)
            #expect(event == .remoteSession(RemoteSession(convId: convId, sessionId: sessionId, state: RemoteSession.State(rawValue: state), reason: "locked")))
        }
    }

    @Test func decodesTheHostState() throws {
        #expect(try decode(#"{"kind":"host_state","data":{"turns":["\#(convId)"],"remote":"live","x":1}}"#)
            == .hostState(HostState(turns: [convId], remote: "live")))
        #expect(try decode(#"{"kind":"host_state","data":{"turns":[]}}"#) == .hostState(HostState()))
        #expect(try decode(#"{"kind":"host_state","data":{"turns":[],"remote":"someday"}}"#) == .hostState(HostState(remote: "someday")),
            "a status this build does not know still reads as busy")
        for data in ["{}", #"{"turns":["bad"]}"#, #"{"turns":["\#(convId)","bad"],"remote":"live"}"#, #"{"turns":[1]}"#] {
            guard case .unknown("host_state", _) = try decode(#"{"kind":"host_state","data":\#(data)}"#) else {
                Issue.record("accepted \(data)")
                continue
            }
        }
    }

    @Test func malformedOrFutureSessionsAreUnknown() throws {
        for data in [
            #"{"convId":"\#(convId)","sessionId":"\#(sessionId)","state":"paused"}"#,
            #"{"convId":"\#(convId)","sessionId":"\#(sessionId)"}"#,
            #"{"convId":"\#(convId)","sessionId":"\#(sessionId)","state":"pending","action":"start"}"#,
            #"{"convId":"nope","sessionId":"\#(sessionId)","state":"live"}"#,
            #"{"convId":"\#(convId)","sessionId":"\#(sessionId)","state":"pending","token":"short"}"#,
            #"{"convId":"\#(convId)","sessionId":"\#(sessionId)","state":"pending","token":"\#(String(repeating: "+", count: 43))"}"#,
        ] {
            guard case .unknown("remote_session", _) = try decode(#"{"kind":"remote_session","data":\#(data)}"#) else {
                Issue.record("accepted \(data)"); continue
            }
        }
    }

    @Test func encodesTheTapAndTheEnd() throws {
        let start = try object(WireEvent.remoteSession(.start(convId: convId, sessionId: sessionId, token: token)).encoded())
        #expect(start["kind"] as? String == "remote_session")
        #expect(start["data"] as? [String: String] == ["convId": convId, "sessionId": sessionId, "action": "start", "token": token])
        let end = try object(WireEvent.remoteSession(.end(convId: convId, sessionId: sessionId)).encoded())
        #expect(end["data"] as? [String: String] == ["convId": convId, "sessionId": sessionId, "action": "end"])
        #expect(try decode(String(decoding: WireEvent.remoteSession(.start(convId: convId, sessionId: sessionId, token: token)).encoded(), as: UTF8.self))
            == .remoteSession(.start(convId: convId, sessionId: sessionId, token: token)))
    }

    @Test func signalsRoundTripAndNeedTheirPayload() throws {
        let offer = try decode(#"{"kind":"remote_signal","data":{"sessionId":"\#(sessionId)","type":"offer","sdp":"v=0"}}"#)
        #expect(offer == .remoteSignal(RemoteSignal(sessionId: sessionId, type: .offer, sdp: "v=0")))
        #expect(offer.kind == "remote_signal")
        let ice = WireEvent.remoteSignal(RemoteSignal(sessionId: sessionId, type: .ice, candidate: "candidate:1", sdpMid: "0", sdpMLineIndex: 0))
        #expect(try decode(String(decoding: ice.encoded(), as: UTF8.self)) == ice)
        let answer = WireEvent.remoteSignal(RemoteSignal(sessionId: sessionId, type: .answer, sdp: "v=0 answer"))
        #expect(try decode(String(decoding: answer.encoded(), as: UTF8.self)) == answer)
        for data in [
            #"{"sessionId":"\#(sessionId)","type":"offer"}"#,
            #"{"sessionId":"\#(sessionId)","type":"ice","sdp":"v=0"}"#,
            #"{"sessionId":"\#(sessionId)","type":"bye","sdp":"v=0"}"#,
            #"{"sessionId":"x","type":"answer","sdp":"v=0"}"#,
        ] {
            guard case .unknown("remote_signal", _) = try decode(#"{"kind":"remote_signal","data":\#(data)}"#) else {
                Issue.record("accepted \(data)"); continue
            }
        }
    }

    @Test func inputEventsSerializeAsTheHostReadsThem() throws {
        let cases: [(RemoteInput, String)] = [
            (.move(x: 0.5, y: 0.25), #"{"type":"move","x":0.5,"y":0.25}"#),
            (.down(x: 0, y: 1, button: .left), #"{"button":"left","type":"down","x":0,"y":1}"#),
            (.up(x: 0, y: 1, button: .right), #"{"button":"right","type":"up","x":0,"y":1}"#),
            (.click(x: 0.1, y: 0.2, button: .left, count: 2), #"{"button":"left","count":2,"type":"click","x":0.1,"y":0.2}"#),
            (.scroll(x: 0.5, y: 0.75, dx: 0, dy: -12.5), #"{"dx":0,"dy":-12.5,"type":"scroll","x":0.5,"y":0.75}"#),
            (.key(.return, down: true, modifiers: [.command, .shift]), #"{"down":true,"key":"return","modifiers":["command","shift"],"type":"key"}"#),
            (.key(.pageDown, down: false, modifiers: []), #"{"down":false,"key":"pageDown","type":"key"}"#),
            (.text("こんにちは/👋"), #"{"text":"こんにちは/👋","type":"text"}"#),
        ]
        for (input, json) in cases {
            #expect(String(decoding: try input.encoded(), as: UTF8.self) == json)
            #expect(try JSONDecoder().decode(RemoteInput.self, from: Data(json.utf8)) == input)
        }
        #expect(String(decoding: try RemoteInput.move(x: 1.5, y: -.infinity).encoded(), as: UTF8.self) == #"{"type":"move","x":1,"y":0}"#)
        #expect(String(decoding: try RemoteInput.click(x: 0, y: 0, button: .left, count: 9).encoded(), as: UTF8.self)
            == #"{"button":"left","count":3,"type":"click","x":0,"y":0}"#)
        #expect(String(decoding: try RemoteInput.scroll(x: 2, y: -1, dx: 3, dy: 4).encoded(), as: UTF8.self)
            == #"{"dx":3,"dy":4,"type":"scroll","x":1,"y":0}"#, "a scroll stays on the captured display")
        #expect(throws: DecodingError.self) { try JSONDecoder().decode(RemoteInput.self, from: Data(#"{"type":"warp"}"#.utf8)) }
        #expect(throws: DecodingError.self) { try JSONDecoder().decode(RemoteInput.self, from: Data(#"{"type":"scroll","dx":0,"dy":1}"#.utf8)) }
        #expect(RemoteInput.channel == "input")
        #expect(RemoteSession.capability == "remote-control")
    }

    @Test func textMustFitTheHostLimits() {
        #expect(RemoteInput.fits("hello"))
        #expect(RemoteInput.fits(String(repeating: "a", count: RemoteInput.maxText)))
        #expect(!RemoteInput.fits(""))
        #expect(!RemoteInput.fits(String(repeating: "a", count: RemoteInput.maxText + 1)), "the host refuses more than 4096 UTF-16 units")
        #expect(!RemoteInput.fits(String(repeating: "👋", count: RemoteInput.maxText / 2 + 1)))
        #expect(!RemoteInput.fits(String(repeating: "\u{1}", count: RemoteInput.maxText)), "escaped text over the data channel's 16 KB limit")
    }
}
