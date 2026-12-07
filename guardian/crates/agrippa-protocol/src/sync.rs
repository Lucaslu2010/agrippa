//! Signed, account-authenticated sync requests. Payload objects are serialized
//! with recursively sorted keys; arrays retain their original order.
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SyncRequest {
    pub device_id: String,
    pub nonce: String,
    pub timestamp_ms: u64,
    pub operation: String,
    pub payload: Value,
    pub proof: String,
}

/// UTF-8 compact JSON array `["agrippa-sync-v1",device_id,nonce,timestamp_ms,
/// operation,payload]`, with recursively lexicographically sorted object keys.
/// The proof itself is deliberately excluded.
pub fn sync_signing_bytes(request: &SyncRequest) -> Vec<u8> {
    fn canonical(value: &Value, out: &mut Vec<u8>) {
        match value {
            Value::Array(items) => {
                out.push(b'[');
                for (i, item) in items.iter().enumerate() {
                    if i != 0 {
                        out.push(b',');
                    }
                    canonical(item, out);
                }
                out.push(b']');
            }
            Value::Object(map) => {
                out.push(b'{');
                let mut entries: Vec<_> = map.iter().collect();
                entries.sort_unstable_by(|a, b| a.0.cmp(b.0));
                for (i, (key, value)) in entries.into_iter().enumerate() {
                    if i != 0 {
                        out.push(b',');
                    }
                    out.extend(serde_json::to_vec(key).expect("JSON string"));
                    out.push(b':');
                    canonical(value, out);
                }
                out.push(b'}');
            }
            _ => out.extend(serde_json::to_vec(value).expect("JSON value")),
        }
    }
    let tuple = serde_json::json!([
        "agrippa-sync-v1",
        request.device_id,
        request.nonce,
        request.timestamp_ms,
        request.operation,
        request.payload
    ]);
    let mut out = Vec::new();
    canonical(&tuple, &mut out);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signing_bytes_are_stable_and_exclude_proof() {
        let mut request = SyncRequest {
            device_id: "device".into(),
            nonce: "nonce".into(),
            timestamp_ms: 42,
            operation: "test".into(),
            payload: serde_json::json!({"z":[{"b":2,"a":1}],"a":true}),
            proof: "first".into(),
        };
        let expected =
            br#"["agrippa-sync-v1","device","nonce",42,"test",{"a":true,"z":[{"a":1,"b":2}]}]"#;
        assert_eq!(sync_signing_bytes(&request), expected);
        request.proof = "second".into();
        assert_eq!(sync_signing_bytes(&request), expected);
    }
}
