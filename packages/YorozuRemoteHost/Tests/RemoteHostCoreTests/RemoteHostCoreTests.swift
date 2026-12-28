import CoreGraphics
import Foundation
import Testing
@testable import RemoteHostCore

struct LockStateTests {
    @Test func readsTheSessionDictionary() {
        let ready: [String: Any] = ["kCGSSessionOnConsoleKey": true, "kCGSessionLoginDoneKey": true]
        #expect(LockState(session: ready) == .unlocked)
        #expect(LockState(session: ready.merging(["CGSSessionScreenIsLocked": false]) { $1 }) == .unlocked)
        #expect(LockState(session: ["kCGSSessionOnConsoleKey": NSNumber(value: true), "kCGSessionLoginDoneKey": NSNumber(value: 1)]) == .unlocked)
        #expect(LockState(session: ready.merging(["CGSSessionScreenIsLocked": true]) { $1 }) == .locked)
        #expect(LockState(session: ready.merging(["CGSSessionScreenIsLocked": NSNumber(value: 1)]) { $1 }) == .locked)
        #expect(LockState(session: ["kCGSSessionOnConsoleKey": false, "kCGSessionLoginDoneKey": true]) == .locked, "at the login window or switched away")
        #expect(LockState(session: ["kCGSSessionOnConsoleKey": NSNumber(value: false), "kCGSessionLoginDoneKey": true]) == .locked)
        #expect(LockState(session: ["kCGSSessionOnConsoleKey": true, "kCGSessionLoginDoneKey": false]) == .locked, "login not finished")
    }

    @Test func failsClosedOnMissingOrMalformedState() {
        #expect(LockState(session: nil) == .locked)
        #expect(LockState(session: [:]) == .locked)
        #expect(LockState(session: ["kCGSSessionOnConsoleKey": true]) == .locked, "login completion unknown")
        #expect(LockState(session: ["kCGSessionLoginDoneKey": true]) == .locked, "console unknown")
        #expect(LockState(session: ["kCGSSessionOnConsoleKey": "yes", "kCGSessionLoginDoneKey": true]) == .locked)
        #expect(LockState(session: ["kCGSSessionOnConsoleKey": true, "kCGSessionLoginDoneKey": "yes"]) == .locked)
        #expect(LockState(session: ["kCGSSessionOnConsoleKey": true, "kCGSessionLoginDoneKey": true, "CGSSessionScreenIsLocked": "no"]) == .locked)
        for odd: Any in [NSNumber(value: 2), NSNumber(value: -1), NSNumber(value: Int64.max), NSNumber(value: UInt64.max),
                         NSNumber(value: 1.0), NSNumber(value: 0.5), 2, -1, 1.0, NSNull(), NSDecimalNumber(value: 1)] {
            #expect(LockState.flag(odd) == nil, "\(odd)")
            #expect(LockState(session: ["kCGSSessionOnConsoleKey": odd, "kCGSessionLoginDoneKey": true]) == .locked, "\(odd)")
            #expect(LockState(session: ["kCGSSessionOnConsoleKey": true, "kCGSessionLoginDoneKey": odd]) == .locked, "\(odd)")
            #expect(LockState(session: ["kCGSSessionOnConsoleKey": true, "kCGSessionLoginDoneKey": true, "CGSSessionScreenIsLocked": odd]) == .locked, "\(odd)")
        }
        #expect(LockState.flag(kCFBooleanTrue) == true)
        #expect(LockState.flag(kCFBooleanFalse) == false)
        #expect(LockState.flag(NSNumber(value: 0)) == false)
        #expect(LockState.flag(NSNumber(value: 1)) == true)
        #expect(LockState(session: ["kCGSSessionOnConsoleKey": 1, "kCGSessionLoginDoneKey": true, "CGSSessionScreenIsLocked": 0]) == .unlocked)
        #expect(LockState.lockedNotification == "com.apple.screenIsLocked")
        #expect(LockState.unlockedNotification == "com.apple.screenIsUnlocked")
    }
}

