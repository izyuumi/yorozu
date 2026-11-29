import Foundation
import YorozuWire

struct FailureNote: Equatable {
    let sentence: String
    let command: String?
}

extension ChatItem {
    static let runFailed = "run_failed"

    var failedMessageId: String? {
        guard kind == .error, id.hasPrefix("error:") else { return nil }
        return String(id.dropFirst("error:".count))
    }

    var offersResend: Bool { kind == .error && errorCode == Self.runFailed && resent != true }

    var failureNote: FailureNote? {
        guard kind == .error, errorCode == Self.runFailed else { return nil }
        return Self.failureNote(reason: reason, provider: provider)
    }

    static func isProvider(_ id: String) -> Bool { id.wholeMatch(of: #/[a-z0-9][a-z0-9._-]{0,63}/#) != nil }

    static func failureNote(reason: String?, provider: String?) -> FailureNote? {
        switch reason {
        case "signin_expired":
            guard let id = provider?.lowercased(), isProvider(id) else {
                return FailureNote(sentence: String(localized:
                    "Couldn’t sign in to the model provider. On your host, run the command below to sign in again, then tap Resend."),
                    command: "openclaw configure")
            }
            return FailureNote(sentence: String(localized: "Couldn’t sign in to \(id). On your host, run the command below, then tap Resend."),
                command: "openclaw models auth login --provider \(id)")
        case "host_db_damaged":
            return FailureNote(sentence: String(localized:
                "The agent’s database on your host needs repair. On your host, run the command below, then tap Resend."),
                command: "openclaw doctor --fix")
        case "model_unavailable":
            return FailureNote(sentence: String(localized: "The model is busy or unavailable right now. Wait a minute, then tap Resend."), command: nil)
        case "timed_out":
            return FailureNote(sentence: String(localized:
                "The request timed out. Tap Resend to try again. If it keeps happening, check your host."), command: nil)
        case "interrupted":
            return FailureNote(sentence: String(localized: "The host restarted during this reply."), command: nil)
        default:
            return nil
        }
    }

    static func failedRow(_ error: ErrorInfo, messageId: String, ts: Int64) -> ChatItem {
        let note = failureNote(reason: error.reason, provider: error.provider)
        return ChatItem(id: "error:\(messageId)", kind: .error, text: note?.sentence ?? String(localized: "The agent run failed: \(error.message)"),
            ts: ts, errorCode: error.code, reason: error.reason, provider: error.provider, rawMessage: error.message)
    }
}
