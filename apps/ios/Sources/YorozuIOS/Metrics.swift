import CoreGraphics

public enum LayoutMetrics {
    public static let hair: CGFloat = YorozuDesignTokens.hair
    public static let tight: CGFloat = YorozuDesignTokens.tight
    public static let inner: CGFloat = YorozuDesignTokens.inner
    public static let stack: CGFloat = YorozuDesignTokens.stack
    public static let gutter: CGFloat = YorozuDesignTokens.gutter
    public static let section: CGFloat = YorozuDesignTokens.section
    public static let readingWidth: CGFloat = YorozuDesignTokens.readingWidth
    public static let composerWidth: CGFloat = YorozuDesignTokens.composerWidth
    public static let controlCircle: CGFloat = 32

    #if os(macOS)
        public static let cardRadius: CGFloat = 10
        public static let bubbleRadius: CGFloat = 10
        public static let noticeRadius: CGFloat = 12
        public static let sourceMinWidth: CGFloat = 160
        public static let sourceIdealWidth: CGFloat = 190
        public static let sourceMaxWidth: CGFloat = 260
        public static let sidebarMinWidth: CGFloat = 220
        public static let sidebarIdealWidth: CGFloat = 300
        public static let sidebarMaxWidth: CGFloat = 340
        public static let detailToolbarButton: CGFloat = 36
        public static let downloadRowMinHeight: CGFloat = 52
        public static let rowSelectionInset: CGFloat = 10
        public static let rowSelectionRadius: CGFloat = 8
        public static let windowMinWidth: CGFloat = 760
        public static let windowMinHeight: CGFloat = 420
        public static let settingsWidth: CGFloat = 520
    #else
        public static let cardRadius: CGFloat = 14
        public static let bubbleRadius: CGFloat = 16
        public static let noticeRadius: CGFloat = 18
    #endif
}

#if os(macOS)
    public let controlTarget: CGFloat = 28
#else
    public let controlTarget: CGFloat = YorozuDesignTokens.target
#endif