struct LiveGateTests {
    @Test func liveNeedsTheConnectedPeerAndTheOpenInputChannel() {
        var gate = LiveGate()
        #expect(gate.peerConnected() == nil, "video alone is not live")
        #expect(gate.channel(.connecting) == nil)
        #expect(!gate.live)
        #expect(gate.channel(.open) == .live)
        #expect(gate.live)
        #expect(gate.peerConnected() == nil, "live once")

        var channelFirst = LiveGate()
        #expect(channelFirst.channel(.open) == nil)
        #expect(channelFirst.peerConnected() == .live)
    }

    @Test func aClosingOrClosedInputChannelEndsTheSession() {
        for state in [LiveGate.Channel.closing, .closed] {
            var before = LiveGate()
            _ = before.peerConnected()
            #expect(before.channel(state) == .end, "before live")
            #expect(!before.live)

            var after = LiveGate()
            _ = after.peerConnected()
            _ = after.channel(.open)
            #expect(after.channel(state) == .end, "after live")
        }
    }
}

struct ScalingTests {
    @Test func thumbnailsAre480High() {
        #expect(PixelSize(width: 3024, height: 1964).thumbnail == PixelSize(width: 740, height: 480))
        #expect(PixelSize(width: 1920, height: 1080).thumbnail == PixelSize(width: 854, height: 480))
        #expect(PixelSize(width: 5120, height: 2880).thumbnail == PixelSize(width: 854, height: 480))
        #expect(PixelSize(width: 1440, height: 900).thumbnail == PixelSize(width: 768, height: 480))
        #expect(PixelSize(width: 640, height: 400).thumbnail == PixelSize(width: 640, height: 400), "never upscaled")
        #expect(PixelSize(width: 5120, height: 1440).thumbnail == PixelSize(width: 1280, height: 360), "an ultrawide fits the width")
    }

    @Test func streamsFitIn1080p() {
        #expect(PixelSize(width: 3024, height: 1964).stream == PixelSize(width: 1662, height: 1080))
        #expect(PixelSize(width: 3840, height: 2160).stream == PixelSize(width: 1920, height: 1080))
        #expect(PixelSize(width: 1280, height: 800).stream == PixelSize(width: 1280, height: 800))
        #expect(PixelSize(width: 0, height: 900).stream == PixelSize(width: 0, height: 0))
        for size in [PixelSize(width: 3023, height: 1963), PixelSize(width: 1111, height: 777), PixelSize(width: 2560, height: 1664)] {
            #expect(size.stream.width % 2 == 0 && size.stream.height % 2 == 0)
            #expect(size.stream.width <= 1920 && size.stream.height <= 1080)
        }
    }
}

struct InputTests {
    let display = CGRect(x: 0, y: 0, width: 1512, height: 982)

    func decode(_ json: String) -> InputEvent? { InputEvent.decode(Data(json.utf8)) }

    @Test func decodesWhatTheClientSends() {
        #expect(decode(#"{"type":"move","x":0.5,"y":0.25}"#) == .move(x: 0.5, y: 0.25))
        #expect(decode(#"{"button":"left","type":"down","x":0,"y":1}"#) == .down(x: 0, y: 1, button: .left))
        #expect(decode(#"{"button":"right","type":"up","x":0,"y":1}"#) == .up(x: 0, y: 1, button: .right))
        #expect(decode(#"{"button":"left","count":2,"type":"click","x":0.1,"y":0.2}"#) == .click(x: 0.1, y: 0.2, button: .left, count: 2))
        #expect(decode(#"{"button":"left","count":9,"type":"click","x":0,"y":0}"#) == .click(x: 0, y: 0, button: .left, count: 3))
        #expect(decode(#"{"dx":0,"dy":-12.5,"type":"scroll","x":0.5,"y":0.75}"#) == .scroll(x: 0.5, y: 0.75, dx: 0, dy: -12.5))
        #expect(decode(#"{"down":true,"key":"return","modifiers":["command","shift"],"type":"key"}"#) == .key("return", down: true, modifiers: [.command, .shift]))
        #expect(decode(#"{"down":false,"key":"pageDown","type":"key"}"#) == .key("pageDown", down: false, modifiers: []))
        #expect(decode(#"{"text":"こんにちは/👋","type":"text"}"#) == .text("こんにちは/👋"))
        for bad in [
            #"{"type":"warp"}"#, #"{"type":"move","x":"a","y":0}"#, #"{"type":"down","x":0,"y":0,"button":"middle"}"#,
            #"{"type":"key","key":"f13","down":true}"#, #"{"type":"key","key":"return","down":true,"modifiers":["hyper"]}"#,
            #"{"type":"text","text":""}"#, "not json", #"{"type":"scroll","dx":0,"dy":1}"#, #"{"type":"scroll","x":0.5,"dx":0,"dy":1}"#, #"{"type":"text","text":"\#(String(repeating: "a", count: 4097))"}"#,
        ] {
            #expect(decode(bad) == nil, "\(bad.prefix(60))")
        }
    }

