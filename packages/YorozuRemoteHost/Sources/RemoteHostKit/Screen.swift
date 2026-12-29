import CoreGraphics
import CoreMedia
import Foundation
import ImageIO
import RemoteHostCore
import ScreenCaptureKit
import UniformTypeIdentifiers

enum Screen {
    static func lockState() -> LockState {
        LockState(session: CGSessionCopyCurrentDictionary() as? [String: Any])
    }

    static func mainDisplay() async throws -> SCDisplay {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        let id = CGMainDisplayID()
        guard let display = content.displays.first(where: { $0.displayID == id }) else {
            throw CocoaError(.featureUnsupported)
        }
        return display
    }

    static func pixelSize(of display: SCDisplay) -> PixelSize {
        let mode = CGDisplayCopyDisplayMode(display.displayID)
        return PixelSize(width: mode?.pixelWidth ?? display.width, height: mode?.pixelHeight ?? display.height)
    }

    static func configuration(_ size: PixelSize) -> SCStreamConfiguration {
        let configuration = SCStreamConfiguration()
        configuration.width = size.width
        configuration.height = size.height
        configuration.showsCursor = true
        configuration.capturesAudio = false
        return configuration
    }

    static func jpeg(_ image: CGImage, quality: Double = 0.6) -> Data? {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        return CGImageDestinationFinalize(destination) ? data as Data : nil
    }
}

public enum Probe {
    public static func run(thumbnail: Bool, id: String? = nil) async -> Data {
        guard Screen.lockState() == .unlocked else { return ProbeOutput.line(locked: true, id: id) }
        guard thumbnail else { return ProbeOutput.line(locked: false, id: id) }
        do {
            let display = try await Screen.mainDisplay()
            let size = Screen.pixelSize(of: display).thumbnail
            let image = try await SCScreenshotManager.captureImage(
                contentFilter: SCContentFilter(display: display, excludingWindows: []), configuration: Screen.configuration(size))
            guard let jpeg = Screen.jpeg(image) else { throw CocoaError(.fileWriteUnknown) }
            return ProbeOutput.line(locked: Screen.lockState() == .locked, jpeg: jpeg, size: PixelSize(width: image.width, height: image.height), id: id)
        } catch {
            hostLog.error("thumbnail failed: \(error.localizedDescription, privacy: .public)")
            return ProbeOutput.line(locked: Screen.lockState() == .locked, id: id)
        }
    }
}
