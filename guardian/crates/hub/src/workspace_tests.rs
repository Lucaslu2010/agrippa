use super::*;
use serde_json::Value;
use sha2::{Digest, Sha256};

fn chunk(data: &str, offset: u64, full: &str) -> Value {
    json!({"workspace_id":"fixture", "path":"file", "total_size":full.len(),
        "content_sha256":format!("{:x}", Sha256::digest(full)), "offset":offset,
        "chunk_sha256":format!("{:x}", Sha256::digest(data)), "data_base64":B64.encode(data)})
}

fn receipt(committed: bool) -> Value {
    json!({"workspace_id":"fixture", "path":"file", "total_size":4,
        "content_sha256":chunk("data", 0, "data")["content_sha256"], "committed":committed})
}

async fn run(chunks: Vec<Value>, replies: Vec<Value>) -> (usize, Result<Value>) {
    run_manifest("fixture", "data", chunks, replies).await
}

async fn run_manifest(
    workspace: &str,
    content: &str,
    chunks: Vec<Value>,
    replies: Vec<Value>,
) -> (usize, Result<Value>) {
    let body = json!({"source_device":"source", "target_device":"target", "project":"test", "workspace_id":"fixture"});
    let mut chunks = chunks.into_iter();
    let mut replies = replies.into_iter();
    let mut writes = 0;
    let result = transfer_workspace(&[7; 32], "hub", &body, |frame| {
        std::future::ready(Ok(match frame.kind {
            Kind::WorkspaceManifest => json!({"workspace_id":workspace, "files":[
                {"path":"file", "size":content.len(), "sha256":format!("{:x}", Sha256::digest(content))}]}),
            Kind::WorkspaceRequest => chunks.next().unwrap(),
            Kind::WorkspaceApplied => {
                writes += 1;
                replies.next().unwrap()
            }
            _ => panic!("unexpected exchange"),
        }))
    })
    .await;
    (writes, result)
}

#[tokio::test]
async fn wrong_manifest_rejected_and_empty_file_requires_commit() {
    assert!(
        run_manifest("different", "data", vec![], vec![])
            .await
            .1
            .is_err()
    );
    let empty = chunk("", 0, "");
    for committed in [false, true] {
        let mut reply = receipt(committed);
        reply["total_size"] = json!(0);
        reply["content_sha256"] = empty["content_sha256"].clone();
        let (writes, result) = run_manifest("fixture", "", vec![empty.clone()], vec![reply]).await;
        assert_eq!(writes, 1);
        assert_eq!(result.is_ok(), committed);
        if let Ok(sync) = result {
            assert_eq!(sync["files"], 1);
            assert_eq!(sync["bytes"], 0);
        }
    }
}

#[tokio::test]
async fn resumed_commit_does_not_restage_remaining_bytes() {
    let (writes, result) = run(vec![chunk("da", 0, "data")], vec![receipt(true)]).await;
    assert_eq!(writes, 1);
    let result = result.unwrap();
    assert_eq!(result["files"], 1);
    assert_eq!(result["bytes"], 2);
}

#[tokio::test]
async fn growing_source_stops_before_staging_changed_tail() {
    let (writes, result) = run(
        vec![chunk("da", 0, "data"), chunk("ta", 2, "data!")],
        vec![receipt(false), receipt(false)],
    )
    .await;
    assert!(
        result.is_err() && writes == 1,
        "{writes} writes: {result:?}"
    );
}

#[tokio::test]
async fn mismatched_metadata_never_reaches_destination() {
    for (field, value) in [
        ("path", json!("other")),
        ("workspace_id", json!("other")),
        ("total_size", json!(5)),
        ("content_sha256", json!("wrong")),
        ("chunk_sha256", json!("wrong")),
        ("offset", json!(1)),
    ] {
        let mut changed = chunk("data", 0, "data");
        changed[field] = value;
        let (writes, result) = run(vec![changed], vec![receipt(true)]).await;
        assert!(result.is_err() && writes == 0, "{field}: {result:?}");
    }
    for invalid in [chunk("", 0, "data"), chunk("extra", 0, "data")] {
        let (writes, result) = run(vec![invalid], vec![]).await;
        assert!(result.is_err() && writes == 0);
    }
}

#[tokio::test]
async fn final_commit_must_be_explicit_and_match_manifest() {
    let mut invalid = vec![receipt(false), json!({"applied":"file"})];
    for (field, value) in [
        ("path", json!("other")),
        ("workspace_id", json!("other")),
        ("total_size", json!(5)),
        ("content_sha256", json!("wrong")),
    ] {
        let mut reply = receipt(true);
        reply[field] = value;
        invalid.push(reply);
    }
    for reply in invalid {
        let (_, result) = run(vec![chunk("data", 0, "data")], vec![reply.clone()]).await;
        assert!(result.is_err(), "{reply}: {result:?}");
    }
    let (_, result) = run(
        vec![chunk("da", 0, "data"), chunk("ta", 2, "data")],
        vec![receipt(false), receipt(true)],
    )
    .await;
    let result = result.unwrap();
    assert_eq!(
        (result["files"].as_u64(), result["bytes"].as_u64()),
        (Some(1), Some(4))
    );
}