    @Test func mapsNormalizedPointsOntoTheDisplay() {
        #expect(InputMapper.point(x: 0, y: 0, in: display) == CGPoint(x: 0, y: 0))
        #expect(InputMapper.point(x: 1, y: 1, in: display) == CGPoint(x: 1511, y: 981))
        #expect(InputMapper.point(x: 0.5, y: 0.5, in: display) == CGPoint(x: 755.5, y: 490.5))
        #expect(InputMapper.point(x: -3, y: 7, in: display) == CGPoint(x: 0, y: 981), "clamped to the display")
        #expect(InputMapper.point(x: .nan, y: .infinity, in: display) == CGPoint(x: 0, y: 0))
        let offset = CGRect(x: -1920, y: 100, width: 1920, height: 1080)
        #expect(InputMapper.point(x: 1, y: 0, in: offset) == CGPoint(x: -1, y: 100))
    }

    @Test func turnsEventsIntoHIDEvents() {
        var mapper = InputMapper()
        let center = CGPoint(x: 755.5, y: 490.5)
        #expect(mapper.map(.move(x: 0.5, y: 0.5), display: display) == [.mouse(.moved, at: center, button: .left, clicks: 0)])
        #expect(mapper.map(.down(x: 0.5, y: 0.5, button: .left), display: display) == [.mouse(.down, at: center, button: .left, clicks: 1)])
        #expect(mapper.map(.move(x: 0, y: 0), display: display) == [.mouse(.dragged, at: .zero, button: .left, clicks: 1)], "a held button drags")
        #expect(mapper.map(.up(x: 0, y: 0, button: .left), display: display) == [.mouse(.up, at: .zero, button: .left, clicks: 1)])
        #expect(mapper.pressed.isEmpty)
        #expect(mapper.map(.click(x: 0.5, y: 0.5, button: .left, count: 1), display: display) == [
            .mouse(.moved, at: center, button: .left, clicks: 0),
            .mouse(.down, at: center, button: .left, clicks: 1), .mouse(.up, at: center, button: .left, clicks: 1),
        ])
        #expect(mapper.map(.click(x: 0.5, y: 0.5, button: .left, count: 2), display: display) == [
            .mouse(.moved, at: center, button: .left, clicks: 0),
            .mouse(.down, at: center, button: .left, clicks: 2), .mouse(.up, at: center, button: .left, clicks: 2),
        ], "the second tap of a double tap is one press with click state 2")
        #expect(mapper.map(.scroll(x: 0.5, y: 0.5, dx: 1.4, dy: -3.6), display: display)
            == [.mouse(.moved, at: center, button: .left, clicks: 0), .scroll(at: center, dx: 1, dy: -4)])
        #expect(mapper.map(.scroll(x: 0, y: 0, dx: 1e9, dy: -1e9), display: display)
            == [.mouse(.moved, at: .zero, button: .left, clicks: 0), .scroll(at: .zero, dx: 10_000, dy: -10_000)])
        #expect(mapper.map(.key("return", down: true, modifiers: [.command, .option]), display: display)
            == [.key(0x24, down: true, flags: [.maskCommand, .maskAlternate])])
        #expect(mapper.map(.key("left", down: false, modifiers: [.shift, .control]), display: display)
            == [.key(0x7B, down: false, flags: [.maskShift, .maskControl])])
        #expect(mapper.map(.text("hi"), display: display) == [.text("hi")])
        #expect(mapper.map(.text(String(repeating: "👋", count: 15)), display: display)
            == [.text(String(repeating: "👋", count: 10)), .text(String(repeating: "👋", count: 5))], "chunks never split a character")
    }

    @Test func scrollsLandAtTheirPointOnTheCapturedDisplay() {
        var mapper = InputMapper()
        let offset = CGRect(x: -1920, y: 100, width: 1920, height: 1080)
        let posted = mapper.map(.scroll(x: 1, y: 0, dx: 0, dy: 5), display: offset)
        #expect(posted == [.mouse(.moved, at: CGPoint(x: -1, y: 100), button: .left, clicks: 0), .scroll(at: CGPoint(x: -1, y: 100), dx: 0, dy: 5)])
        for (x, y) in [(-4.0, 9.0), (2.0, -1.0), (Double.nan, Double.infinity)] {
            for event in mapper.map(.scroll(x: x, y: y, dx: 1, dy: 1), display: offset) {
                let at: CGPoint = switch event {
                case .scroll(let at, _, _), .mouse(_, let at, _, _): at
                default: CGPoint(x: CGFloat.infinity, y: CGFloat.infinity)
                }
                #expect(offset.contains(at), "\(x), \(y) stays on the bound display")
            }
        }
    }

    @Test func releasesHeldButtonsOnTeardown() {
        var mapper = InputMapper()
        _ = mapper.map(.down(x: 0, y: 0, button: .right), display: display)
        _ = mapper.map(.down(x: 0, y: 0, button: .left), display: display)
        #expect(mapper.releaseAll(at: .zero) == [.mouse(.up, at: .zero, button: .left, clicks: 1), .mouse(.up, at: .zero, button: .right, clicks: 1)])
        #expect(mapper.releaseAll(at: .zero).isEmpty)
    }

    @Test func doubleTapPostsTwoPhysicalClicks() {
        var mapper = InputMapper()
        let posted = [1, 2].flatMap { mapper.map(.click(x: 0.5, y: 0.5, button: .left, count: $0), display: display) }
        let presses = posted.compactMap { event -> Int? in
            guard case .mouse(.down, _, _, let clicks) = event else { return nil }
            return clicks
        }
        #expect(presses == [1, 2])
        #expect(posted.filter { if case .mouse(.up, _, _, _) = $0 { true } else { false } }.count == 2)
    }

    @Test func releasesHeldKeysOnTeardown() {
        var mapper = InputMapper()
        _ = mapper.map(.key("left", down: true, modifiers: []), display: display)
        _ = mapper.map(.key("return", down: true, modifiers: [.command]), display: display)
        _ = mapper.map(.key("tab", down: true, modifiers: []), display: display)
        _ = mapper.map(.key("tab", down: false, modifiers: []), display: display)
        _ = mapper.map(.down(x: 0, y: 0, button: .left), display: display)
        #expect(mapper.keys == [0x24, 0x7B])
        #expect(mapper.releaseAll(at: .zero) == [
            .mouse(.up, at: .zero, button: .left, clicks: 1), .key(0x24, down: false, flags: []), .key(0x7B, down: false, flags: []),
        ])
        #expect(mapper.keys.isEmpty)
        #expect(mapper.releaseAll(at: .zero).isEmpty)
    }
}

