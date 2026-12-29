#if DEBUG && os(macOS)
import AppKit
import CoreText
import UniformTypeIdentifiers
import YorozuWire

extension DemoData {
    static func attachDownloads(to histories: inout [String: [HistoryItem]]) {
        for (convId, files) in sampleFiles() {
            guard let index = histories[convId]?.firstIndex(where: { $0.kind == .agent }) else { continue }
            histories[convId]?[index].attachments = files
        }
    }

    static func detailed(_ jobs: [CronJob]) -> [CronJob] {
        let calendar = Calendar.current, now = Date()
        func ms(_ date: Date?) -> Int64? { date.map { Int64($0.timeIntervalSince1970 * 1_000) } }
        let nine = DateComponents(hour: 9, minute: 0)
        var jobs = jobs
        if var failed = jobs.first {
            jobs[0].nextRunAt = ms(calendar.nextDate(after: now, matching: nine, matchingPolicy: .nextTime))
            jobs[0].lastRunAt = ms(calendar.nextDate(after: now, matching: nine, matchingPolicy: .nextTime, direction: .backward))
            failed.id = "demo-forecast"
            failed.name = "Garden forecast"
            failed.schedule = .object(["kind": .string("cron"), "expr": .string("30 7 * * *"), "tz": .string("Asia/Tokyo")])
            failed.scheduleText = "Daily at 07:30 (Asia/Tokyo)"
            failed.nextRunAt = ms(calendar.nextDate(after: now, matching: DateComponents(hour: 7, minute: 30), matchingPolicy: .nextTime))
            failed.lastRunAt = ms(calendar.nextDate(after: now, matching: DateComponents(hour: 7, minute: 30), matchingPolicy: .nextTime,
                direction: .backward))
            failed.lastStatus = "error"
            failed.lastError = "The weather service did not answer within 30 seconds."
            jobs.append(failed)
        }
        return jobs
    }

    private static func sampleFiles() -> [String: [Attachment]] { [
        travelID: [
            store("Kyoto at dusk.png", id: 1, minutesAgo: 12, picture(width: 1_600, height: 1_067, draw: dusk)),
            store("Kyoto itinerary.pdf", id: 2, minutesAgo: 14, itinerary()),
        ],
        welcomeID: [store("Morning light.png", id: 3, minutesAgo: 95, picture(width: 1_200, height: 1_200, draw: morning))],
        codeID: [store("Release checklist.md", id: 4, minutesAgo: 1_460, Data("""
        # Release checklist

        - Read the change once more
        - Run the tests
        - Try it in the app
        - Write one line about what changed

        """.utf8))],
        archiveID: [store("Reading list backup.zip", id: 5, minutesAgo: 2_900, Data([0x50, 0x4B, 0x05, 0x06] + [UInt8](repeating: 0, count: 18)))],
    ].mapValues { $0.compactMap(\.self) } }

