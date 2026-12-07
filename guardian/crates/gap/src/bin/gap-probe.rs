//! gap-probe — drive an agent from the command line. Debugging tool and the
//! manual control path until the hub exists.
//!
//!   gap-probe ask  <agent>
//!   gap-probe task <agent> <project> <prompt> [claude|codex]
//!   gap-probe term <agent> <session> <line>

use anyhow::{Context, Result};
use gap::Kind;
use serde_json::json;

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let url = std::env::var("GUARDIAN_BUS").unwrap_or_else(|_| "ws://127.0.0.1:9500".into());
    let key = gap::derive_key(&std::env::var("GUARDIAN_KEY").context("GUARDIAN_KEY must be set")?);

    let (cmd, target) = match args.as_slice() {
        [c, t, ..] => (c.as_str(), t.as_str()),
        _ => {
            eprintln!(
                "usage: gap-probe ask <agent> | gap-probe task <agent> <project> <prompt> [tool]"
            );
            std::process::exit(2);
        }
    };

    let probe_id = std::env::var("GUARDIAN_PROBE_ID")
        .unwrap_or_else(|_| format!("probe-{}", uuid::Uuid::new_v4()));
    let (tx, mut rx) = gap::connect(&url, &probe_id, &key, &[]).await?;

    match cmd {
        "ask" => tx.send(target, Kind::Ask, json!({"q": "projects"})).await?,
        "task" => {
            let project = args.get(2).context("need <project>")?;
            let prompt = args.get(3).context("need <prompt>")?;
            let tool = args.get(4).map_or("claude", |s| s.as_str());
            let mut task = json!({"project": project, "prompt": prompt, "tool": tool});
            // GUARDIAN_SESSION resumes an existing thread instead of starting cold.
            if let Ok(s) = std::env::var("GUARDIAN_SESSION") {
                task["session"] = json!(s);
            }
            let frame = gap::Frame::draft(&probe_id, target, Kind::TaskSend, &task)
                .with_conversation(gap::ConversationId::new())
                .with_task(gap::TaskId::new())
                .seal(&key)?;
            tx.send_frame(frame).await?;
        }
        "term" => {
            let session = args.get(2).context("need <session>")?;
            let line = args.get(3).context("need <line>")?;
            let body = json!({"terminal": session, "prompt": line});
            let frame = gap::Frame::draft(&probe_id, target, Kind::TaskSend, &body)
                .with_conversation(gap::ConversationId::new())
                .with_task(gap::TaskId::new())
                .seal(&key)?;
            tx.send_frame(frame).await?;
        }
        other => anyhow::bail!("unknown command `{other}`"),
    }

    // TaskSend gets an Accept then a Result; stop once the terminal frame lands.
    while let Some(msg) = rx.next().await {
        let (frame, body) = msg?;
        if frame.kind != Kind::DeliveryAck {
            let _ = tx.acknowledge(&frame).await;
        }
        println!("{:?} {}", frame.kind, serde_json::to_string_pretty(&body)?);
        if matches!(frame.kind, Kind::Answer | Kind::TaskResult) {
            break;
        }
    }
    Ok(())
}
