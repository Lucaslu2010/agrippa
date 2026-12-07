//! Real process crash/restart and WAL recovery; all state/ports are isolated.
use futures_util::FutureExt;
use gap::{ConversationId, Frame, Kind, TaskId, handshake::TransportPolicy};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;

struct Bus(Child);
impl Drop for Bus {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
fn start(address: &str, directory: &Path) -> Bus {
    Bus(Command::new(env!("CARGO_BIN_EXE_gap-bus"))
        .arg(address)
        .env(
            "GUARDIAN_BUS_AUTH_KEY",
            gap::encode_key(&gap::derive_relay_auth_key(&[3; 32])),
        )
        .env_remove("GUARDIAN_KEY")
        .env_remove("GUARDIAN_ALLOW_INSECURE_LOOPBACK")
        .env("GUARDIAN_BUS_STATE", directory.join("relay.sqlite3"))
        .env(
            "GUARDIAN_BUS_LEGACY_STATE",
            directory.join("absent-legacy.json"),
        )
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap())
}
async fn connect(url: &str, id: &str, bus: &mut Bus) -> (gap::Tx, gap::Rx) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        assert!(
            bus.0.try_wait().unwrap().is_none(),
            "bus exited during startup"
        );
        match gap::connect_with_policy(
            url,
            id,
            &[3; 32],
            &[],
            TransportPolicy {
                allow_insecure_loopback: true,
            },
        )
        .await
        {
            Ok(pair) => return pair,
            Err(e) => {
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "bus did not become ready: {e:#}"
                );
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }
    }
}
async fn pending_count(path: PathBuf) -> i64 {
    tokio::task::spawn_blocking(move || {
        let db =
            rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
                .unwrap();
        db.busy_timeout(Duration::from_secs(2)).unwrap();
        db.query_row(
            "SELECT count(*) FROM delivery WHERE recipient='receiver'",
            [],
            |r| r.get(0),
        )
        .unwrap()
    })
    .await
    .unwrap()
}
#[tokio::test]
async fn committed_offline_delivery_survives_process_restart_and_ack_preserves_history() {
    let directory = std::env::temp_dir()
        .canonicalize()
        .unwrap()
        .join(format!("gap-process-{}", uuid::Uuid::new_v4()));
    gap::ensure_private_dir(&directory).unwrap();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap().to_string();
    drop(listener);
    let url = format!("ws://{address}");
    let mut bus = start(&address, &directory);
    let (sender, mut replies) = connect(&url, "sender", &mut bus).await;
    let conversation = ConversationId::new();
    let original = Frame::draft(
        "sender",
        "receiver",
        Kind::TaskSend,
        &serde_json::json!({"prompt":"sealed offline request"}),
    )
    .with_conversation(conversation.clone())
    .with_task(TaskId::new())
    .with_sequence(700)
    .seal(&[3; 32])
    .unwrap();
    sender.send_frame(original.clone()).await.unwrap();
    // Ordered on the same connection: observing archive replay proves the
    // preceding durable insert committed, without relying on timing/sleep.
    sender
        .send_frame(
            Frame::draft(
                "sender",
                "bus",
                Kind::SyncConversation,
                &serde_json::json!({}),
            )
            .with_conversation(conversation.clone())
            .with_relay_cursor(0)
            .seal(&[3; 32])
            .unwrap(),
        )
        .await
        .unwrap();
    let (seen, _, cursor) =
        tokio::time::timeout(Duration::from_secs(3), replies.next_with_cursor())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    assert_eq!(seen.id, original.id);
    assert_eq!(cursor, Some(1));
    drop(sender);
    drop(replies);
    drop(bus); // Hard process exit; WAL recovery required.
    bus = start(&address, &directory);
    let (receiver, mut incoming) = connect(&url, "receiver", &mut bus).await;
    let (frame, body, cursor) =
        tokio::time::timeout(Duration::from_secs(3), incoming.next_with_cursor())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    assert_eq!(frame.id, original.id);
    assert_eq!(body["prompt"], "sealed offline request");
    assert_eq!(frame.sequence, Some(700));
    assert_eq!(cursor, None);
    receiver.acknowledge(&frame).await.unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while pending_count(directory.join("relay.sqlite3")).await != 0 {
        assert!(
            tokio::time::Instant::now() < deadline,
            "delivery ACK did not commit"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    drop(receiver);
    drop(incoming);
    drop(bus);
    bus = start(&address, &directory);
    let (observer, mut history) = connect(&url, "observer", &mut bus).await;
    observer
        .send_frame(
            Frame::draft(
                "observer",
                "bus",
                Kind::SyncConversation,
                &serde_json::json!({}),
            )
            .with_conversation(conversation)
            .with_relay_cursor(0)
            .seal(&[3; 32])
            .unwrap(),
        )
        .await
        .unwrap();
    let (frame, _, cursor) =
        tokio::time::timeout(Duration::from_secs(3), history.next_with_cursor())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    assert_eq!(frame.id, original.id);
    assert_eq!(cursor, Some(1));
    assert!(history.next().now_or_never().is_none());
    drop(observer);
    drop(history);
    drop(bus);
    std::fs::remove_dir_all(directory).unwrap();
}