    private static func store(_ name: String, id: Int, minutesAgo: Double, _ data: Data?) -> Attachment? {
        guard let data, let type = UTType(filenameExtension: (name as NSString).pathExtension) else { return nil }
        let file = ChatAttachment(id: "d0000000-0000-4000-8000-00000000020\(id)", name: name,
            mime: type.preferredMIMEType ?? "application/octet-stream", size: data.count)
        do {
            try AttachmentFiles.write(data, for: file)
            try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -minutesAgo * 60)],
                ofItemAtPath: AttachmentFiles.url(file).path)
        } catch { return nil }
        return file.wire
    }

    private static func color(_ hex: UInt32, _ alpha: CGFloat = 1) -> CGColor {
        CGColor(srgbRed: CGFloat(hex >> 16 & 0xFF) / 255, green: CGFloat(hex >> 8 & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: alpha)
    }

    private static func picture(width: Int, height: Int, draw: (CGContext, CGSize) -> Void) -> Data? {
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: space,
                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        draw(context, CGSize(width: width, height: height))
        return context.makeImage().flatMap { NSBitmapImageRep(cgImage: $0).representation(using: .png, properties: [:]) }
    }

    private static func sky(_ context: CGContext, _ size: CGSize, _ stops: [(UInt32, CGFloat)]) {
        guard let gradient = CGGradient(colorsSpace: nil, colors: stops.map { color($0.0) } as CFArray, locations: stops.map(\.1)) else { return }
        context.drawLinearGradient(gradient, start: CGPoint(x: 0, y: size.height), end: .zero, options: [])
    }

    private static func sun(_ context: CGContext, at center: CGPoint, radius: CGFloat, _ hex: UInt32) {
        if let glow = CGGradient(colorsSpace: nil, colors: [color(hex, 0.55), color(hex, 0)] as CFArray, locations: [0, 1]) {
            context.drawRadialGradient(glow, startCenter: center, startRadius: radius * 0.8, endCenter: center, endRadius: radius * 4, options: [])
        }
        context.setFillColor(color(hex))
        context.fillEllipse(in: CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2))
    }

    private static func ridge(_ context: CGContext, _ size: CGSize, base: CGFloat, swell: CGFloat, phase: CGFloat, _ hex: UInt32) {
        context.beginPath()
        context.move(to: .zero)
        for x in stride(from: 0, through: size.width, by: 4) {
            let t = x / size.width * .pi * 2
            let y = base + swell * (0.55 * sin(t * 1.3 + phase) + 0.3 * sin(t * 2.7 + phase * 2) + 0.08 * sin(t * 9 + phase))
            context.addLine(to: CGPoint(x: x, y: y * size.height))
        }
        context.addLine(to: CGPoint(x: size.width, y: 0))
        context.closePath()
        context.setFillColor(color(hex))
        context.fillPath()
    }

    private static func pagoda(_ context: CGContext, x: CGFloat, y: CGFloat, unit: CGFloat, _ hex: UInt32) {
        context.setFillColor(color(hex))
        for level in 0..<5 {
            let floor = y + CGFloat(level) * unit * 1.25, half = unit * (2.1 - CGFloat(level) * 0.22)
            context.fill(CGRect(x: x - half * 0.55, y: floor, width: half * 1.1, height: unit * 0.9))
            context.beginPath()
            context.move(to: CGPoint(x: x - half * 1.15, y: floor + unit * 0.95))
            context.addQuadCurve(to: CGPoint(x: x - half * 0.4, y: floor + unit * 1.35), control: CGPoint(x: x - half * 0.7, y: floor + unit * 0.9))
            context.addLine(to: CGPoint(x: x + half * 0.4, y: floor + unit * 1.35))
            context.addQuadCurve(to: CGPoint(x: x + half * 1.15, y: floor + unit * 0.95), control: CGPoint(x: x + half * 0.7, y: floor + unit * 0.9))
            context.addLine(to: CGPoint(x: x + half * 1.15, y: floor + unit * 0.82))
            context.addLine(to: CGPoint(x: x - half * 1.15, y: floor + unit * 0.82))
            context.closePath()
            context.fillPath()
        }
        context.fill(CGRect(x: x - unit * 0.06, y: y + unit * 6.2, width: unit * 0.12, height: unit * 2))
    }

    private static func dusk(_ context: CGContext, _ size: CGSize) {
        sky(context, size, [(0x2B2D5B, 0), (0x7A4B7C, 0.35), (0xE58A6B, 0.62), (0xFBD29A, 0.8)])
        sun(context, at: CGPoint(x: size.width * 0.34, y: size.height * 0.46), radius: size.height * 0.07, 0xFFE9C2)
        ridge(context, size, base: 0.4, swell: 0.1, phase: 0.4, 0xB56B78)
        ridge(context, size, base: 0.3, swell: 0.09, phase: 2.1, 0x7D4A6B)
        ridge(context, size, base: 0.2, swell: 0.06, phase: 3.6, 0x4A3158)
        pagoda(context, x: size.width * 0.72, y: size.height * 0.17, unit: size.height * 0.058, 0x231B38)
        ridge(context, size, base: 0.13, swell: 0.05, phase: 5.2, 0x231B38)
    }

    private static func morning(_ context: CGContext, _ size: CGSize) {
        sky(context, size, [(0x8EC5E8, 0), (0xCFE6EE, 0.5), (0xFDF0D5, 0.8)])
        sun(context, at: CGPoint(x: size.width * 0.66, y: size.height * 0.58), radius: size.height * 0.08, 0xFFF6DC)
        ridge(context, size, base: 0.42, swell: 0.08, phase: 1.2, 0x9CC3B5)
        ridge(context, size, base: 0.3, swell: 0.08, phase: 3, 0x6C9F8B)
        ridge(context, size, base: 0.17, swell: 0.06, phase: 4.7, 0x3F7263)
    }

    private static func itinerary() -> Data? {
        let data = NSMutableData()
        var page = CGRect(x: 0, y: 0, width: 595, height: 842)
        guard let consumer = CGDataConsumer(data: data), let context = CGContext(consumer: consumer, mediaBox: &page, nil) else { return nil }
        let text = NSMutableAttributedString()
        func add(_ line: String, size: CGFloat, weight: NSFont.Weight = .regular, after: CGFloat) {
            let style = NSMutableParagraphStyle()
            style.paragraphSpacing = after
            style.lineSpacing = 3
            text.append(NSAttributedString(string: line + "\n", attributes: [.font: NSFont.systemFont(ofSize: size, weight: weight),
                .foregroundColor: NSColor.black.cgColor, .paragraphStyle: style]))
        }
        add("A weekend in Kyoto", size: 28, weight: .bold, after: 6)
        add("Two slow days with time for coffee and walking.", size: 13, after: 26)
        add("Saturday · East Kyoto", size: 17, weight: .semibold, after: 8)
        for line in ["08:30  Walk along the Philosopher’s Path", "10:30  Coffee, then a slow lunch", "14:00  An afternoon around Gion", "18:00  Evening left open"] {
            add(line, size: 13, after: 6)
        }
        add("", size: 10, after: 6)
        add("Sunday · A change of pace", size: 17, weight: .semibold, after: 8)
        for line in ["09:00  Morning walk by the river", "11:00  Browse a bookshop", "13:00  Lunch near the station", "15:30  Train home"] {
            add(line, size: 13, after: 6)
        }
        context.beginPDFPage(nil)
        let path = CGPath(rect: page.insetBy(dx: 64, dy: 72), transform: nil)
        CTFrameDraw(CTFramesetterCreateFrame(CTFramesetterCreateWithAttributedString(text), CFRange(), path, nil), context)
        context.endPDFPage()
        context.closePDF()
        return data as Data
    }
}
#endif
