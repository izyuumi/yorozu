public enum VoiceEngineChoice {
    public static func resolve(stored: VoiceEngineID?, usable: [VoiceEngineID], downloaded: Set<VoiceEngineID>) -> VoiceEngineID? {
        if let stored, usable.contains(stored) { return stored }
        if usable.contains(.lfm), downloaded.contains(.lfm) { return .lfm }
        if usable.contains(.apple) { return .apple }
        let defaults = usable.filter { $0 != .cohereNano }
        return defaults.first(where: downloaded.contains) ?? defaults.first
    }
}