struct SignalingTests {
    func text(_ signal: Signal) -> String { String(decoding: signal.line(), as: UTF8.self) }

    @Test func framesOneJSONObjectPerLine() {
        #expect(text(.offer("v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n")) == #"{"sdp":"v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n","type":"offer"}"# + "\n")
        #expect(text(.ice(candidate: "candidate:1 1 udp 1 192.0.2.10 9 typ host", sdpMid: "0", sdpMLineIndex: 0))
            == #"{"candidate":"candidate:1 1 udp 1 192.0.2.10 9 typ host","sdpMLineIndex":0,"sdpMid":"0","type":"ice"}"# + "\n")
        #expect(text(.live) == #"{"state":"live","type":"state"}"# + "\n")
        #expect(text(.end("locked")) == #"{"reason":"locked","type":"end"}"# + "\n")
        #expect(text(.end(nil)) == #"{"type":"end"}"# + "\n")
        for signal in [Signal.offer("v=0"), .answer("v=0"), .ice(candidate: "c", sdpMid: nil, sdpMLineIndex: nil), .live, .end("user")] {
            #expect(Signal(line: signal.line().dropLast()) == signal)
        }
        for bad in [#"{"type":"answer"}"#, #"{"type":"ice","candidate":""}"#, #"{"type":"state","state":"idle"}"#, #"{"type":"bye"}"#, "{", ""] {
            #expect(Signal(line: Data(bad.utf8)) == nil, "\(bad)")
        }
        #expect(Signal(line: Data(#"{"type":"answer","sdp":"\#(String(repeating: "a", count: Signal.maxLine))"}"#.utf8)) == nil)
    }

