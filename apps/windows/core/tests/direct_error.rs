use std::error::Error;
use yorozu_core::{direct::DirectError, wire::pq::PqError};

#[test]
fn direct_errors_display_without_peer_text() {
    use DirectError::*;

    for (error, message) in [
        (InvalidUrl, "direct: invalid URL"),
        (Connect, "direct: connection failed"),
        (Timeout, "direct: connection timed out"),
        (ProbeFailed, "direct: probe failed"),
        (HandshakeFailed, "direct: handshake failed"),
        (PqUpgradeRequired, "direct: pq1 upgrade required"),
        (UpdateRequired, "direct: update required"),
        (FrameTooLarge, "direct: frame too large"),
        (
            Closed {
                code: 1000,
                reason: "synthetic peer text".into(),
            },
            "direct: connection closed (code 1000)",
        ),
        (Protocol, "direct: protocol error"),
    ] {
        assert_eq!(error.to_string(), message);
        assert!(error.source().is_none());
    }
}

#[test]
fn direct_pq_error_preserves_its_typed_source() {
    let error = DirectError::PqFailed(PqError::Timeout);
    assert_eq!(error.to_string(), "direct: pq1 handshake failed");
    assert_eq!(
        error.source().unwrap().downcast_ref::<PqError>(),
        Some(&PqError::Timeout)
    );
}
