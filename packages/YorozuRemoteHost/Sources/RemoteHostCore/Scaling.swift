import Foundation

public struct PixelSize: Equatable, Sendable {
    public var width: Int
    public var height: Int

    public init(width: Int, height: Int) {
        self.width = width
        self.height = height
    }

    public static let thumbnailBounds = PixelSize(width: 1280, height: 480)
    public static let streamBounds = PixelSize(width: 1920, height: 1080)

    public func fitted(in bounds: PixelSize) -> PixelSize {
        guard width > 0, height > 0, bounds.width > 0, bounds.height > 0 else { return PixelSize(width: 0, height: 0) }
        let scale = min(1, Double(bounds.width) / Double(width), Double(bounds.height) / Double(height))
        return PixelSize(width: Self.even(Double(width) * scale, cap: bounds.width), height: Self.even(Double(height) * scale, cap: bounds.height))
    }

    public var thumbnail: PixelSize { fitted(in: .thumbnailBounds) }
    public var stream: PixelSize { fitted(in: .streamBounds) }

    static func even(_ value: Double, cap: Int) -> Int {
        min(max(2, Int((value / 2).rounded()) * 2), cap - cap % 2)
    }
}
