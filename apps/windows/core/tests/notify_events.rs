use std::{sync::Arc, time::Duration};
use tokio::sync::mpsc;
use yorozu_core::{
    driver::{Command, Driver, Notification, Options},
    platform::SystemPlatform,
    store::Protector,
};

struct NoStore;
impl Protector for NoStore {
    fn protect(&self, _: &[u8]) -> std::io::Result<Vec<u8>> {
        Err(std::io::Error::other("unused"))
    }
    fn unprotect(&self, _: &[u8]) -> std::io::Result<Vec<u8>> {
        Err(std::io::Error::other("unused"))
    }
}

#[tokio::test]
async fn open_conversation_and_focus_emit_read_notifications() {
    let dir = std::env::temp_dir().join(format!("yorozu-notify-test-{}", uuid::Uuid::new_v4()));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let (handle, driver) = Driver::new(
        Arc::new(SystemPlatform { dir }),
        Box::new(NoStore),
        Options::default(),
        "test",
        move |event| {
            let _ = tx.send(event);
        },
    );
    let task = tokio::spawn(driver.run());

    let conv_id = "123e4567-e89b-12d3-a456-426614174000";
    handle
        .command(Command::OpenConversation(Some("not-a-uuid".into())))
        .unwrap();
    handle
        .command(Command::OpenConversation(Some(conv_id.into())))
        .unwrap();
    handle.command(Command::Focus(false)).unwrap();
    handle.command(Command::Focus(true)).unwrap();
    handle.command(Command::Quit).unwrap();
    task.await.unwrap();

    let mut reads = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(1), async {
        while let Some(event) = rx.recv().await {
            if let Notification::Read {
                conv_id,
                read_up_to,
            } = event
            {
                reads.push((conv_id, read_up_to));
            }
        }
    })
    .await;

    assert_eq!(
        reads,
        vec![(conv_id.to_owned(), None), (conv_id.to_owned(), None)]
    );
}