    @Test func splitsPartialReadsIntoLines() {
        var buffer = LineBuffer()
        #expect(buffer.append(Data(#"{"type":"ans"#.utf8)).isEmpty)
        let lines = buffer.append(Data("wer\",\"sdp\":\"v=0\"}\n\n{\"type\":\"end\"}\n{\"type\"".utf8))
        #expect(lines.map { Signal(line: $0) } == [.answer("v=0"), .end(nil)])
        #expect(buffer.append(Data(":\"state\",\"state\":\"live\"}\n".utf8)).map { Signal(line: $0) } == [.live])
        #expect(!buffer.overflowed)
        #expect(buffer.append(Data(repeating: 0x61, count: Signal.maxLine + 1)).isEmpty)
        #expect(buffer.overflowed)
        #expect(buffer.append(Data("{\"type\":\"end\"}\n".utf8)).map { Signal(line: $0) } == [.end(nil)], "a dropped line does not poison the next")
    }

    @Test func everyFrameIsHeldToTheByteLimit() {
        let newline = Data([0x0a])
        let full = Data(repeating: 0x61, count: Signal.maxLine)
        var fits = LineBuffer()
        #expect(fits.append(full + newline) == [full])
        #expect(!fits.overflowed)

        var complete = LineBuffer()
        #expect(complete.append(Data("{}\n".utf8) + full + Data("a\n{}\n".utf8)) == [Data("{}".utf8)], "nothing at or after the oversized frame")
        #expect(complete.overflowed)

        var fragmented = LineBuffer()
        #expect(fragmented.append(full).isEmpty)
        #expect(!fragmented.overflowed)
        #expect(fragmented.append(Data("a\n".utf8)).isEmpty)
        #expect(fragmented.overflowed)

        let wide = Data(String(repeating: "あ", count: Signal.maxLine / 3 + 1).utf8)
        var multibyte = LineBuffer()
        #expect(multibyte.append(wide + newline).isEmpty)
        #expect(multibyte.overflowed)
    }

    @Test func probeOutputMatchesThePluginsReader() throws {
        #expect(String(decoding: ProbeOutput.line(locked: true, jpeg: Data([1]), size: PixelSize(width: 1, height: 1)), as: UTF8.self) == #"{"locked":true}"# + "\n")
        #expect(String(decoding: ProbeOutput.line(locked: false), as: UTF8.self) == #"{"locked":false}"# + "\n")
        let line = ProbeOutput.line(locked: false, jpeg: Data([0xff, 0xd8, 0xff]), size: PixelSize(width: 854, height: 480))
        #expect(String(decoding: line, as: UTF8.self) == #"{"height":480,"locked":false,"thumbnail":"/9j/","width":854}"# + "\n")
    }
}
